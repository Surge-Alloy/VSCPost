import type {Pair} from '../protocol';
import {CdpClient, type CdpEvent} from './cdpClient';
import {
  DEFAULT_INTERCEPT_FILTER,
  matchesCaptureFilter,
  summarizeCaptureEntry,
  type CaptureEntry,
  type CaptureEntrySummary,
  type CaptureStatus,
  type InitiatorFrame,
  type InitiatorInfo,
  type InterceptEdit,
  type InterceptFilter,
  type InterceptedRequest,
} from './captureProtocol';

const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_MAX_STORED_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BODY_BYTES = 512 * 1024;
const MAX_REQUEST_BODY_PREVIEW_BYTES = 512 * 1024;
const MAX_STACK_FRAMES = 64;
const MAX_STACK_PARENT_DEPTH = 6;

/** Factory for creating a {@link CdpClient}; injectable for deterministic tests. */
export type CdpClientFactory = (wsUrl: string) => Promise<CdpClient>;

/** Configuration options for {@link CaptureSession}. */
export interface CaptureSessionOptions {
  readonly createClient?: CdpClientFactory;
  readonly maxEntries?: number;
  readonly maxStoredBytes?: number;
  readonly maxResponseBodyBytes?: number;
  readonly now?: () => number;
}

/** Observer callbacks emitted by {@link CaptureSession} to update views or tests. */
export interface CaptureSessionListener {
  onStatus?(status: CaptureStatus): void;
  onEntryUpsert?(entry: CaptureEntrySummary, evictedIds?: readonly string[]): void;
  onEntriesCleared?(): void;
  onInterceptQueue?(queue: readonly InterceptedRequest[]): void;
}

interface InternalEntry {
  entry: CaptureEntry;
  startMonotonicSec?: number;
  byteSize: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function truncateUtf8(text: string, maxBytes: number): {text: string; truncated: boolean} {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return {text, truncated: false};
  // Back off from partial multi-byte UTF-8 continuation bytes at the cut boundary.
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return {text: bytes.subarray(0, end).toString('utf8'), truncated: true};
}

function truncateBase64(base64: string, maxDecodedBytes: number): {text: string; truncated: boolean} {
  const decodedEstimate = Math.floor((base64.length * 3) / 4);
  if (decodedEstimate <= maxDecodedBytes) return {text: base64, truncated: false};
  const maxChars = Math.floor(maxDecodedBytes / 3) * 4;
  return {text: base64.slice(0, maxChars), truncated: true};
}

function parseHeadersMap(raw: unknown, skipPseudo = false): Pair[] {
  const obj = asRecord(raw);
  if (!obj) return [];
  const pairs: Pair[] = [];
  for (const [name, rawVal] of Object.entries(obj)) {
    if (!name || (skipPseudo && name.startsWith(':'))) continue;
    if (typeof rawVal !== 'string') continue;
    if (rawVal.includes('\n')) {
      for (const line of rawVal.split('\n')) {
        pairs.push([name, line.replace(/\r$/, '')]);
      }
    } else {
      pairs.push([name, rawVal]);
    }
  }
  return pairs;
}

function mergeExtraHeaders(existing: readonly Pair[], extra: readonly Pair[]): Pair[] {
  if (!extra.length) return [...existing];
  const seen = new Set(existing.map(([name]) => name.toLowerCase()));
  const merged: Pair[] = [...existing];
  for (const [name, value] of extra) {
    if (!seen.has(name.toLowerCase())) {
      merged.push([name, value]);
    }
  }
  return merged;
}

function extractPostData(requestObj: Record<string, unknown>, maxBytes: number): string | undefined {
  const postData = asString(requestObj.postData);
  if (postData !== undefined) {
    return truncateUtf8(postData, maxBytes).text;
  }
  const entries = requestObj.postDataEntries;
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  const chunks: Buffer[] = [];
  let total = 0;
  for (const item of entries) {
    const rec = asRecord(item);
    const bytesB64 = rec ? asString(rec.bytes) : undefined;
    if (!bytesB64) continue;
    const chunk = Buffer.from(bytesB64, 'base64');
    if (total + chunk.length > maxBytes) {
      const remaining = Math.max(0, maxBytes - total);
      if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
      break;
    }
    chunks.push(chunk);
    total += chunk.length;
  }
  if (!chunks.length) return undefined;
  return Buffer.concat(chunks).toString('utf8');
}

function parseInitiator(raw: unknown): InitiatorInfo {
  const obj = asRecord(raw);
  if (!obj) return {type: 'other', stack: []};
  const type = asString(obj.type) ?? 'other';
  const url = asString(obj.url);
  const lineNumber = asNumber(obj.lineNumber);
  const columnNumber = asNumber(obj.columnNumber);
  const stack: InitiatorFrame[] = [];

  let currentStack = asRecord(obj.stack);
  let depth = 0;
  while (currentStack && depth < MAX_STACK_PARENT_DEPTH && stack.length < MAX_STACK_FRAMES) {
    const callFrames = currentStack.callFrames;
    if (Array.isArray(callFrames)) {
      for (const frameRaw of callFrames) {
        if (stack.length >= MAX_STACK_FRAMES) break;
        const frame = asRecord(frameRaw);
        if (!frame) continue;
        stack.push({
          functionName: asString(frame.functionName) ?? '',
          url: asString(frame.url) ?? '',
          lineNumber: asNumber(frame.lineNumber) ?? 0,
          columnNumber: asNumber(frame.columnNumber) ?? 0,
        });
      }
    }
    currentStack = asRecord(currentStack.parent);
    depth++;
  }

  return {
    type,
    ...(url !== undefined ? {url} : {}),
    ...(lineNumber !== undefined ? {lineNumber} : {}),
    ...(columnNumber !== undefined ? {columnNumber} : {}),
    stack,
  };
}

function isCapturableUrl(url: string): boolean {
  return /^https?:\/\//i.test(url) || /^wss?:\/\//i.test(url);
}

function measureEntryBytes(entry: CaptureEntry): number {
  let total = Buffer.byteLength(entry.method, 'utf8') + Buffer.byteLength(entry.url, 'utf8');
  if (entry.requestBody) total += Buffer.byteLength(entry.requestBody, 'utf8');
  if (entry.responseBody) total += Buffer.byteLength(entry.responseBody, 'utf8');
  if (entry.errorText) total += Buffer.byteLength(entry.errorText, 'utf8');
  for (const [k, v] of entry.requestHeaders) {
    total += Buffer.byteLength(k, 'utf8') + Buffer.byteLength(v, 'utf8');
  }
  for (const [k, v] of entry.responseHeaders) {
    total += Buffer.byteLength(k, 'utf8') + Buffer.byteLength(v, 'utf8');
  }
  for (const frame of entry.initiator.stack) {
    total += Buffer.byteLength(frame.functionName, 'utf8') + Buffer.byteLength(frame.url, 'utf8') + 16;
  }
  return total;
}

function isCapturableTargetType(targetType: string): boolean {
  return targetType === 'page' || targetType === 'iframe' || targetType === 'worker' || targetType === 'service_worker';
}

/**
 * Core browser traffic capture and live request interception engine over CDP.
 * Stores captured exchanges exclusively in a bounded in-memory ring buffer and
 * guarantees paused browser requests are released when interception disables or stops.
 */
export class CaptureSession {
  private readonly createClient: CdpClientFactory;
  private readonly maxEntries: number;
  private readonly maxStoredBytes: number;
  private readonly maxResponseBodyBytes: number;
  private readonly now: () => number;
  private readonly listeners = new Set<CaptureSessionListener>();

  private client: CdpClient | undefined;
  private clientUnsubs: Array<() => void> = [];
  private state: CaptureStatus['state'] = 'idle';
  private mode: CaptureStatus['mode'];
  private targetInfo: string | undefined;
  private errorMessage: string | undefined;
  private interceptEnabled = false;
  private filter: InterceptFilter = DEFAULT_INTERCEPT_FILTER;

  private readonly attachedSessions = new Set<string>();
  private readonly entryOrder: string[] = [];
  private readonly entriesById = new Map<string, InternalEntry>();
  private readonly activeByNetKey = new Map<string, string>();
  private readonly interceptQueue: InterceptedRequest[] = [];

  private storedBytes = 0;
  private nextEntrySeq = 0;
  private nextPauseSeq = 0;

  constructor(options?: CaptureSessionOptions) {
    this.createClient = options?.createClient ?? (wsUrl => CdpClient.connect(wsUrl));
    this.maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxStoredBytes = options?.maxStoredBytes ?? DEFAULT_MAX_STORED_BYTES;
    this.maxResponseBodyBytes = options?.maxResponseBodyBytes ?? DEFAULT_MAX_RESPONSE_BODY_BYTES;
    this.now = options?.now ?? Date.now;
  }

  /** Subscribes to capture session updates. Returns an unsubscribe function. */
  subscribe(listener: CaptureSessionListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Returns the current session status snapshot. */
  getStatus(): CaptureStatus {
    return {
      state: this.state,
      ...(this.mode ? {mode: this.mode} : {}),
      ...(this.targetInfo ? {targetInfo: this.targetInfo} : {}),
      ...(this.errorMessage ? {error: this.errorMessage} : {}),
      interceptEnabled: this.interceptEnabled,
      entryCount: this.entryOrder.length,
      storedBytes: this.storedBytes,
      queueLength: this.interceptQueue.length,
    };
  }

  /** Returns the currently configured filter. */
  getFilter(): InterceptFilter {
    return this.filter;
  }

  /** Updates the capture/intercept filter immediately. */
  setFilter(filter: InterceptFilter): void {
    this.filter = {
      urlContains: filter.urlContains,
      methods: [...filter.methods],
      hideStatic: filter.hideStatic,
    };
  }

  /** Lists summary rows for all retained captured entries in chronological order. */
  listSummaries(): CaptureEntrySummary[] {
    const result: CaptureEntrySummary[] = [];
    for (const id of this.entryOrder) {
      const record = this.entriesById.get(id);
      if (record) result.push(summarizeCaptureEntry(record.entry));
    }
    return result;
  }

  /** Lists all currently paused requests waiting in the intercept FIFO queue. */
  listInterceptQueue(): InterceptedRequest[] {
    return [...this.interceptQueue];
  }

  /** Returns an in-memory entry without triggering a remote response body fetch. */
  getEntry(id: string): CaptureEntry | undefined {
    return this.entriesById.get(id)?.entry;
  }

  /** Returns a queued intercepted request by its pause ID. */
  getIntercepted(pauseId: string): InterceptedRequest | undefined {
    return this.interceptQueue.find(item => item.pauseId === pauseId);
  }

  /**
   * Connects to a loopback CDP browser debugger URL, enables target auto-attach,
   * and begins observing network traffic across attached targets.
   */
  async start(wsUrl: string, mode: 'launched' | 'attached', targetInfo?: string): Promise<void> {
    if (this.state === 'starting' || this.state === 'running') {
      await this.stop();
    }
    this.state = 'starting';
    this.mode = mode;
    this.targetInfo = targetInfo;
    this.errorMessage = undefined;
    this.emitStatus();

    try {
      const client = await this.createClient(wsUrl);
      this.client = client;
      this.clientUnsubs = [
        client.onEvent(event => this.handleCdpEvent(event)),
        client.onClose(() => this.handleClientClosed(client)),
      ];

      await client.send('Target.setDiscoverTargets', {discover: true});
      await client.send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      });

      const targetsResult = await client.send('Target.getTargets');
      const targetInfos = targetsResult.targetInfos;
      if (Array.isArray(targetInfos)) {
        for (const rawInfo of targetInfos) {
          const info = asRecord(rawInfo);
          if (!info) continue;
          const targetId = asString(info.targetId);
          const type = asString(info.type) ?? '';
          const url = asString(info.url) ?? '';
          const attached = info.attached === true;
          if (!targetId || attached || !isCapturableTargetType(type) || url.startsWith('devtools://')) {
            continue;
          }
          try {
            const attachedRes = await client.send('Target.attachToTarget', {targetId, flatten: true});
            const sessionId = asString(attachedRes.sessionId);
            if (sessionId) {
              await this.configureSession(sessionId);
            }
          } catch {
            // Target may close while enumerating; ignore individual attach errors.
          }
        }
      }

      if (this.client === client && !client.isClosed()) {
        this.state = 'running';
        this.emitStatus();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '无法连接到抓包浏览器调试接口。';
      this.cleanupConnection();
      this.state = 'error';
      this.errorMessage = message;
      this.emitStatus();
      throw error;
    }
  }

  /**
   * Stops the active CDP session. Releases all paused intercepted requests first so
   * browser tabs never remain stalled, while keeping captured entries inspectable.
   */
  async stop(): Promise<void> {
    const client = this.client;
    if (!client) {
      if (this.state !== 'idle') {
        this.state = 'idle';
        this.mode = undefined;
        this.targetInfo = undefined;
        this.errorMessage = undefined;
        this.emitStatus();
      }
      return;
    }

    await this.forwardAll();
    if (this.interceptEnabled && !client.isClosed()) {
      await Promise.allSettled(
        [...this.attachedSessions].map(sessionId => client.send('Fetch.disable', {}, sessionId, 1500)),
      );
    }
    this.cleanupConnection();
    this.state = 'idle';
    this.mode = undefined;
    this.targetInfo = undefined;
    this.errorMessage = undefined;
    this.emitStatus();
  }

  /** Clears all captured entries from memory without disconnecting an active session. */
  clear(): void {
    this.entryOrder.length = 0;
    this.entriesById.clear();
    this.activeByNetKey.clear();
    this.storedBytes = 0;
    for (const listener of [...this.listeners]) {
      listener.onEntriesCleared?.();
    }
    this.emitStatus();
  }

  /**
   * Toggles live request interception on or off.
   * Turning interception off immediately forwards all paused requests and disables `Fetch`.
   */
  async setInterceptEnabled(enabled: boolean): Promise<void> {
    if (this.interceptEnabled === enabled) return;
    this.interceptEnabled = enabled;
    this.emitStatus();

    const client = this.client;
    if (!enabled) {
      await this.forwardAll();
    }
    if (!client || client.isClosed()) return;

    const sessions = [...this.attachedSessions];
    if (enabled) {
      await Promise.allSettled(
        sessions.map(sessionId =>
          client.send(
            'Fetch.enable',
            {patterns: [{urlPattern: '*', requestStage: 'Request'}]},
            sessionId,
          ),
        ),
      );
    } else {
      await Promise.allSettled(
        sessions.map(sessionId => client.send('Fetch.disable', {}, sessionId)),
      );
    }
  }

  /**
   * Loads full details for a captured entry, fetching its response body on demand
   * from the browser session if completed and not yet loaded.
   */
  async getEntryDetail(id: string): Promise<CaptureEntry | undefined> {
    const record = this.entriesById.get(id);
    if (!record) return undefined;
    const entry = record.entry;
    if (
      entry.state !== 'complete' ||
      entry.responseBodyLoaded ||
      !this.client ||
      this.client.isClosed()
    ) {
      return entry;
    }

    try {
      const result = await this.client.send(
        'Network.getResponseBody',
        {requestId: entry.requestId},
        entry.targetSessionId,
      );
      const rawBody = asString(result.body) ?? '';
      const base64Encoded = result.base64Encoded === true;
      const bounded = base64Encoded
        ? truncateBase64(rawBody, this.maxResponseBodyBytes)
        : truncateUtf8(rawBody, this.maxResponseBodyBytes);

      const latest = this.entriesById.get(id);
      if (!latest) return undefined;
      const updated: CaptureEntry = {
        ...latest.entry,
        responseBody: bounded.text,
        responseBodyTruncated: bounded.truncated,
        responseBodyBase64: base64Encoded,
        responseBodyLoaded: true,
      };
      this.replaceEntry(latest, updated, id);
      this.emitStatus();
      return updated;
    } catch {
      return this.entriesById.get(id)?.entry;
    }
  }

  /**
   * Resumes a paused request in the intercept queue, optionally applying edited method,
   * URL, headers, and UTF-8 body (encoded as base64 per CDP `Fetch.continueRequest`).
   */
  async forwardIntercept(pauseId: string, edit?: InterceptEdit): Promise<boolean> {
    const index = this.interceptQueue.findIndex(item => item.pauseId === pauseId);
    if (index < 0) return false;
    const [item] = this.interceptQueue.splice(index, 1);
    this.emitInterceptQueue();
    this.emitStatus();

    const client = this.client;
    if (!client || client.isClosed()) return true;

    const params: Record<string, unknown> = {requestId: item.fetchRequestId};
    if (edit?.method !== undefined) params.method = edit.method;
    if (edit?.url !== undefined) params.url = edit.url;
    if (edit?.headers !== undefined) {
      params.headers = edit.headers
        .filter(([name]) => name.length > 0 && !name.startsWith(':'))
        .map(([name, value]) => ({name, value}));
    }
    if (edit?.body !== undefined) {
      params.postData = Buffer.from(edit.body, 'utf8').toString('base64');
    }

    try {
      await client.send('Fetch.continueRequest', params, item.targetSessionId);
    } catch {
      // Session or request may already have aborted/detached.
    }
    return true;
  }

  /** Aborts a paused request in the intercept queue with CDP `errorReason: 'Aborted'`. */
  async dropIntercept(pauseId: string): Promise<boolean> {
    const index = this.interceptQueue.findIndex(item => item.pauseId === pauseId);
    if (index < 0) return false;
    const [item] = this.interceptQueue.splice(index, 1);
    this.emitInterceptQueue();
    this.emitStatus();

    const client = this.client;
    if (!client || client.isClosed()) return true;

    try {
      await client.send(
        'Fetch.failRequest',
        {requestId: item.fetchRequestId, errorReason: 'Aborted'},
        item.targetSessionId,
      );
    } catch {
      // Session or request may already have closed.
    }
    return true;
  }

  /** Immediately continues every paused request currently in the intercept queue. */
  async forwardAll(): Promise<void> {
    if (!this.interceptQueue.length) return;
    const items = this.interceptQueue.splice(0);
    this.emitInterceptQueue();
    this.emitStatus();

    const client = this.client;
    if (!client || client.isClosed()) return;

    await Promise.allSettled(
      items.map(item =>
        client.send('Fetch.continueRequest', {requestId: item.fetchRequestId}, item.targetSessionId),
      ),
    );
  }

  private async configureSession(sessionId: string): Promise<void> {
    if (this.attachedSessions.has(sessionId)) return;
    const client = this.client;
    if (!client || client.isClosed()) return;
    this.attachedSessions.add(sessionId);
    try {
      await client.send('Network.enable', {}, sessionId);
      if (this.interceptEnabled && this.client === client && !client.isClosed()) {
        await client.send(
          'Fetch.enable',
          {patterns: [{urlPattern: '*', requestStage: 'Request'}]},
          sessionId,
        );
      }
    } catch {
      // Target may detach concurrently during startup.
    }
  }

  private handleCdpEvent(event: CdpEvent): void {
    switch (event.method) {
      case 'Target.attachedToTarget':
        this.handleAttachedToTarget(event.params);
        return;
      case 'Target.detachedFromTarget':
        this.handleDetachedFromTarget(event.params);
        return;
      case 'Network.requestWillBeSent':
        this.handleRequestWillBeSent(event.params, event.sessionId ?? '');
        return;
      case 'Network.requestWillBeSentExtraInfo':
        this.handleRequestExtraInfo(event.params, event.sessionId ?? '');
        return;
      case 'Network.responseReceived':
        this.handleResponseReceived(event.params, event.sessionId ?? '');
        return;
      case 'Network.responseReceivedExtraInfo':
        this.handleResponseExtraInfo(event.params, event.sessionId ?? '');
        return;
      case 'Network.loadingFinished':
        this.handleLoadingFinished(event.params, event.sessionId ?? '');
        return;
      case 'Network.loadingFailed':
        this.handleLoadingFailed(event.params, event.sessionId ?? '');
        return;
      case 'Fetch.requestPaused':
        this.handleRequestPaused(event.params, event.sessionId ?? '');
        return;
    }
  }

  private handleAttachedToTarget(params: Record<string, unknown>): void {
    const sessionId = asString(params.sessionId);
    if (!sessionId) return;
    const info = asRecord(params.targetInfo);
    const type = info ? (asString(info.type) ?? '') : '';
    const url = info ? (asString(info.url) ?? '') : '';
    const waiting = params.waitingForDebugger === true;

    const enableTask = isCapturableTargetType(type) && !url.startsWith('devtools://')
      ? this.configureSession(sessionId)
      : Promise.resolve();

    if (waiting) {
      void enableTask.finally(() => {
        if (this.client && !this.client.isClosed()) {
          void this.client.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
        }
      });
    } else {
      void enableTask;
    }
  }

  private handleDetachedFromTarget(params: Record<string, unknown>): void {
    const sessionId = asString(params.sessionId);
    if (!sessionId) return;
    this.attachedSessions.delete(sessionId);
    const before = this.interceptQueue.length;
    for (let i = this.interceptQueue.length - 1; i >= 0; i--) {
      if (this.interceptQueue[i].targetSessionId === sessionId) {
        this.interceptQueue.splice(i, 1);
      }
    }
    if (this.interceptQueue.length !== before) {
      this.emitInterceptQueue();
      this.emitStatus();
    }
  }

  private handleRequestWillBeSent(params: Record<string, unknown>, sessionId: string): void {
    const requestId = asString(params.requestId);
    const requestObj = asRecord(params.request);
    if (!requestId || !requestObj) return;

    const url = asString(requestObj.url);
    const method = asString(requestObj.method) ?? 'GET';
    if (!url || !isCapturableUrl(url)) return;

    const netKey = `${sessionId}:${requestId}`;
    const timestamp = asNumber(params.timestamp);

    // Finalize previous hop if CDP reused requestId for an HTTP redirect.
    const redirectResponse = asRecord(params.redirectResponse);
    const existingId = this.activeByNetKey.get(netKey);
    if (redirectResponse && existingId) {
      const prevRecord = this.entriesById.get(existingId);
      if (prevRecord) {
        const durationMs =
          timestamp !== undefined && prevRecord.startMonotonicSec !== undefined
            ? Math.max(0, Math.round((timestamp - prevRecord.startMonotonicSec) * 1000))
            : prevRecord.entry.durationMs;
        const updatedPrev: CaptureEntry = {
          ...prevRecord.entry,
          status: asNumber(redirectResponse.status) ?? prevRecord.entry.status,
          statusText: asString(redirectResponse.statusText) ?? prevRecord.entry.statusText,
          responseHeaders: parseHeadersMap(redirectResponse.headers),
          ...(durationMs !== undefined ? {durationMs} : {}),
          state: 'complete',
        };
        const evictedPrev = this.replaceEntry(prevRecord, updatedPrev);
        this.emitEntryUpsert(updatedPrev, evictedPrev);
      }
    }

    const wallTime = asNumber(params.wallTime);
    const startedAt = wallTime !== undefined ? Math.round(wallTime * 1000) : this.now();
    const resourceType = asString(params.type) ?? 'Other';
    const requestHeaders = parseHeadersMap(requestObj.headers, true);
    const requestBody = extractPostData(requestObj, MAX_REQUEST_BODY_PREVIEW_BYTES);
    const initiator = parseInitiator(params.initiator);

    const id = `cap-${++this.nextEntrySeq}`;
    const entry: CaptureEntry = {
      id,
      requestId,
      targetSessionId: sessionId,
      method,
      url,
      resourceType,
      startedAt,
      requestHeaders,
      ...(requestBody !== undefined ? {requestBody} : {}),
      responseHeaders: [],
      initiator,
      state: 'pending',
    };
    const byteSize = measureEntryBytes(entry);
    this.entryOrder.push(id);
    this.entriesById.set(id, {entry, startMonotonicSec: timestamp, byteSize});
    this.activeByNetKey.set(netKey, id);
    this.storedBytes += byteSize;

    const evicted = this.evictIfNeeded();
    this.emitEntryUpsert(entry, evicted);
    this.emitStatus();
  }

  private handleRequestExtraInfo(params: Record<string, unknown>, sessionId: string): void {
    const requestId = asString(params.requestId);
    if (!requestId) return;
    const entryId = this.activeByNetKey.get(`${sessionId}:${requestId}`);
    if (!entryId) return;
    const record = this.entriesById.get(entryId);
    if (!record) return;
    const extra = parseHeadersMap(params.headers, true);
    if (!extra.length) return;
    const merged = mergeExtraHeaders(record.entry.requestHeaders, extra);
    if (merged.length === record.entry.requestHeaders.length) return;
    const updated: CaptureEntry = {...record.entry, requestHeaders: merged};
    const evicted = this.replaceEntry(record, updated);
    this.emitEntryUpsert(updated, evicted);
  }

  private handleResponseReceived(params: Record<string, unknown>, sessionId: string): void {
    const requestId = asString(params.requestId);
    const responseObj = asRecord(params.response);
    if (!requestId || !responseObj) return;
    const entryId = this.activeByNetKey.get(`${sessionId}:${requestId}`);
    if (!entryId) return;
    const record = this.entriesById.get(entryId);
    if (!record) return;

    const status = asNumber(responseObj.status);
    const statusText = asString(responseObj.statusText);
    const mimeType = asString(responseObj.mimeType);
    const responseHeaders = parseHeadersMap(responseObj.headers);
    const resourceType = asString(params.type) ?? record.entry.resourceType;
    const updated: CaptureEntry = {
      ...record.entry,
      resourceType,
      ...(status !== undefined ? {status} : {}),
      ...(statusText !== undefined ? {statusText} : {}),
      ...(mimeType !== undefined ? {mimeType} : {}),
      responseHeaders: mergeExtraHeaders(responseHeaders, record.entry.responseHeaders),
    };
    const evicted = this.replaceEntry(record, updated);
    this.emitEntryUpsert(updated, evicted);
  }

  private handleResponseExtraInfo(params: Record<string, unknown>, sessionId: string): void {
    const requestId = asString(params.requestId);
    if (!requestId) return;
    const entryId = this.activeByNetKey.get(`${sessionId}:${requestId}`);
    if (!entryId) return;
    const record = this.entriesById.get(entryId);
    if (!record) return;
    const extra = parseHeadersMap(params.headers, true);
    if (!extra.length) return;
    const merged = mergeExtraHeaders(record.entry.responseHeaders, extra);
    if (merged.length === record.entry.responseHeaders.length) return;
    const updated: CaptureEntry = {...record.entry, responseHeaders: merged};
    const evicted = this.replaceEntry(record, updated);
    this.emitEntryUpsert(updated, evicted);
  }

  private handleLoadingFinished(params: Record<string, unknown>, sessionId: string): void {
    const requestId = asString(params.requestId);
    if (!requestId) return;
    const netKey = `${sessionId}:${requestId}`;
    const entryId = this.activeByNetKey.get(netKey);
    if (!entryId) return;
    const record = this.entriesById.get(entryId);
    if (!record) return;

    const timestamp = asNumber(params.timestamp);
    const durationMs =
      timestamp !== undefined && record.startMonotonicSec !== undefined
        ? Math.max(0, Math.round((timestamp - record.startMonotonicSec) * 1000))
        : record.entry.durationMs;
    const encodedDataLength = asNumber(params.encodedDataLength);
    const updated: CaptureEntry = {
      ...record.entry,
      ...(durationMs !== undefined ? {durationMs} : {}),
      ...(encodedDataLength !== undefined ? {encodedDataLength} : {}),
      state: 'complete',
    };
    const evicted = this.replaceEntry(record, updated);
    this.emitEntryUpsert(updated, evicted);
  }

  private handleLoadingFailed(params: Record<string, unknown>, sessionId: string): void {
    const requestId = asString(params.requestId);
    if (!requestId) return;
    const netKey = `${sessionId}:${requestId}`;
    const entryId = this.activeByNetKey.get(netKey);
    if (!entryId) return;
    const record = this.entriesById.get(entryId);
    if (!record) return;

    const timestamp = asNumber(params.timestamp);
    const durationMs =
      timestamp !== undefined && record.startMonotonicSec !== undefined
        ? Math.max(0, Math.round((timestamp - record.startMonotonicSec) * 1000))
        : record.entry.durationMs;
    const errorText = asString(params.errorText) ?? (params.canceled === true ? 'Canceled' : 'Failed');
    const updated: CaptureEntry = {
      ...record.entry,
      ...(durationMs !== undefined ? {durationMs} : {}),
      errorText,
      state: 'failed',
    };
    const evicted = this.replaceEntry(record, updated);
    this.emitEntryUpsert(updated, evicted);
  }

  private handleRequestPaused(params: Record<string, unknown>, sessionId: string): void {
    const fetchRequestId = asString(params.requestId);
    const requestObj = asRecord(params.request);
    if (!fetchRequestId || !requestObj) return;

    const url = asString(requestObj.url) ?? '';
    const method = asString(requestObj.method) ?? 'GET';
    const resourceType = asString(params.resourceType) ?? 'Other';

    const shouldPause =
      this.interceptEnabled &&
      isCapturableUrl(url) &&
      matchesCaptureFilter(method, url, resourceType, this.filter);

    if (!shouldPause) {
      if (this.client && !this.client.isClosed()) {
        void this.client.send('Fetch.continueRequest', {requestId: fetchRequestId}, sessionId).catch(() => {});
      }
      return;
    }

    const headers = parseHeadersMap(requestObj.headers, true);
    const body = extractPostData(requestObj, MAX_REQUEST_BODY_PREVIEW_BYTES);
    const paused: InterceptedRequest = {
      pauseId: `pause-${++this.nextPauseSeq}`,
      targetSessionId: sessionId,
      fetchRequestId,
      method,
      url,
      resourceType,
      headers,
      ...(body !== undefined ? {body} : {}),
      timestamp: this.now(),
    };
    this.interceptQueue.push(paused);
    this.emitInterceptQueue();
    this.emitStatus();
  }

  private replaceEntry(record: InternalEntry, nextEntry: CaptureEntry, protectId?: string): string[] {
    const nextSize = measureEntryBytes(nextEntry);
    this.storedBytes += nextSize - record.byteSize;
    record.entry = nextEntry;
    record.byteSize = nextSize;
    return this.evictIfNeeded(protectId);
  }

  private evictIfNeeded(protectId?: string): string[] {
    const evicted: string[] = [];
    while (
      this.entryOrder.length > 0 &&
      (this.entryOrder.length > this.maxEntries || this.storedBytes > this.maxStoredBytes)
    ) {
      let victimIndex = 0;
      if (protectId && this.entryOrder[0] === protectId) {
        if (this.entryOrder.length === 1) break;
        victimIndex = 1;
      }
      const [victimId] = this.entryOrder.splice(victimIndex, 1);
      const victim = this.entriesById.get(victimId);
      if (victim) {
        this.storedBytes = Math.max(0, this.storedBytes - victim.byteSize);
        this.entriesById.delete(victimId);
        const netKey = `${victim.entry.targetSessionId}:${victim.entry.requestId}`;
        if (this.activeByNetKey.get(netKey) === victimId) {
          this.activeByNetKey.delete(netKey);
        }
      }
      evicted.push(victimId);
    }
    return evicted;
  }

  private handleClientClosed(closedClient: CdpClient): void {
    if (this.client !== closedClient) return;
    this.cleanupConnection();
    if (this.state === 'running' || this.state === 'starting') {
      this.state = 'idle';
      this.mode = undefined;
      this.targetInfo = undefined;
      this.emitStatus();
    }
  }

  private cleanupConnection(): void {
    for (const unsub of this.clientUnsubs.splice(0)) {
      unsub();
    }
    const client = this.client;
    this.client = undefined;
    if (client && !client.isClosed()) {
      client.close();
    }
    this.attachedSessions.clear();
    if (this.interceptQueue.length > 0) {
      this.interceptQueue.length = 0;
      this.emitInterceptQueue();
    }
  }

  private emitStatus(): void {
    const snapshot = this.getStatus();
    for (const listener of [...this.listeners]) {
      listener.onStatus?.(snapshot);
    }
  }

  private emitEntryUpsert(entry: CaptureEntry, evictedIds?: readonly string[]): void {
    const summary = summarizeCaptureEntry(entry);
    const evicted = evictedIds && evictedIds.length > 0 ? evictedIds : undefined;
    for (const listener of [...this.listeners]) {
      listener.onEntryUpsert?.(summary, evicted);
    }
  }

  private emitInterceptQueue(): void {
    const snapshot = [...this.interceptQueue];
    for (const listener of [...this.listeners]) {
      listener.onInterceptQueue?.(snapshot);
    }
  }
}
