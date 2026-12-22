import {requestUrl} from './query';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import {checkServerIdentity} from 'node:tls';
import {urlToHttpOptions} from 'node:url';
import { open, rename, unlink, type FileHandle } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { TextDecoder } from 'node:util';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { parseClientMessage, type ErrorCode, type Pair, type ProxyMode, type RequestDraft, type ResponseView } from './protocol';

import {prepareBody, type UploadBody, type UploadGrants} from './upload';
import {EventWindow} from './eventWindow';
import type {EventSnapshot, PhaseTimes} from './protocol';
import {RequestError} from './requestError';
export {RequestError} from './requestError';

/** Per-execution limits and host capabilities. */
export interface ExecutionOptions {
  /** Called once after validation and upload preparation, at the first HTTP dispatch. */
  onDispatch?: () => void;
  proxyMode?: ProxyMode;
  timeoutMs: number;
  followRedirects: boolean;
  maxRedirects: number;
  previewBytes: number;
  maxResponseBytes: number;
  signal: AbortSignal;
  eventIdleMs?: number;
  onEvents?: (snapshot: EventSnapshot) => void;
  maskEventText?: (text: string) => string;
  openUpload?: UploadGrants['openFile'];
  downloadPath?: string;
  authenticated?: boolean;
  /**
   * Observes decoded response chunks for diagnostics. Omit in normal requests; callbacks
   * run synchronously in the receive transform and must not retain chunk data.
   */
  onDecodedChunk?: (bytes: number, chunkCount: number) => void;
}

function errorCode(error: unknown): string {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : '';
}

/** Converts transport failures into a bounded code without copying exception messages. */
export function classifyError(error: unknown): ErrorCode {
  if (error instanceof RequestError) return error.code;
  const code = errorCode(error);
  if (/TLS|CERT|SELF_SIGNED|ISSUER|^DEPTH_ZERO|UNABLE_TO_VERIFY|^ERR_SSL/.test(code)) return 'tls';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns';
  if (/^E(?:CONN|HOST|NET|PIPE|TIMEDOUT)/.test(code) || code === 'ERR_STREAM_PREMATURE_CLOSE') return 'connection';
  if (code.startsWith('Z_') || code.startsWith('ERR__ERROR_')) return 'encoding';
  return 'network';
}

function parseUrl(value: string, base?: URL): URL {
  if (/[\x00-\x20\x7f]/.test(value) || (!base && !/^https?:\/\//i.test(value))) throw new RequestError('invalid');
  let url: URL;
  try { url = new URL(value, base); } catch { throw new RequestError('invalid'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new RequestError('invalid');
  url.hash = '';
  return url;
}

// Each hop owns a non-pooling agent. The inherited branch leaves connection creation
// to the host; proxies may rewrite the path before serializing the header list.
function createRequest(url: URL, method: string, raw: string[], signal: AbortSignal, mode: ProxyMode): http.ClientRequest {
  const secure = url.protocol === 'https:';
  if (mode === 'direct') {
    const agent = secure ? new https.Agent({keepAlive: false, rejectUnauthorized: true}) : new http.Agent({keepAlive: false});
    return new http.ClientRequest({...urlToHttpOptions(url), method, headers: ['Host', url.host, ...raw], signal, agent});
  }
  const options: https.RequestOptions = {method, signal, agent: false, rejectUnauthorized: true};
  // A tunnel socket can report localhost instead of the destination for IP literals.
  // Always check the certificate against this hop's URL, never the proxy socket.
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (secure) options.checkServerIdentity = (_host, cert) => checkServerIdentity(hostname, cert);
  // Node supplies Host from the URL. A raw header array is lost when the host's
  // HTTP proxy rebuilds the request line in absolute form.
  const request = (secure ? https : http).request(url, options);
  for (let index = 0; index < raw.length; index += 2) request.appendHeader(raw[index], raw[index + 1]);
  return request;
}

function openResponse(url: URL, mode: ProxyMode, method: string, headers: Pair[], body: UploadBody | undefined, signal: AbortSignal, phases: PhaseTimes): Promise<IncomingMessage> {
  const raw = headers.flat();
  if (!headers.some(([key]) => key.toLowerCase() === 'accept-encoding')) raw.push('Accept-Encoding', 'gzip, deflate, br');
  if (body !== undefined) raw.push('Content-Length', String(body.length));
  return new Promise((resolve, reject) => {
    const request = createRequest(url, method, raw, signal, mode);
    let responded = false;
    request.once('response', response => {
      // An early response (e.g. 413) terminates the upload, even if the peer stops reading.
      responded = true;
      if (!request.writableEnded) request.end();
      resolve(response);
    });
    const hopStart = performance.now();
    request.once('socket', socket => {
      if (socket.connecting && !request.reusedSocket) {
        socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
          phases.connectMs = Math.round(performance.now() - hopStart);
        });
      }
      socket.prependOnceListener('data', () => {phases.firstByteMs = Math.round(performance.now() - hopStart);});
    });
    request.once('error', reject);
    request.once('upgrade', (_response, socket) => {
      socket.destroy();
      reject(new RequestError('network'));
    });
    async function writeBody(): Promise<void> {
      if (body) for await (const chunk of body.chunks()) {
        if (responded || request.destroyed) return;
        await new Promise<void>((done, fail) => request.write(chunk, error => error ? fail(error) : done()));
        if (responded || request.destroyed) return;
      }
      if (!responded) request.end();
    }
    void writeBody().catch((error: unknown) => {
      if (!responded) {reject(error); request.destroy();}
    });
  });
}

function byteLimiter(max: number, update: (size: number) => void = () => {}): Transform {
  let bytes = 0;
  return new Transform({ transform(chunk: Buffer, _encoding, callback) {
    bytes += chunk.length;
    update(bytes);
    if (bytes > max) callback(new RequestError('responseLimit'));
    else callback(null, chunk);
  } });
}

function decoders(value: string, max: number): Transform[] {
  const encodings = value.split(',').map(v => v.trim().toLowerCase()).filter(v => v !== 'identity' && v !== '').reverse();
  if (encodings.length > 4) throw new RequestError('encoding');
  return encodings.flatMap(encoding => {
    const decoder = encoding === 'gzip' || encoding === 'x-gzip' ? createGunzip() : encoding === 'br' ?
      createBrotliDecompress() : encoding === 'deflate' ? createInflate() : undefined;
    if (!decoder) throw new RequestError('encoding');
    return [decoder, byteLimiter(max)];
  });
}

function previewFor(buffer: Buffer, contentType: string, truncated: boolean): ResponseView['preview'] {
  const type = contentType.split(';', 1)[0].trim().toLowerCase();
  const json = type === 'application/json' || type.endsWith('+json');
  const textual = json || type.startsWith('text/') || type.endsWith('+xml') ||
    ['application/xml', 'application/javascript', 'application/x-www-form-urlencoded', 'application/yaml'].includes(type);
  if (type && !textual) return { kind: 'binary' };
  if (!type && buffer.some(byte => byte < 32 && byte !== 9 && byte !== 10 && byte !== 13)) return { kind: 'binary' };
  const charset = /;\s*charset\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  let decoder: TextDecoder;
  try { decoder = new TextDecoder(charset?.[1] ?? charset?.[2] ?? 'utf-8', { fatal: !type }); }
  catch { decoder = new TextDecoder('utf-8'); }
  try { return { kind: 'text', text: decoder.decode(buffer, { stream: truncated }), json }; }
  catch { return { kind: 'binary' }; }
}

const redirectCodes = new Set([301, 302, 303, 307, 308]);
const bodyHeaders = new Set(['content-type', 'content-encoding', 'content-language', 'content-location', 'content-md5', 'digest', 'content-digest']);

/** Sends one logical request using the same network policy across redirect hops. */
export async function executeRequest(draft: RequestDraft, options: ExecutionOptions): Promise<ResponseView> {
  const mode = options.proxyMode ?? 'direct';
  const validated = parseClientMessage({ type: 'send', draft, save: false });
  if (validated?.type !== 'send') throw new RequestError('invalid');
  draft = validated.draft;
  let url = parseUrl(requestUrl(draft, false).trim());
  let method = draft.method.toUpperCase(); // Node's HTTP/1.1 client normalizes methods to uppercase.
  let headers = draft.headers;
  if (draft.body !== undefined && Buffer.byteLength(draft.body) > 4 * 1024 * 1024) throw new RequestError('invalid');
  let prepared: UploadBody | undefined;
  const controller = new AbortController();
  const cancel = () => controller.abort(new RequestError('cancelled'));
  if (options.signal.aborted) cancel();
  else options.signal.addEventListener('abort', cancel, { once: true });
  const signal = controller.signal;
  let timer = setTimeout(() => controller.abort(new RequestError('timeout')), options.timeoutMs);
  const start = performance.now();
  let update: NodeJS.Timeout | undefined;
  let events: EventWindow | undefined;
  let dirty = false;
  const publish = () => {
    update = undefined;
    if (events && dirty) options.onEvents?.(events.snapshot());
    dirty = false;
  };
  let phases: PhaseTimes = {downloadMs: 0};
  let file: FileHandle | undefined;
  let temp: string | undefined;
  let response: IncomingMessage | undefined;
  try {
    signal.throwIfAborted();
    const types = headers.filter(([name]) => name.toLowerCase() === 'content-type');
    if (draft.payload && types.length && (types.length > 1 || draft.payload.kind === 'multipart' ||
      (draft.payload.kind === 'form' && types[0][1].trim().toLowerCase() !== 'application/x-www-form-urlencoded'))) throw new RequestError('uploadType');
    prepared = await prepareBody(draft, signal, options.openUpload);
    let body = prepared;
    if (body?.contentType && !types.length) headers = [...headers, ['Content-Type', body.contentType]];
    if (options.downloadPath) {
      const candidate = join(dirname(options.downloadPath), `.vscpost-${randomUUID()}.tmp`);
      try { file = await open(candidate, 'wx', 0o600); } catch { throw new RequestError('save'); }
      temp = candidate;
    }
    let redirects = 0;
    while (true) {
      signal.throwIfAborted();
      phases = {downloadMs: 0};
      if (!redirects) options.onDispatch?.();
      response = await openResponse(url, mode, method, headers, body, signal, phases);
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      if (!options.followRedirects || !options.maxRedirects || !redirectCodes.has(status) || !location) break;
      response.destroy();
      response = undefined;
      if (redirects >= options.maxRedirects) throw new RequestError('redirect');
      let next: URL;
      try { next = parseUrl(location, url); } catch { throw new RequestError('redirect'); }
      if (url.protocol === 'https:' && next.protocol === 'http:') throw new RequestError('downgrade');
      if ((status === 303 && method !== 'HEAD') || ((status === 301 || status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
        headers = headers.filter(([key]) => !bodyHeaders.has(key.toLowerCase()));
      }
      if (next.origin !== url.origin) {
        if (options.authenticated) throw new RequestError('authRedirect');
        if (body?.length || body?.hasFiles) throw new RequestError('crossOriginBody');
        body = undefined;
        // The client cannot distinguish arbitrary user-defined API keys from ordinary fields.
        headers = [];
      }
      if (body?.hasFiles) throw new RequestError('uploadReplay');
      url = next;
      redirects++;
    }
    const headersAt = performance.now();
    let wireBytes = 0;
    let decodedBytes = 0;
    const encoding = response.headers['content-encoding'];
    const noBody = method === 'HEAD' || response.statusCode === 204 || response.statusCode === 304;
    const decompress = !noBody && encoding ? decoders(String(encoding), options.maxResponseBytes) : [];
    const streaming = !noBody && response.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() === 'text/event-stream';
    if (streaming) {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new RequestError('timeout')), options.eventIdleMs ?? 60000);
      if (options.previewBytes && options.onEvents) events = new EventWindow(options.previewBytes, options.maskEventText ?? (text => text));
      options.onEvents?.({events: [], omitted: 0});
    }
    const preview = Buffer.allocUnsafe(streaming ? 0 : options.previewBytes);
    let previewLength = 0;
    let decodedChunks = 0;
    const collect = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      decodedBytes += chunk.length;
      if (decodedBytes > options.maxResponseBytes) return callback(new RequestError('responseLimit'));
      decodedChunks++;
      options.onDecodedChunk?.(decodedBytes, decodedChunks);
      if (events?.push(chunk)) {
        dirty = true;
        update ??= setTimeout(publish, 80);
      }
      const take = Math.min(chunk.length, preview.length - previewLength);
      if (take > 0) { chunk.copy(preview, previewLength, 0, take); previewLength += take; }
      callback(null, chunk);
    } });
    const target = file?.createWriteStream() ?? new Writable({ write(_chunk, _encoding, done) { done(); } });
    let writeFailed = false;
    if (file) target.on('error', (error: Error) => {
      const code = errorCode(error);
      if (['ENOSPC', 'EIO', 'EBADF', 'EFBIG', 'EPERM', 'EACCES', 'EROFS', 'EDQUOT'].includes(code)) writeFailed = true;
    });
    try {
      await pipeline([response, byteLimiter(options.maxResponseBytes, n => { wireBytes = n; if (streaming) timer.refresh(); }), ...decompress, collect, target], { signal });
    } catch (error) { throw writeFailed ? new RequestError('save') : error; }
    signal.throwIfAborted();
    phases.downloadMs = Math.round(performance.now() - headersAt);
    if (temp && options.downloadPath) {
      try { await rename(temp, options.downloadPath); } catch { throw new RequestError('save'); }
      temp = undefined;
    }
    const rawHeaders: Pair[] = [];
    for (let i = 0; i < response.rawHeaders.length; i += 2) rawHeaders.push([response.rawHeaders[i], response.rawHeaders[i + 1]]);
    const truncated = options.previewBytes > 0 && !streaming && decodedBytes > previewLength;
    return {
      status: response.statusCode ?? 0, statusText: response.statusMessage ?? '', protocol: `HTTP/${response.httpVersion}`,
      phases, durationMs: Math.round(performance.now() - start), wireBytes, decodedBytes, redirects, headers: rawHeaders, truncated,
      preview: !options.previewBytes ? { kind: 'disabled' } : streaming ? {kind: 'events'} : previewFor(preview.subarray(0, previewLength), response.headers['content-type'] ?? '', truncated),
      saved: !!options.downloadPath
    };
  } catch (error) {
    // A download may fail after headers arrived. Never describe that as a missing response.
    throw new RequestError(classifyError(signal.aborted ? signal.reason : error), response?.statusCode);
  } finally {
    clearTimeout(update); publish();
    await prepared?.close();
    clearTimeout(timer);
    options.signal.removeEventListener('abort', cancel);
    if (response && !response.complete) response.destroy();
    try { await file?.close(); } catch { /* Pipeline or the original error owns the outcome. */ }
    if (temp) await unlink(temp).catch(() => {});
  }
}
