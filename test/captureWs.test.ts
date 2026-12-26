import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import * as http from 'node:http';
import type {Duplex} from 'node:stream';
import {test} from 'node:test';
import {isLoopbackHost, LoopbackWebSocket, parseLoopbackWsUrl} from '../src/capture/wsClient';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function buildServerFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const length = payload.length;
  let headerLength = 2;
  if (length >= 126 && length <= 0xffff) headerLength += 2;
  else if (length > 0xffff) headerLength += 8;
  const frame = Buffer.allocUnsafe(headerLength + length);
  frame[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  let offset = 2;
  if (length < 126) {
    frame[1] = length;
  } else if (length <= 0xffff) {
    frame[1] = 126;
    frame.writeUInt16BE(length, 2);
    offset = 4;
  } else {
    frame[1] = 127;
    frame.writeBigUInt64BE(BigInt(length), 2);
    offset = 10;
  }
  payload.copy(frame, offset);
  return frame;
}

interface ParsedClientFrame {
  readonly fin: boolean;
  readonly opcode: number;
  readonly masked: boolean;
  readonly payload: Buffer;
}

function createFrameDecoder(onFrame: (frame: ParsedClientFrame) => void): (chunk: Buffer) => void {
  let buf: Buffer = Buffer.alloc(0);
  return (chunk: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 2) {
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      const len7 = buf[1] & 0x7f;
      let offset = 2;
      let length = len7;
      if (len7 === 126) {
        if (buf.length < 4) return;
        length = buf.readUInt16BE(2);
        offset = 4;
      } else if (len7 === 127) {
        if (buf.length < 10) return;
        length = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskBytes = masked ? 4 : 0;
      if (buf.length < offset + maskBytes + length) return;
      const mask = masked ? buf.subarray(offset, offset + 4) : undefined;
      offset += maskBytes;
      const payload = Buffer.from(buf.subarray(offset, offset + length));
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      buf = buf.subarray(offset + length);
      onFrame({fin, opcode, masked, payload});
    }
  };
}

async function startWsTestServer(
  onConnection: (socket: Duplex, sendFrame: (opcode: number, payload: Buffer, fin?: boolean) => void) => void,
  options?: {badAccept?: boolean; initialFrame?: Buffer},
): Promise<{url: string; close: () => Promise<void>}> {
  const sockets = new Set<Duplex>();
  const server = http.createServer((_req, res) => {
    res.writeHead(426).end();
  });
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const key = req.headers['sec-websocket-key'];
    assert.ok(typeof key === 'string' && key.length > 0);
    const accept = options?.badAccept
      ? 'invalid-accept-token'
      : createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    const responseHeaders = Buffer.from(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'),
      'ascii',
    );
    if (options?.initialFrame) {
      socket.write(Buffer.concat([responseHeaders, options.initialFrame]));
    } else {
      socket.write(responseHeaders);
    }
    onConnection(socket, (opcode, payload, fin = true) => {
      if (!socket.destroyed) socket.write(buildServerFrame(opcode, payload, fin));
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    url: `ws://127.0.0.1:${address.port}/devtools/browser/test`,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

test('enforces strict loopback host and scheme validation', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('127.0.0.2'), false);
  assert.equal(isLoopbackHost('0.0.0.0'), false);
  assert.equal(isLoopbackHost('example.com'), false);

  assert.deepEqual(parseLoopbackWsUrl('ws://[::1]:9222/devtools/browser/1?a=1'), {
    host: '::1',
    port: 9222,
    path: '/devtools/browser/1?a=1',
    hostHeader: '[::1]:9222',
  });

  for (const invalid of [
    'ws://example.com:9222/devtools/browser/1',
    'ws://192.168.1.10:9222/',
    'wss://127.0.0.1:9222/',
    'http://127.0.0.1:9222/',
    'ws://user:pass@127.0.0.1:9222/',
    'not a url',
  ]) {
    assert.throws(() => parseLoopbackWsUrl(invalid), invalid);
  }
});

test('exchanges small, 16-bit, and 64-bit UTF-8 text frames over loopback RFC 6455', async () => {
  const receivedByServer: ParsedClientFrame[] = [];
  const server = await startWsTestServer((socket, sendFrame) => {
    const decode = createFrameDecoder(frame => {
      receivedByServer.push(frame);
      if (frame.opcode === 0x1) {
        sendFrame(0x1, frame.payload);
      } else if (frame.opcode === 0x8) {
        sendFrame(0x8, frame.payload);
        socket.end();
      }
    });
    socket.on('data', decode);
  });

  try {
    const client = await LoopbackWebSocket.connect(server.url);
    const messages: string[] = [];
    const waitNext = () =>
      new Promise<string>(resolve => {
        const unsub = client.onMessage(text => {
          unsub();
          messages.push(text);
          resolve(text);
        });
      });

    const payloads = [
      'hello 你好',
      'M'.repeat(500) + '中文',
      'L'.repeat(70_000) + '🚀',
    ];

    for (const payload of payloads) {
      const next = waitNext();
      client.sendText(payload);
      assert.equal(await next, payload);
    }

    assert.equal(receivedByServer.length, 3);
    assert.ok(receivedByServer.every(frame => frame.masked && frame.opcode === 0x1));

    const closed = new Promise<{code: number; reason: string}>(resolve => {
      client.onClose((code, reason) => resolve({code, reason}));
    });
    client.close(1000, 'done');
    const closeInfo = await closed;
    assert.equal(closeInfo.code, 1000);
    assert.equal(client.readyState, 'closed');
  } finally {
    await server.close();
  }
});

test('reassembles fragmented frames with interleaved ping/pong and trailing handshake bytes', async () => {
  let pongPayload: Buffer | undefined;
  let serverSocket: Duplex | undefined;
  let sendServerFrame: ((opcode: number, payload: Buffer, fin?: boolean) => void) | undefined;

  const initialFrame = buildServerFrame(0x1, Buffer.from('initial-packet', 'utf8'), true);
  const server = await startWsTestServer(
    (socket, sendFrame) => {
      serverSocket = socket;
      sendServerFrame = sendFrame;
      socket.on(
        'data',
        createFrameDecoder(frame => {
          if (frame.opcode === 0xa) {
            pongPayload = frame.payload;
          }
        }),
      );
    },
    {initialFrame},
  );

  try {
    const received: string[] = [];
    const client = await LoopbackWebSocket.connect(server.url);
    const allReceived = new Promise<void>(resolve => {
      client.onMessage(text => {
        received.push(text);
        if (received.length === 2) resolve();
      });
    });

    assert.ok(sendServerFrame);
    sendServerFrame(0x1, Buffer.from('part-1-', 'utf8'), false);
    sendServerFrame(0x9, Buffer.from('hb-ping', 'utf8'), true);
    sendServerFrame(0x0, Buffer.from('中文-', 'utf8'), false);
    sendServerFrame(0x0, Buffer.from('part-3', 'utf8'), true);

    await allReceived;
    assert.deepEqual(received, ['initial-packet', 'part-1-中文-part-3']);
    for (let i = 0; i < 20 && !pongPayload; i++) {
      await new Promise<void>(resolve => setTimeout(resolve, 15));
    }
    assert.equal(pongPayload?.toString('utf8'), 'hb-ping');

    const closeEvent = new Promise<{code: number; reason: string}>(resolve => {
      client.onClose((code, reason) => resolve({code, reason}));
    });
    const closePayload = Buffer.alloc(2 + 4);
    closePayload.writeUInt16BE(1001, 0);
    closePayload.write('bye!', 2, 'utf8');
    sendServerFrame(0x8, closePayload, true);
    serverSocket?.end();

    const closed = await closeEvent;
    assert.equal(closed.code, 1001);
    assert.equal(closed.reason, 'bye!');
  } finally {
    await server.close();
  }
});

test('rejects invalid Sec-WebSocket-Accept and oversized server frames', async () => {
  const badServer = await startWsTestServer(() => {}, {badAccept: true});
  try {
    await assert.rejects(() => LoopbackWebSocket.connect(badServer.url), /Sec-WebSocket-Accept/);
  } finally {
    await badServer.close();
  }

  const bigServer = await startWsTestServer((_socket, sendFrame) => {
    setTimeout(() => sendFrame(0x1, Buffer.alloc(2048, 0x41), true), 10);
  });
  try {
    const client = await LoopbackWebSocket.connect(bigServer.url, {maxMessageBytes: 512});
    const errorEvent = new Promise<Error>(resolve => {
      client.onError(resolve);
    });
    const err = await errorEvent;
    assert.match(err.message, /maximum message size/i);
  } finally {
    await bigServer.close();
  }
});
