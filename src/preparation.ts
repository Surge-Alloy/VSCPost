import {prepareAddress, requestUrl} from './query';
import {isIdentifier} from './authSpec';
import {isRequestName, parseDraft, type Pair, type RequestDraft, type ResponseView} from './protocol';

/** A preflight failure whose message is safe to show to the user. */
export class PreparationError extends Error {}

function isDictionary(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads versioned, non-sensitive VS Code settings into prototype-free lookup maps. */
export function parseEnvironments(raw: unknown): Map<string, Map<string, string>> {
  const result = new Map<string, Map<string, string>>();
  if (!raw || typeof raw !== 'object' || !('schemaVersion' in raw) || raw.schemaVersion !== 1 || !('profiles' in raw) ||
    !isDictionary(raw.profiles)) throw new PreparationError('请检查环境设置的版本和 profiles。');
  for (const [name, vars] of Object.entries<unknown>(raw.profiles)) {
    if (!isRequestName(name) || !isDictionary(vars)) throw new PreparationError('环境名称或变量列表无效。');
    const values = new Map<string, string>();
    for (const [key, value] of Object.entries<unknown>(vars)) {
      if (!isIdentifier(key) || typeof value !== 'string' || value.length > 16_384) throw new PreparationError('环境变量需要有效名称，且值须为 16384 字以内的文本。');
      values.set(key, value);
    }
    result.set(name, values);
  }
  return result;
}

/** Resolves one snapshot without mutating the saved template or recursively evaluating inserted text. */
export function resolveVariables(draft: RequestDraft, environments: ReadonlyMap<string, ReadonlyMap<string, string>>): RequestDraft {
  const values = draft.environment ? environments.get(draft.environment) : undefined;
  if (draft.environment && !values) throw new PreparationError('所选环境已移除，请重新选择。');
  function render(text: string, field: string, limit = 16384): string {
    let length = text.length;
    return text.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_.-]{0,63})\s*\}\}/g, (token: string, key: string) => {
      const value = values?.get(key);
      if (value === undefined) throw new PreparationError(`${field} 缺少环境变量 ${key}。`);
      length += value.length - token.length;
      if (length > limit) throw new PreparationError(`${field} 展开后超过大小上限。`);
      return value;
    });
  }
  const pairs = (items: Pair[], field: string): Pair[] => items.map(([key, value], index) => [key, render(value, `${field} 第 ${index + 1} 行`)]);
  const source = draft.payload;
  let remaining = 4 * 1024 * 1024;
  function renderField(name: string, value: string, label: string): string {
    remaining -= name.length;
    const rendered = render(value, label, remaining);
    remaining -= rendered.length;
    if (remaining < 0) throw new PreparationError(`${label} 展开后超过正文总长度上限。`);
    return rendered;
  }
  let payload = source;
  if (source?.kind === 'form') payload = {kind: 'form', fields: source.fields.map(([name, value], index) =>
    [name, renderField(name, value, `表单第 ${index + 1} 行`)]), autoEncode: source.autoEncode !== false,
  ...(source.rawBody === undefined ? {} : {rawBody: render(source.rawBody, '表单原文', 4 * 1024 * 1024)})};
  if (source?.kind === 'multipart') payload = {kind: 'multipart', parts: source.parts.map((part, index) =>
    part.kind === 'file' ? part : {...part, value: renderField(part.name, part.value, `Multipart 第 ${index + 1} 行`)})};
  let url: string;
  try {url = draft.version === 2 ? prepareAddress(draft.url, text => render(text, 'URL')) : render(draft.url, 'URL');}
  catch (error) {
    if (error instanceof RangeError) throw new PreparationError('URL 展开后超过大小上限。');
    throw error;
  }
  const ready = parseDraft({...draft, payload, url, query: pairs(draft.query, 'Query'), headers: pairs(draft.headers, 'Header'),
    body: draft.body === undefined ? undefined : render(draft.body, '正文', 4 * 1024 * 1024)});
  if (!ready) throw new PreparationError('展开后的请求字段无效，请检查字段长度和请求头字符。');
  return ready;
}

/** Returns the exact destination to which a credential may be bound. */
export function credentialOrigin(url: string): string {
  let target: URL;
  try {target = new URL(url);} catch {throw new PreparationError('请填写有效的 HTTP(S) URL。');}
  if (!/^https?:\/\//i.test(url) || /[\x00-\x20\x7f]/.test(url) || target.username || target.password) throw new PreparationError('请使用没有内嵌凭据的 HTTP(S) URL。');
  return target.origin;
}

/** Injects a credential into a transient transport copy, rejecting ambiguous duplicate fields. */
export function authorize(draft: RequestDraft, secret: string | undefined): {wire: RequestDraft; masks: string[]} {
  const {auth, environment: _environment, ...wire} = draft;
  if (!auth) return {wire, masks: []};
  if (!secret) throw new PreparationError('当前环境和站点尚未设置此密钥。');
  const key = auth.kind === 'apiKey' ? auth.key : 'Authorization';
  const placement = auth.kind === 'apiKey' && auth.placement === 'query' ? 'query' : 'headers';
  const matches = (name: string) => placement === 'headers' ? key.toLowerCase() === name.toLowerCase() : key === name;
  if (wire[placement].some(([name]) => matches(name)) || (placement === 'query' && new URL(wire.url).searchParams.has(key))) {
    throw new PreparationError('鉴权字段与手填字段重复，请保留一处。');
  }
  const value = auth.kind === 'basic' ? `Basic ${Buffer.from(`${auth.user}:${secret}`).toString('base64')}` : auth.kind === 'bearer' ? `Bearer ${secret}` : secret;
  if (placement === 'query' && wire.version === 2) {
    wire.url = requestUrl({url: wire.url, query: [[key, value]]}, false);
  } else wire[placement] = [...wire[placement], [key, value]];
  if (!parseDraft(wire)) throw new PreparationError('鉴权字段无效，请检查键名、凭据字符与长度。');
  const masks = [secret, value];
  if (auth.kind === 'basic') masks.push(value.slice(6));
  if (placement === 'query') masks.push(new URLSearchParams([['k', secret]]).toString().slice(2));
  return {wire, masks: [...new Set(masks)].sort((a, b) => b.length - a.length)};
}

/** Masks literal credential echoes before a response preview crosses into the Webview. */
export function maskPreview(response: ResponseView, masks: readonly string[]): ResponseView {
  if (!masks.length) return response;
  const mask = credentialMask(masks);
  return {...response, statusText: mask(response.statusText), headers: response.headers.map(([key, value]) => [mask(key), mask(value)]),
    preview: response.preview.kind === 'text' ? {...response.preview, text: mask(response.preview.text)} : response.preview};
}

/** Compiles the literal echo mask once for a response and its live events. */
export function credentialMask(masks: readonly string[]): (text: string) => string {
  if (!masks.length) return text => text;
  const pattern = new RegExp(masks.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  return (text: string) => text.replace(pattern, '•••');
}
