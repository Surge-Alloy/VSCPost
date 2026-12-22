import {splitAddress} from './query';
import {isSlot, parseStructuredBody, type StructuredBody, type FileSlot} from './bodySpec';
import {parseAuth, type AuthSpec} from './authSpec';
import type {ToolPreferences} from './tools/hoverPolicy';
import type {HighlightPreferences} from './highlight';
import type {SelectionCaptureMessage} from './scratchpadProtocol';
export type Pair = [name: string, value: string];

/** Editable request, preserving the order of repeated fields. */
export interface RequestDraft {
  /** V2 stores the complete query in url. Only legacy drafts may append separate rows. */
  version?: 2;
  method: string;
  url: string;
  query: Pair[];
  headers: Pair[];
  body?: string;
  payload?: StructuredBody;
  environment?: string;
  auth?: AuthSpec;
}

/** One complete event, after preview masking. */
export interface StreamEvent {name: string; id: string; data: string}
/** Latest events within the configured byte window. */
export interface EventSnapshot {events: StreamEvent[]; omitted: number}
/** Monotonic measurements for the final HTTP hop. */
export interface PhaseTimes {connectMs?: number; firstByteMs?: number; downloadMs: number}
/** Application-layer routing preference, not a measurement of the network path. */
export type ProxyMode = 'direct' | 'inherit';

/** Completed response metadata and bounded preview. */
export interface ResponseView {
  phases: PhaseTimes;
  status: number;
  statusText: string;
  protocol: string;
  durationMs: number;
  wireBytes: number;
  decodedBytes: number;
  redirects: number;
  headers: Pair[];
  truncated: boolean;
  preview: { kind: 'text'; text: string; json: boolean } | { kind: 'binary' | 'disabled' | 'events' };
  saved: boolean;
}

export type ErrorCode = 'proxyMode' | 'localOnly' | 'invalid' | 'trust' | 'cancelled' | 'timeout' | 'redirect' | 'downgrade' |
  'upload' | 'uploadType' | 'uploadReplay' | 'authRedirect' | 'crossOriginBody' | 'responseLimit' | 'encoding' | 'tls' | 'dns' | 'connection' | 'save' | 'network';

export type ClientMessage = SelectionCaptureMessage | {type: 'pickUpload'; slot: string} |  { type: 'ready' | 'cancel' | 'configureEnvironments' } | {type: 'copyAuth'; auth: AuthSpec} | {type: 'credential'; draft: RequestDraft; remove: boolean} |
  { type: 'saveDraft'; name: string; draft: RequestDraft } |
  { type: 'send'; draft: RequestDraft; save: boolean };
export type HostMessage = {type: 'saveRequest'} | {type: 'libraryRemoved'} | {type: 'events'; snapshot: EventSnapshot; previewEnabled: boolean} | {type: 'pickedUpload'; file: FileSlot} |  {type: 'environments'; names: string[]} | {type: 'preflight' | 'credentialStatus'; text: string} |  {type: 'libraryRename'; previous: string; name: string} |  {type: 'restoreDraft'; name?: string; draft: RequestDraft} |
  {type: 'saveStatus'; ok: boolean; text: string} | {type: 'tools'; preferences: ToolPreferences} | {type: 'highlights'; preferences: HighlightPreferences} | {type: 'lineEndings'; enabled: boolean} | { type: 'trust'; trusted: boolean } | { type: 'started' } |
  { type: 'response'; id: string; mode: ProxyMode; result: ResponseView } |
  { type: 'failed'; id?: string; mode?: ProxyMode; receivedStatus?: number; code: ErrorCode } | { type: 'idle' };

const token = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const managed = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'upgrade', 'expect', 'te', 'trailer',
  'keep-alive', 'proxy-connection', 'proxy-authorization', 'http2-settings'
]);
const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined;

/** Applies the same managed-header policy in the message editor and the host. */
export function validHeader(name: string, value: string): boolean {
  return token.test(name) && !managed.has(name.toLowerCase()) && !/[^\t\x20-\x7e\x80-\xff]/.test(value);
}

function pairs(value: unknown, headers: boolean): Pair[] | undefined {
  if (!Array.isArray(value) || value.length > 100) return;
  const output: Pair[] = [];
  let size = 0;
  for (const pair of value) {
    if (!Array.isArray(pair) || pair.length !== 2) return;
    const [k, v] = pair;
    if (typeof k !== 'string' || typeof v !== 'string' || !k.length) return;
    size += k.length + v.length;
    if (size > 16_384) return;
    if (headers && !validHeader(k, v)) return;
    output.push([k, v]);
  }
  return output;
}

/** Validates drafts from Webviews and persisted records using the same limits. */
export function parseDraft(value: unknown): RequestDraft | undefined {
  const d = asRecord(value);
  if (!d || typeof d.method !== 'string' || d.method.length > 64 || !token.test(d.method) ||
    d.method.toUpperCase() === 'CONNECT' || typeof d.url !== 'string' || !d.url.length || d.url.length > 16_384 ||
    (d.body !== undefined && (typeof d.body !== 'string' || d.body.length > 4 * 1024 * 1024))) return;
  const query = pairs(d.query, false);
  const headers = pairs(d.headers, true);
  if (!query || !headers || (d.version !== undefined && d.version !== 2)) return;
  if (d.version === 2 && (query.length || splitAddress(d.url).search.split('&', 101).length > 100)) return;
  if (d.environment !== undefined && !isRequestName(d.environment)) return;
  const payload = parseStructuredBody(d.payload);
  if (d.payload !== undefined && (!payload || d.body !== undefined)) return;
  const auth = parseAuth(d.auth);
  if (d.auth !== undefined && !auth) return;
  return {...(d.version !== undefined ? {version: d.version} : {}), method: d.method, url: d.url, query, headers, body: d.body,
    ...(payload ? {payload} : {}), ...(d.environment ? {environment: d.environment} : {}), ...(auth ? {auth} : {})};
}

/** Display names are metadata and must fit on a single sidebar row. */
export function isRequestName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 80 &&
    value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);
}

/** Narrows untrusted request-tab messages before dispatch. */
export function parseClientMessage(message: unknown): ClientMessage | undefined {
  const obj = asRecord(message);
  if (obj?.type === 'captureSelection') {
    const shelf = obj.shelf;
    if ((shelf === 'session' || shelf === 'workspace') && typeof obj.text === 'string') {
      return {type: 'captureSelection', shelf, text: obj.text};
    }
    return;
  }
  if (obj?.type === 'ready' || obj?.type === 'cancel' || obj?.type === 'configureEnvironments') return {type: obj.type};
  if (obj?.type === 'pickUpload' && isSlot(obj.slot)) return {type: 'pickUpload', slot: obj.slot};
  if (obj?.type === 'copyAuth') {
    const auth = parseAuth(obj.auth);
    return auth ? {type: 'copyAuth', auth} : undefined;
  }
  if (obj?.type !== 'send' && obj?.type !== 'saveDraft' && obj?.type !== 'credential') return;
  const draft = parseDraft(obj.draft);
  if (!draft) return;
  if (obj.type === 'credential' && draft.auth && typeof obj.remove === 'boolean') return {type: 'credential', draft, remove: obj.remove};
  if (obj.type === 'saveDraft' && isRequestName(obj.name)) return {type: 'saveDraft', name: obj.name, draft};
  if (obj.type === 'send' && typeof obj.save === 'boolean') return {type: 'send', save: obj.save, draft};
}
