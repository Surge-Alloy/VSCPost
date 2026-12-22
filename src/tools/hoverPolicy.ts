/** User-scoped tool preferences shared with both Webviews. */
export interface ToolPreferences {
  readonly enabled: boolean;
  readonly delayMs: number;
  readonly disabledTools: readonly string[];
}

/** Validates the settings envelope at the Webview boundary. */
export function isToolPreferences(value: unknown): value is ToolPreferences {
  return typeof value === 'object' && value !== null && 'enabled' in value && typeof value.enabled === 'boolean' &&
    'delayMs' in value && typeof value.delayMs === 'number' && Number.isInteger(value.delayMs) && value.delayMs >= 0 && value.delayMs <= 2000 &&
    'disabledTools' in value && Array.isArray(value.disabledTools) && value.disabledTools.every((id: unknown) => typeof id === 'string');
}

/** Fail closed for missing names, credential fields and template references before detection. */
export function canInspect(key: string, value: string): boolean {
  const name = key.normalize('NFKC').replace(/[\s_.\-\[\]]/g, '').toLowerCase();
  return !!name && !/auth|cookie|token|secret|passw|passwd|credential|apikey|session|signature|privatekey|accesskey|csrf|xsrf|bearer|密钥|密码|口令|令牌/.test(name) &&
    !/^(?:key|pwd|pin)$/.test(name) && value.length <= 4096 && !/\$\{|\{\{|secretstorage:|^\s*(?:bearer|basic)\s/i.test(value);
}

/** Editable rows can be incomplete; a missing structured response name is still rejected. */
export type TextContext = {readonly kind: 'plain'} | {readonly kind: 'pair'; readonly key: string};

const ENCODER = new TextEncoder();
const TOKEN = /[A-Za-z0-9%_+/=\-]/;
const HEX_BYTES = /^(?:[a-f\d]{2}\s+)+[a-f\d]{2}$/i;

function bounded(value: string): string | undefined {
  if (value.length > 4096 || ENCODER.encode(value).length > 4096) return;
  return value.trim() || undefined;
}

// Inspect context before slicing a selection: a fragment alone may look harmless.
function protectedText(text: string): boolean {
  if (/\$\{|\{\{|secretstorage:|\b(?:bearer|basic)\s|-----BEGIN [^\n]*PRIVATE KEY|\beyJ[\w-]+\.[\w-]+\./i.test(text) ||
      /:\/\/[^\s/?#]*@|(?:^|\s)(?:-u|--user|--oauth2-bearer|--cookie|-b)(?:\s|=)/i.test(text)) return true;
  // Inspect each label, including headers embedded in a snippet after a URL.
  for (const part of text.split(/[?&;\r\n,{}]/)) {
    const labels = part.split(/[:=]/);
    labels.pop();
    for (const label of labels) {
      if (!label) continue;
      let name: string;
      try {name = decodeURIComponent(label).replace(/["']/g, '').trim();} catch {return true;}
      if (name && !canInspect(name, '')) return true;
    }
  }
  return false;
}

/** Conservatively rejects snippets that resemble credentials or credential-bearing fields. */
export function isSensitiveText(text: string): boolean {return protectedText(text);}

/** Returns one local candidate. Range offsets are UTF-16, absent for unpositioned pointer hover. */
export function textCandidate(context: TextContext, text: string, range?: readonly [number, number]): string | undefined {
  // Do not scan arbitrarily large bodies or guess whether a clipped prefix contains a secret.
  if (!text || text.length > 65536) return;
  if (context.kind === 'pair' && context.key.trim()) {
    if (context.key.length > 4096 || !canInspect(context.key, '')) return;
    try {if (!canInspect(decodeURIComponent(context.key), '')) return;} catch {return;}
  }
  const [start, end] = range ?? [0, 0];
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > text.length) return;
  if (/^\s*[{\[]/.test(text)) {
    if (!range) return;
    const field = jsonFields(text).find(item => start > item.start && end < item.end);
    if (!field || protectedText(field.value)) return;
    return bounded(start === end ? field.value : text.slice(start, end));
  }
  if (protectedText(text)) return;
  if (start !== end) return bounded(text.slice(start, end));
  const whole = text.trim();
  if (/^[A-Za-z0-9%_+/\-]+={0,2}$/.test(whole) || HEX_BYTES.test(whole)) return bounded(whole);
  if (!range) return;
  let left = start;
  let right = start;
  while (left > 0 && TOKEN.test(text[left - 1])) left--;
  while (right < text.length && TOKEN.test(text[right])) right++;
  // A query separator is not Base64 padding. Keep trailing padding in the value.
  const token = text.slice(left, right);
  const separator = token.indexOf('=');
  if (separator >= 0 && /[^=]/.test(token.slice(separator + 1))) {
    return bounded(start > left + separator ? token.slice(separator + 1) : token.slice(0, separator));
  }
  return bounded(token);
}

/** An eligible string token; offsets preserve exact JSON formatting and duplicate keys. */
export interface JsonField {readonly start: number; readonly end: number; readonly key: string; readonly value: string;}

/** Indexes bounded complete JSON without running codecs or reserializing numbers and duplicate keys. */
export function jsonFields(text: string): JsonField[] {
  if (text.length > 65536) return [];
  try { JSON.parse(text); } catch { return []; }
  const stack: {blocked: boolean; key: string}[] = [];
  const fields: JsonField[] = [];
  for (const match of text.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\],]/g)) {
    const token = match[0];
    const frame = stack.at(-1);
    if (token === '{' || token === '[') {
      if (stack.length >= 64) return [];
      stack.push({blocked: !!frame && (frame.blocked || !canInspect(frame.key, '')), key: '$'});
    } else if (token === '}' || token === ']') stack.pop();
    else if (token === ',') {if (frame) frame.key = '$';}
    else if (frame && token.startsWith('"')) {
      const start = match.index;
      const end = start + token.length;
      let next = end;
      while (/\s/.test(text.charAt(next)) && next < text.length) next++;
      const value: unknown = JSON.parse(token);
      if (typeof value !== 'string') continue;
      if (text[next] === ':') frame.key = value;
      else if (!frame.blocked && canInspect(frame.key, value)) {
        if (fields.length >= 512) return [];
        fields.push({start, end, key: frame.key, value});
      }
    }
  }
  return fields;
}
