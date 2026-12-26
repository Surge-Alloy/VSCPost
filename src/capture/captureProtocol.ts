import {validHeader, type Pair, type RequestDraft} from '../protocol';
import {splitAddress} from '../query';
import {parseSelectionCapture, type SelectionCaptureMessage} from '../scratchpadProtocol';

const METHOD_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const MAX_URL_LENGTH = 16_384;
const MAX_BODY_LENGTH = 4 * 1024 * 1024;
const MAX_HEADERS_COUNT = 100;
const MAX_HEADERS_CHARS = 16_384;
const MAX_EDIT_HEADERS_COUNT = 200;
const MAX_EDIT_HEADERS_CHARS = 65_536;
const MAX_ID_LENGTH = 128;

const STATIC_RESOURCE_TYPES = new Set([
  'image',
  'stylesheet',
  'font',
  'media',
  'manifest',
  'texttrack',
]);

const STATIC_EXTENSIONS = new Set([
  '.css', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico', '.webp', '.avif', '.bmp',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.webm', '.ogg', '.wav', '.avi', '.mov', '.m4a', '.m4v',
  '.map',
]);

/** One JavaScript call frame extracted from a CDP Runtime.StackTrace. */
export interface InitiatorFrame {
  readonly functionName: string;
  readonly url: string;
  readonly lineNumber: number;
  readonly columnNumber: number;
}

/** Origin metadata for a captured request, including JS call frames when script-initiated. */
export interface InitiatorInfo {
  readonly type: string;
  readonly url?: string;
  readonly lineNumber?: number;
  readonly columnNumber?: number;
  readonly stack: readonly InitiatorFrame[];
}

/** Captured HTTP(S) request and response details stored only in memory. */
export interface CaptureEntry {
  readonly id: string;
  readonly requestId: string;
  readonly targetSessionId: string;
  readonly method: string;
  readonly url: string;
  readonly resourceType: string;
  readonly startedAt: number;
  readonly durationMs?: number;
  readonly status?: number;
  readonly statusText?: string;
  readonly mimeType?: string;
  readonly encodedDataLength?: number;
  readonly requestHeaders: readonly Pair[];
  readonly requestBody?: string;
  readonly responseHeaders: readonly Pair[];
  readonly responseBody?: string;
  readonly responseBodyTruncated?: boolean;
  readonly responseBodyBase64?: boolean;
  readonly responseBodyLoaded?: boolean;
  readonly errorText?: string;
  readonly initiator: InitiatorInfo;
  readonly state: 'pending' | 'complete' | 'failed';
}

/** Compact row summary pushed to the Capture Webview table. */
export interface CaptureEntrySummary {
  readonly id: string;
  readonly method: string;
  readonly url: string;
  readonly resourceType: string;
  readonly startedAt: number;
  readonly durationMs?: number;
  readonly status?: number;
  readonly statusText?: string;
  readonly errorText?: string;
  readonly state: 'pending' | 'complete' | 'failed';
  readonly hasInitiatorStack: boolean;
}

/** Paused browser request held in the live intercept FIFO queue. */
export interface InterceptedRequest {
  readonly pauseId: string;
  readonly targetSessionId: string;
  readonly fetchRequestId: string;
  readonly method: string;
  readonly url: string;
  readonly resourceType: string;
  readonly headers: readonly Pair[];
  readonly body?: string;
  readonly timestamp: number;
}

/** Active filter settings applied to live interception and table display. */
export interface InterceptFilter {
  readonly urlContains: string;
  readonly methods: readonly string[];
  readonly hideStatic: boolean;
}

/** User-supplied modifications applied when forwarding an intercepted request. */
export interface InterceptEdit {
  readonly method?: string;
  readonly url?: string;
  readonly headers?: readonly Pair[];
  readonly body?: string;
}

/** Current session status synchronized to the Capture Webview. */
export interface CaptureStatus {
  readonly state: 'idle' | 'starting' | 'running' | 'error';
  readonly mode?: 'launched' | 'attached';
  readonly targetInfo?: string;
  readonly error?: string;
  readonly interceptEnabled: boolean;
  readonly entryCount: number;
  readonly storedBytes: number;
  readonly queueLength: number;
}

/** Strict union of messages accepted from the Capture Webview. */
export type CaptureClientMessage =
  | {readonly type: 'ready'}
  | {readonly type: 'launch'; readonly startUrl?: string}
  | {readonly type: 'attach'; readonly port: number}
  | {readonly type: 'stop'}
  | {readonly type: 'clear'}
  | {readonly type: 'setIntercept'; readonly enabled: boolean}
  | {readonly type: 'setFilter'; readonly filter: InterceptFilter}
  | {readonly type: 'selectEntry'; readonly id: string}
  | {readonly type: 'forwardIntercept'; readonly pauseId: string; readonly edit?: InterceptEdit}
  | {readonly type: 'dropIntercept'; readonly pauseId: string}
  | {readonly type: 'forwardAll'}
  | {readonly type: 'openInTab'; readonly entryId?: string; readonly pauseId?: string; readonly edit?: InterceptEdit}
  | {readonly type: 'copyCurl'; readonly entryId?: string; readonly pauseId?: string; readonly edit?: InterceptEdit}
  | SelectionCaptureMessage;

/** Strict union of messages sent from the extension host to the Capture Webview. */
export type CaptureHostMessage =
  | {readonly type: 'trust'; readonly trusted: boolean}
  | {readonly type: 'status'; readonly status: CaptureStatus}
  | {readonly type: 'filter'; readonly filter: InterceptFilter}
  | {readonly type: 'entries'; readonly entries: readonly CaptureEntrySummary[]}
  | {readonly type: 'entryUpsert'; readonly entry: CaptureEntrySummary; readonly evictedIds?: readonly string[]}
  | {readonly type: 'entryDetail'; readonly entry: CaptureEntry}
  | {readonly type: 'interceptQueue'; readonly queue: readonly InterceptedRequest[]}
  | {readonly type: 'notice'; readonly text: string; readonly isError?: boolean};

/** Default capture filter: hides images/CSS/fonts/media while keeping APIs and scripts visible. */
export const DEFAULT_INTERCEPT_FILTER: InterceptFilter = {
  urlContains: '',
  methods: [],
  hideStatic: true,
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function isBoundedId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH && !/[\x00-\x1f\x7f]/.test(value);
}

function parseEditPairs(value: unknown): Pair[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_EDIT_HEADERS_COUNT) return undefined;
  const result: Pair[] = [];
  let totalChars = 0;
  for (const item of value) {
    if (!Array.isArray(item) || item.length !== 2) return undefined;
    const [name, val] = item;
    if (typeof name !== 'string' || typeof val !== 'string' || !name.length) return undefined;
    if (!METHOD_TOKEN.test(name) || /[^\t\x20-\x7e\x80-\xff]/.test(val)) return undefined;
    totalChars += name.length + val.length;
    if (totalChars > MAX_EDIT_HEADERS_CHARS) return undefined;
    result.push([name, val]);
  }
  return result;
}

function parseInterceptEdit(value: unknown): InterceptEdit | undefined {
  if (value === undefined) return undefined;
  const obj = asRecord(value);
  if (!obj) return undefined;
  let method: string | undefined;
  if (obj.method !== undefined) {
    if (
      typeof obj.method !== 'string' ||
      obj.method.length === 0 ||
      obj.method.length > 64 ||
      !METHOD_TOKEN.test(obj.method) ||
      obj.method.toUpperCase() === 'CONNECT'
    ) {
      return undefined;
    }
    method = obj.method;
  }
  let url: string | undefined;
  if (obj.url !== undefined) {
    if (typeof obj.url !== 'string' || obj.url.length === 0 || obj.url.length > MAX_URL_LENGTH || /[\r\n\0]/.test(obj.url)) {
      return undefined;
    }
    url = obj.url;
  }
  let headers: Pair[] | undefined;
  if (obj.headers !== undefined) {
    headers = parseEditPairs(obj.headers);
    if (!headers) return undefined;
  }
  let body: string | undefined;
  if (obj.body !== undefined) {
    if (typeof obj.body !== 'string' || obj.body.length > MAX_BODY_LENGTH) return undefined;
    body = obj.body;
  }
  return {
    ...(method !== undefined ? {method} : {}),
    ...(url !== undefined ? {url} : {}),
    ...(headers !== undefined ? {headers} : {}),
    ...(body !== undefined ? {body} : {}),
  };
}

function parseFilter(value: unknown): InterceptFilter | undefined {
  const obj = asRecord(value);
  if (!obj || typeof obj.urlContains !== 'string' || obj.urlContains.length > 512 || typeof obj.hideStatic !== 'boolean') {
    return undefined;
  }
  if (!Array.isArray(obj.methods) || obj.methods.length > 20) return undefined;
  const methods: string[] = [];
  for (const item of obj.methods) {
    if (typeof item !== 'string' || item.length === 0 || item.length > 32 || !METHOD_TOKEN.test(item)) {
      return undefined;
    }
    methods.push(item.toUpperCase());
  }
  return {urlContains: obj.urlContains, methods, hideStatic: obj.hideStatic};
}

/** Validates and narrows an untrusted Capture Webview message before host dispatch. */
export function parseCaptureClientMessage(raw: unknown): CaptureClientMessage | undefined {
  const obj = asRecord(raw);
  if (!obj || typeof obj.type !== 'string') return undefined;

  switch (obj.type) {
    case 'ready':
    case 'stop':
    case 'clear':
    case 'forwardAll':
      return {type: obj.type};
    case 'launch': {
      if (obj.startUrl === undefined) return {type: 'launch'};
      if (typeof obj.startUrl !== 'string' || obj.startUrl.length > 2048) return undefined;
      const trimmed = obj.startUrl.trim();
      if (trimmed && trimmed !== 'about:blank') {
        try {
          const parsed = new URL(trimmed);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
        } catch {
          return undefined;
        }
      }
      return {type: 'launch', startUrl: trimmed || undefined};
    }
    case 'attach':
      if (typeof obj.port !== 'number' || !Number.isInteger(obj.port) || obj.port < 1 || obj.port > 65535) {
        return undefined;
      }
      return {type: 'attach', port: obj.port};
    case 'setIntercept':
      if (typeof obj.enabled !== 'boolean') return undefined;
      return {type: 'setIntercept', enabled: obj.enabled};
    case 'setFilter': {
      const filter = parseFilter(obj.filter);
      return filter ? {type: 'setFilter', filter} : undefined;
    }
    case 'selectEntry':
      return isBoundedId(obj.id) ? {type: 'selectEntry', id: obj.id} : undefined;
    case 'forwardIntercept': {
      if (!isBoundedId(obj.pauseId)) return undefined;
      if (obj.edit !== undefined) {
        const edit = parseInterceptEdit(obj.edit);
        if (!edit) return undefined;
        return {type: 'forwardIntercept', pauseId: obj.pauseId, edit};
      }
      return {type: 'forwardIntercept', pauseId: obj.pauseId};
    }
    case 'dropIntercept':
      return isBoundedId(obj.pauseId) ? {type: 'dropIntercept', pauseId: obj.pauseId} : undefined;
    case 'openInTab':
    case 'copyCurl': {
      const hasEntry = obj.entryId !== undefined;
      const hasPause = obj.pauseId !== undefined;
      if (hasEntry === hasPause) return undefined;
      if (hasEntry) {
        return isBoundedId(obj.entryId) ? {type: obj.type, entryId: obj.entryId} : undefined;
      }
      if (!isBoundedId(obj.pauseId)) return undefined;
      if (obj.edit !== undefined) {
        const edit = parseInterceptEdit(obj.edit);
        if (!edit) return undefined;
        return {type: obj.type, pauseId: obj.pauseId, edit};
      }
      return {type: obj.type, pauseId: obj.pauseId};
    }
    case 'captureSelection':
      return parseSelectionCapture(raw);
    default:
      return undefined;
  }
}

/** Projects a full {@link CaptureEntry} down to its table summary representation. */
export function summarizeCaptureEntry(entry: CaptureEntry): CaptureEntrySummary {
  return {
    id: entry.id,
    method: entry.method,
    url: entry.url,
    resourceType: entry.resourceType,
    startedAt: entry.startedAt,
    ...(entry.durationMs !== undefined ? {durationMs: entry.durationMs} : {}),
    ...(entry.status !== undefined ? {status: entry.status} : {}),
    ...(entry.statusText !== undefined ? {statusText: entry.statusText} : {}),
    ...(entry.errorText !== undefined ? {errorText: entry.errorText} : {}),
    state: entry.state,
    hasInitiatorStack: entry.initiator.stack.length > 0,
  };
}

/**
 * Identifies static web assets (images, stylesheets, fonts, media, source maps) by CDP
 * resource type or URL pathname extension while preserving XHR, Fetch, Document, and Script.
 */
export function isStaticResource(resourceType: string, url: string): boolean {
  if (STATIC_RESOURCE_TYPES.has(resourceType.trim().toLowerCase())) return true;
  let pathname = url;
  try {
    pathname = new URL(url).pathname;
  } catch {
    const end = url.search(/[?#]/);
    pathname = end >= 0 ? url.slice(0, end) : url;
  }
  const dot = pathname.lastIndexOf('.');
  if (dot < 0) return false;
  const slash = pathname.lastIndexOf('/');
  if (dot < slash) return false;
  return STATIC_EXTENSIONS.has(pathname.slice(dot).toLowerCase());
}

/** Evaluates whether a request matches the active {@link InterceptFilter}. */
export function matchesCaptureFilter(
  method: string,
  url: string,
  resourceType: string,
  filter: InterceptFilter,
): boolean {
  if (filter.hideStatic && isStaticResource(resourceType, url)) return false;
  if (filter.methods.length > 0 && !filter.methods.includes(method.toUpperCase())) return false;
  const needle = filter.urlContains.trim().toLowerCase();
  if (needle && !url.toLowerCase().includes(needle)) return false;
  return true;
}

function clampDraftUrl(rawUrl: string): string {
  let url = rawUrl.trim().replace(/[\r\n\0]/g, '');
  if (url.length > MAX_URL_LENGTH) {
    url = url.slice(0, MAX_URL_LENGTH);
  }
  // Ensure compatibility with RequestDraft v2's 100-query-parameter cap.
  const parts = splitAddress(url);
  if (parts.search.length > 1) {
    const queryParts = parts.search.slice(1).split('&');
    if (queryParts.length > 100) {
      url = `${parts.base}?${queryParts.slice(0, 100).join('&')}${parts.fragment}`;
    }
  }
  return url;
}

/**
 * Converts a captured or intercepted HTTP request into a valid `version: 2` {@link RequestDraft}.
 * Drops managed/forbidden and pseudo-headers via {@link validHeader} while preserving header order,
 * repeated headers, and body bounds so the result always passes `parseDraft`.
 */
export function capturedToDraft(source: {
  readonly method: string;
  readonly url: string;
  readonly headers: readonly Pair[];
  readonly body?: string;
}): RequestDraft {
  const rawMethod = source.method.trim();
  const method =
    rawMethod.length > 0 &&
    rawMethod.length <= 64 &&
    METHOD_TOKEN.test(rawMethod) &&
    rawMethod.toUpperCase() !== 'CONNECT'
      ? rawMethod
      : 'GET';

  const url = clampDraftUrl(source.url);
  if (!url) {
    throw new Error('Captured request URL is empty.');
  }

  const headers: Pair[] = [];
  let totalHeaderChars = 0;
  for (const [name, value] of source.headers) {
    if (headers.length >= MAX_HEADERS_COUNT) break;
    if (!validHeader(name, value)) continue;
    const pairChars = name.length + value.length;
    if (totalHeaderChars + pairChars > MAX_HEADERS_CHARS) continue;
    totalHeaderChars += pairChars;
    headers.push([name, value]);
  }

  const body =
    source.body !== undefined
      ? source.body.length > MAX_BODY_LENGTH
        ? source.body.slice(0, MAX_BODY_LENGTH)
        : source.body
      : undefined;

  return {
    version: 2,
    method,
    url,
    query: [],
    headers,
    ...(body !== undefined ? {body} : {}),
  };
}

function shellWord(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`;
}

/** Formats a captured request draft as a replayable POSIX cURL command. */
export function formatCapturedCurl(draft: RequestDraft): string {
  const address = draft.url.trim().split('#')[0];
  let parsed: URL;
  try {
    parsed = new URL(address);
  } catch {
    throw new Error('无效的 HTTP(S) URL，无法生成 cURL。');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持 HTTP(S) 请求生成 cURL。');
  }
  if ([address, draft.body ?? '', ...draft.headers.flat()].some(value => value.includes('\0'))) {
    throw new Error('请求包含空字节，无法用 POSIX cURL 命令表示。');
  }
  const method = draft.method.toUpperCase();
  const args = ['curl --globoff', `--request ${shellWord(method)}`, `--url ${shellWord(address)}`];
  const headerNames = draft.headers.map(([name]) => name.toLowerCase());
  for (const [name, value] of draft.headers) {
    args.push(`--header ${shellWord(value ? `${name}: ${value}` : `${name};`)}`);
  }
  const body = draft.body;
  const sendViaStdin = body !== undefined && /[^\x00-\x7f]/.test(body);
  if (body !== undefined) {
    if (!headerNames.includes('content-type')) args.push("--header 'Content-Type:'");
    args.push(sendViaStdin ? "--data-binary '@-'" : `--data-raw ${shellWord(body)}`);
  }
  const prefix = sendViaStdin && body !== undefined ? `printf '%s' ${shellWord(body)} | ` : '';
  return prefix + args.join(' \\\n  ');
}
