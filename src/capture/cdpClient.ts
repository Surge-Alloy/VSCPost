import {LoopbackWebSocket, type LoopbackWebSocketOptions} from './wsClient';

const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;

/** Minimal transport abstraction used by {@link CdpClient}. */
export interface CdpTransport {
  sendText(text: string): void;
  onMessage(handler: (text: string) => void): () => void;
  onClose(handler: (code: number, reason: string) => void): () => void;
  onError(handler: (error: Error) => void): () => void;
  close(code?: number, reason?: string): void;
}

/** Validated CDP event envelope dispatched from browser or target sessions. */
export interface CdpEvent {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly sessionId?: string;
}

/** Configuration for {@link CdpClient}. */
export interface CdpClientOptions {
  readonly defaultTimeoutMs?: number;
}

/** Error raised when a CDP command fails, times out, or loses its transport. */
export class CdpError extends Error {
  readonly code?: number;

  constructor(message: string, code?: number) {
    super(message);
    this.name = 'CdpError';
    this.code = code;
  }
}

interface PendingCommand {
  readonly resolve: (result: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/**
 * Typed JSON-RPC client for Chrome DevTools Protocol over {@link LoopbackWebSocket}.
 * Validates every inbound frame from `unknown` before resolving commands or emitting events.
 */
export class CdpClient {
  private readonly transport: CdpTransport;
  private readonly defaultTimeoutMs: number;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly eventHandlers = new Set<(event: CdpEvent) => void>();
  private readonly closeHandlers = new Set<(reason: string) => void>();
  private readonly unsubscribers: Array<() => void> = [];
  private nextId = 0;
  private closed = false;

  constructor(transport: CdpTransport, options?: CdpClientOptions) {
    this.transport = transport;
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.unsubscribers.push(
      transport.onMessage(text => this.handleMessage(text)),
      transport.onError(error => this.handleDisconnect(`CDP transport error: ${error.message}`)),
      transport.onClose((code, reason) => this.handleDisconnect(reason || `CDP socket closed (${code})`)),
    );
  }

  /** Connects to a loopback CDP WebSocket debugger URL and wraps it in a client. */
  static async connect(wsUrl: string, options?: CdpClientOptions & LoopbackWebSocketOptions): Promise<CdpClient> {
    const socket = await LoopbackWebSocket.connect(wsUrl, options);
    return new CdpClient(socket, options);
  }

  /** Returns whether the underlying CDP connection is closed. */
  isClosed(): boolean {
    return this.closed;
  }

  /**
   * Sends a CDP JSON-RPC command and waits for its correlated response.
   * Rejects cleanly on protocol error, timeout, or transport disconnect.
   */
  send(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs: number = this.defaultTimeoutMs,
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new CdpError('CDP client is closed.'));
    }
    const id = ++this.nextId;
    const payload: Record<string, unknown> = {id, method};
    if (params !== undefined) payload.params = params;
    if (sessionId !== undefined) payload.sessionId = sessionId;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpError(`CDP command timed out: ${method}`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, {resolve, reject, timer});
      try {
        this.transport.sendText(JSON.stringify(payload));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? new CdpError(error.message) : new CdpError('Failed to send CDP command.'));
      }
    });
  }

  /** Registers a listener for inbound CDP protocol events. Returns an unsubscribe function. */
  onEvent(handler: (event: CdpEvent) => void): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  /** Registers a listener invoked once when the CDP client closes. */
  onClose(handler: (reason: string) => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  /** Closes the CDP client, rejects in-flight requests, and closes the transport. */
  close(): void {
    if (this.closed) return;
    this.handleDisconnect('CDP client closed.');
    this.transport.close(1000, 'Client closed');
  }

  private handleMessage(rawText: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return;
    }
    const obj = asRecord(parsed);
    if (!obj) return;

    if (typeof obj.id === 'number' && Number.isInteger(obj.id)) {
      const entry = this.pending.get(obj.id);
      if (!entry) return;
      this.pending.delete(obj.id);
      clearTimeout(entry.timer);
      const errorObj = asRecord(obj.error);
      if (errorObj) {
        const message = typeof errorObj.message === 'string' ? errorObj.message : 'Unknown CDP error';
        const code = typeof errorObj.code === 'number' ? errorObj.code : undefined;
        entry.reject(new CdpError(message, code));
        return;
      }
      entry.resolve(asRecord(obj.result) ?? {});
      return;
    }

    if (typeof obj.method === 'string' && obj.method.length > 0) {
      const params = asRecord(obj.params) ?? {};
      const sessionId = typeof obj.sessionId === 'string' ? obj.sessionId : undefined;
      const event: CdpEvent = {method: obj.method, params, sessionId};
      for (const handler of [...this.eventHandlers]) {
        handler(event);
      }
    }
  }

  private handleDisconnect(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const unsubscribe of this.unsubscribers.splice(0)) {
      unsubscribe();
    }
    const error = new CdpError(reason);
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    for (const handler of [...this.closeHandlers]) {
      handler(reason);
    }
  }
}
