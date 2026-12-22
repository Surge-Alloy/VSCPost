import type {Pair} from './protocol';

/** A decoded row retains its original spelling until that component is edited. */
export interface QueryRow {pair: Pair; raw: string}

/** Keep the fragment outside both the request target and appended fields. */
export function splitAddress(url: string) {
  const hash = url.indexOf('#');
  const address = hash < 0 ? url : url.slice(0, hash);
  const mark = address.indexOf('?');
  const base = mark < 0 ? address : address.slice(0, mark);
  const origin = /^(?:https?:\/\/[^/]+|\{\{[\w.-]+\}\})(?=\/|$)/i.exec(base)?.[0] ?? '';
  const search = address.slice(base.length);
  return {base, origin, search, target: (base.slice(origin.length) || '/') + search, fragment: url.slice(address.length)};
}

function decode(text: string): string {
  try {
    const value = decodeURIComponent(text.replaceAll('+', ' '));
    // Single-line controls silently drop CR/LF. Display the escaped component instead.
    return /[\r\n]/.test(value) ? text : value;
  } catch {return text;}
}

/** Read ordered fields without folding duplicate names, flags or empty separators. */
export function queryRows(search: string): QueryRow[] {
  if (search.length < 2) return [];
  return search.slice(1).split('&').map(raw => {
    const at = raw.indexOf('=');
    return {raw, pair: at < 0 ? [decode(raw), ''] : [decode(raw.slice(0, at)), decode(raw.slice(at + 1))]};
  });
}

/** Preserve literal variable references until the host resolves the template once. */
export function encodeField(value: string, template = true): string {
  const encoded = new URLSearchParams([['v', value]]).toString().slice(2);
  return template ? encoded.replace(/%7B%7B(\+*(?:[A-Za-z_][\w.-]{0,63}|%21required)\+*)%7D%7D/g,
    (_, token: string) => `{{${token.replaceAll('+', ' ').replace('%21', '!')}}}`) : encoded;
}

/** Reuse the exact key and value independently, including a bare key without '='. */
export function writeRow([name, value]: Pair, previous?: QueryRow): string {
  const at = previous?.raw.indexOf('=') ?? -1;
  const key = previous && name === previous.pair[0] ? (at < 0 ? previous.raw : previous.raw.slice(0, at)) : encodeField(name, false);
  if (previous && value === previous.pair[1]) return key + (at < 0 ? '' : previous.raw.slice(at));
  return `${key}=${encodeField(value)}`;
}

/** V1 fields follow embedded parameters; V2 carries one canonical query in url. */
export function requestUrl(draft: {url: string; query: Pair[]; version?: 2}, template = true): string {
  if (draft.version === 2 || !draft.query.length) return draft.url;
  const {base, search, fragment} = splitAddress(draft.url);
  const query = template ? draft.query.map(pair => writeRow(pair)).join('&') : new URLSearchParams(draft.query).toString();
  return base + (search.length > 1 ? search + '&' : '?') + query + fragment;
}

/** Expand path variables as text and query variables as single escaped components. */
export function prepareAddress(url: string, render: (text: string) => string): string {
  const {base, search, fragment} = splitAddress(url);
  const path = render(base);
  let budget = 16_384 - path.length - fragment.length;
  const query = search.replace(/\{\{\s*[A-Za-z_][\w.-]{0,63}\s*\}\}/g, token => {
    const value = encodeField(render(token), false);
    budget -= value.length;
    if (budget < 0) throw new RangeError('URL 展开后超过大小上限。');
    return value;
  });
  return path + query + fragment;
}
