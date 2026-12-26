import {createHash, randomBytes} from 'node:crypto';
import * as net from 'node:net';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_HANDSHAKE_BYTES = 64 * 1024;
const CLOSE_GRACE_MS = 500;
const HEADER_SEPARATOR = Buffer.from('\r\n\r\n', 'ascii');

/** Parsed loopback WebSocket endpoint guaranteed to target only the local machine. */
export interface LoopbackWsEndpoint {
  readonly host: string;
  readonly port: number;
  readonly path: string;
  readonly hostHeader: string;
}

/** Connection and framing limits for {@link LoopbackWebSocket}. */
export interface LoopbackWebSocketOptions {
  readonly connectTimeoutMs?: number;
  readonly maxMessageBytes?: number;
}

/** Returns true only for literal local loopback hostnames. */
export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1' || normalized === '[::1]';
}

/**
 * Validates and parses a `ws://` URL targeting a loopback interface.
 * Refuses non-`ws:` schemes, embedded credentials, and non-loopback hosts.
 */
export function parseLoopbackWsUrl(rawUrl: string): LoopbackWsEndpoint {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid WebSocket URL.');
  }
  if (parsed.protocol !== 'ws:') {
    throw new Error(`Unsupported WebSocket scheme: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('WebSocket URL must not contain credentials.');
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw new Error(`Refused non-loopback WebSocket host: ${parsed.hostname}`);
  }
  const port = parsed.port ? Number(parsed.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid WebSocket port: ${parsed.port}`);
  }
  const host = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;
  const path = `${parsed.pathname || '/'}${parsed.search}`;
  return {host, port, path, hostHeader: parsed.host};
}

function buildMaskedFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let headerLength = 2 + 4;
  if (length >= 126 && length <= 0xffff) headerLength += 2;
  else if (length > 0xffff) headerLength += 8;

  const frame = Buffer.allocUnsafe(headerLength + length);
  frame[0] = 0x80 | (opcode & 0x0f);
  let offset = 2;
  if (length < 126) {
    frame[1] = 0x80 | length;
  } else if (length <= 0xffff) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(length, offset);
    offset += 2;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(length), offset);
    offset += 8;
  }

  const mask = randomBytes(4);
  mask.copy(frame, offset);
  offset += 4;
  for (let i = 0; i < length; i++) {
    frame[offset + i] = payload[i] ^ mask[i & 3];
  }
  return frame;
}

function validateHandshakeResponse(headerText: string, expectedAccept: string): void {
  const lines = headerText.split('\r\n');
  const statusLine = lines[0] ?? '';
  if (!/^HTTP\/1\.1 101(?:\s|$)/.test(statusLine)) {
    throw new Error(`WebSocket upgrade rejected: ${statusLine || 'empty response'}`);
  }
  const headers = new Map<string, string>();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    const existing = headers.get(key);
    headers.set(key, existing ? `${existing}, ${value}` : value);
  }
  if ((headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') {
    throw new Error('WebSocket upgrade missing Upgrade: websocket header.');
  }
  const connectionTokens = (headers.get('connection') ?? '').toLowerCase().split(',').map(part => part.trim());
  if (!connectionTokens.includes('upgrade')) {
    throw new Error('WebSocket upgrade missing Connection: Upgrade header.');
  }
  if (headers.get('sec-websocket-accept') !== expectedAccept) {
    throw new Error('WebSocket upgrade failed Sec-WebSocket-Accept verification.');
  }
}

/**
 * Minimal zero-dependency RFC 6455 WebSocket client restricted to loopback sockets.
 * Handles masked client frames, 7/16/64-bit server payload lengths, fragmentation,
 * ping/pong control frames, close handshake, and bounded message memory.
 */
export class LoopbackWebSocket {
  private readonly socket: net.Socket;
  private readonly maxMessageBytes: number;
  private readonly messageHandlers = new Set<(text: string) => void>();
  private readonly closeHandlers = new Set<(code: number, reason: string) => void>();
  private readonly errorHandlers = new Set<(error: Error) => void>();
  private state: 'open' | 'closing' | 'closed' = 'open';
  private buffer: Buffer = Buffer.alloc(0);
  private fragmentOpcode: number | undefined;
  private fragmentChunks: Buffer[] = [];
  private fragmentBytes = 0;
  private closeTimer: NodeJS.Timeout | undefined;
  private closeCode = 1006;
  private closeReason = '';

  private constructor(socket: net.Socket, maxMessageBytes: number, initialData: Buffer) {
    this.socket = socket;
    this.maxMessageBytes = maxMessageBytes;
    if (initialData.length > 0) {
      this.buffer = Buffer.from(initialData);
    }
    this.socket.on('data', chunk => this.onData(chunk));
    this.socket.on('error', error => this.handleSocketError(error));
    this.socket.on('close', () => this.finishClose());
  }

  /** Connects to a loopback `ws://` endpoint and completes the RFC 6455 handshake. */
  static connect(url: string, options?: LoopbackWebSocketOptions): Promise<LoopbackWebSocket> {
    const endpoint = parseLoopbackWsUrl(url);
    const connectTimeoutMs = options?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const maxMessageBytes = options?.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
    const wsKey = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');

    return new Promise((resolve, reject) => {
      const socket = net.connect({host: endpoint.host, port: endpoint.port});
      let settled = false;
      let handshakeBuf: Buffer = Buffer.alloc(0);

      const cleanup = () => {
        clearTimeout(timer);
        socket.removeListener('connect', onConnect);
        socket.removeListener('data', onHandshakeData);
        socket.removeListener('error', onHandshakeError);
        socket.removeListener('close', onHandshakeClose);
      };

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.destroy();
        reject(error);
      };

      const timer = setTimeout(() => fail(new Error('WebSocket handshake timed out.')), connectTimeoutMs);

      const onConnect = () => {
        const request = [
          `GET ${endpoint.path} HTTP/1.1`,
          `Host: ${endpoint.hostHeader}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${wsKey}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n');
        socket.write(request, 'ascii');
      };

      const onHandshakeData = (chunk: Buffer) => {
        handshakeBuf = handshakeBuf.length ? Buffer.concat([handshakeBuf, chunk]) : chunk;
        const headerEnd = handshakeBuf.indexOf(HEADER_SEPARATOR);
        if (headerEnd === -1) {
          if (handshakeBuf.length > MAX_HANDSHAKE_BYTES) {
            fail(new Error('WebSocket handshake response headers exceeded size limit.'));
          }
          return;
        }
        const headerText = handshakeBuf.subarray(0, headerEnd).toString('latin1');
        const remainder = handshakeBuf.subarray(headerEnd + HEADER_SEPARATOR.length);
        try {
          validateHandshakeResponse(headerText, expectedAccept);
        } catch (error) {
          fail(error instanceof Error ? error : new Error('WebSocket handshake failed.'));
          return;
        }
        settled = true;
        cleanup();
        const client = new LoopbackWebSocket(socket, maxMessageBytes, remainder);
        resolve(client);
        // Drain bytes bundled with the 101 response after the caller's await continuation attaches listeners.
        if (remainder.length > 0) {
          queueMicrotask(() => client.drainFrames());
        }
      };

      const onHandshakeError = (error: Error) => fail(error);
      const onHandshakeClose = () => fail(new Error('WebSocket closed before handshake completed.'));

      socket.on('connect', onConnect);
      socket.on('data', onHandshakeData);
      socket.on('error', onHandshakeError);
      socket.on('close', onHandshakeClose);
    });
  }

  /** Current connection lifecycle state. */
  get readyState(): 'open' | 'closing' | 'closed' {
    return this.state;
  }

  /** Sends a UTF-8 text message as a masked RFC 6455 text frame. */
  sendText(text: string): void {
    if (this.state !== 'open') {
      throw new Error('Cannot send on a closed WebSocket.');
    }
    const payload = Buffer.from(text, 'utf8');
    this.socket.write(buildMaskedFrame(0x1, payload));
  }

  /** Sends a masked Ping control frame (payload capped at 125 bytes per RFC 6455). */
  sendPing(payload: Buffer = Buffer.alloc(0)): void {
    if (this.state !== 'open') return;
    const bounded = payload.length > 125 ? payload.subarray(0, 125) : payload;
    this.socket.write(buildMaskedFrame(0x9, bounded));
  }

  /** Subscribes to decoded UTF-8 text messages. Returns an unsubscribe function. */
  onMessage(handler: (text: string) => void): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  /** Subscribes to socket closure. Returns an unsubscribe function. */
  onClose(handler: (code: number, reason: string) => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  /** Subscribes to transport or protocol errors. Returns an unsubscribe function. */
  onError(handler: (error: Error) => void): () => void {
    this.errorHandlers.add(handler);
    return () => this.errorHandlers.delete(handler);
  }

  /** Initiates an RFC 6455 close handshake and destroys the socket if the peer stalls. */
  close(code = 1000, reason = ''): void {
    if (this.state !== 'open') return;
    this.state = 'closing';
    this.closeCode = code;
    this.closeReason = reason;
    const reasonBytes = Buffer.from(reason, 'utf8').subarray(0, 123);
    const payload = Buffer.allocUnsafe(2 + reasonBytes.length);
    payload.writeUInt16BE(code, 0);
    reasonBytes.copy(payload, 2);
    try {
      this.socket.write(buildMaskedFrame(0x8, payload));
      this.socket.end();
    } catch {
      this.socket.destroy();
      return;
    }
    this.closeTimer = setTimeout(() => {
      this.socket.destroy();
    }, CLOSE_GRACE_MS);
    this.closeTimer.unref();
  }

  private onData(chunk: Buffer): void {
    if (this.state === 'closed') return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    this.drainFrames();
  }

  private drainFrames(): void {
    while (this.state !== 'closed') {
      if (this.buffer.length < 2) return;
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      const len7 = b1 & 0x7f;

      if (rsv !== 0) {
        this.protocolFail(1002, 'WebSocket frame has non-zero reserved bits.');
        return;
      }
      if (masked) {
        this.protocolFail(1002, 'Server WebSocket frame must not be masked.');
        return;
      }

      let offset = 2;
      let payloadLength: number;
      if (len7 < 126) {
        payloadLength = len7;
      } else if (len7 === 126) {
        if (this.buffer.length < 4) return;
        payloadLength = this.buffer.readUInt16BE(2);
        offset = 4;
      } else {
        if (this.buffer.length < 10) return;
        const length64 = this.buffer.readBigUInt64BE(2);
        if (length64 > BigInt(this.maxMessageBytes)) {
          this.protocolFail(1009, 'WebSocket frame exceeded maximum message size.');
          return;
        }
        payloadLength = Number(length64);
        offset = 10;
      }

      const isControl = opcode >= 0x8;
      if (isControl && (!fin || payloadLength > 125)) {
        this.protocolFail(1002, 'Invalid WebSocket control frame.');
        return;
      }
      if (!isControl && payloadLength > this.maxMessageBytes) {
        this.protocolFail(1009, 'WebSocket frame exceeded maximum message size.');
        return;
      }
      if (this.buffer.length < offset + payloadLength) return;

      const payload = this.buffer.subarray(offset, offset + payloadLength);
      this.buffer = this.buffer.subarray(offset + payloadLength);
      this.handleFrame(fin, opcode, payload);
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    switch (opcode) {
      case 0x9: // Ping -> reply with Pong carrying identical application data.
        if (this.state === 'open') {
          this.socket.write(buildMaskedFrame(0xa, payload));
        }
        return;
      case 0xa: // Pong
        return;
      case 0x8: { // Close
        let code = 1005;
        let reason = '';
        if (payload.length >= 2) {
          code = payload.readUInt16BE(0);
          reason = payload.subarray(2).toString('utf8');
        }
        this.closeCode = code;
        this.closeReason = reason;
        if (this.state === 'open') {
          this.close(code === 1005 ? 1000 : code, reason);
        } else {
          this.socket.destroy();
        }
        return;
      }
      case 0x1:
      case 0x2: {
        if (this.fragmentOpcode !== undefined) {
          this.protocolFail(1002, 'Received new data frame before previous fragmented message finished.');
          return;
        }
        if (fin) {
          if (opcode === 0x1) this.emitMessage(payload.toString('utf8'));
          return;
        }
        this.fragmentOpcode = opcode;
        this.fragmentChunks = [Buffer.from(payload)];
        this.fragmentBytes = payload.length;
        return;
      }
      case 0x0: {
        if (this.fragmentOpcode === undefined) {
          this.protocolFail(1002, 'Received unexpected continuation frame.');
          return;
        }
        this.fragmentBytes += payload.length;
        if (this.fragmentBytes > this.maxMessageBytes) {
          this.protocolFail(1009, 'Fragmented WebSocket message exceeded maximum size.');
          return;
        }
        this.fragmentChunks.push(Buffer.from(payload));
        if (fin) {
          const messageOpcode = this.fragmentOpcode;
          const combined = Buffer.concat(this.fragmentChunks, this.fragmentBytes);
          this.fragmentOpcode = undefined;
          this.fragmentChunks = [];
          this.fragmentBytes = 0;
          if (messageOpcode === 0x1) this.emitMessage(combined.toString('utf8'));
        }
        return;
      }
      default:
        this.protocolFail(1002, `Unsupported WebSocket opcode: ${opcode}`);
    }
  }

  private emitMessage(text: string): void {
    for (const handler of [...this.messageHandlers]) {
      handler(text);
    }
  }

  private protocolFail(code: number, message: string): void {
    const error = new Error(message);
    for (const handler of [...this.errorHandlers]) {
      handler(error);
    }
    this.close(code, message);
    this.socket.destroy();
  }

  private handleSocketError(error: Error): void {
    if (this.state === 'closed') return;
    for (const handler of [...this.errorHandlers]) {
      handler(error);
    }
  }

  private finishClose(): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = undefined;
    }
    this.buffer = Buffer.alloc(0);
    this.fragmentChunks = [];
    this.fragmentBytes = 0;
    this.fragmentOpcode = undefined;
    for (const handler of [...this.closeHandlers]) {
      handler(this.closeCode, this.closeReason);
    }
  }
}
