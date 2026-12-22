import {randomUUID} from 'node:crypto';
import {parseDraft, type Pair, type RequestDraft} from './protocol';
import {canInspect} from './tools/hoverPolicy';
import {REQUIRED_VALUE} from './requiredFields';

const REFERENCE = /^\{\{\s*[A-Za-z_][A-Za-z0-9_.-]{0,63}\s*\}\}$/;
const PRIVATE_VALUE = /^\s*(?:bearer\s|basic\s|eyJ[\w-]+\.[\w-]+\.|-----BEGIN [^\n]*PRIVATE KEY)/i;

function sensitive(key: string): boolean {
  try {return !canInspect(decodeURIComponent(key.replaceAll('+', ' ')), '');} catch {return true;}
}

function mask(key: string, value: string): string {
  if (!value || REFERENCE.test(value)) return value;
  return sensitive(key) || PRIVATE_VALUE.test(value) ? REQUIRED_VALUE : value;
}

function pair([key, value]: Pair): Pair {return [key, mask(key, value)];}

function maskUrl(url: string): string {
  // Preserve duplicate query keys, original escaping and unexpanded host templates.
  if (/^[^/?#]+:\/\/[^/?#]*@/.test(url)) throw new Error('userinfo');
  const target = url.split('#', 1)[0];
  const start = target.indexOf('?');
  if (start < 0) return target;
  return target.slice(0, start + 1) + target.slice(start + 1).split('&').map(field => {
    const at = field.indexOf('=');
    if (at < 0) return field;
    const value = field.slice(at + 1);
    const decoded = new URLSearchParams(`v=${value}`).get('v') ?? '';
    const masked = PRIVATE_VALUE.test(decoded) ? REQUIRED_VALUE : mask(field.slice(0, at), value);
    return field.slice(0, at + 1) + masked;
  }).join('&');
}

function maskBody(body: string): string {
  // Do not round-trip arbitrary JSON: that could change duplicate keys and large integers.
  // If a recognizable sensitive label occurs, omit the entire raw body instead.
  if (PRIVATE_VALUE.test(body)) return REQUIRED_VALUE;
  // Decode escaped JSON property names for inspection only, never rewrite the object.
  if (/^\s*[\[{]/.test(body)) {
    // Consume quoted values too so an escaped quote cannot start a second scan.
    for (const key of body.matchAll(/("(?:[^"\\]|\\.)*")\s*(:?)/g)) {
      if (!key[2]) continue;
      try {
        const name: unknown = JSON.parse(key[1]);
        if (typeof name === 'string' && sensitive(name)) return REQUIRED_VALUE;
      } catch {return REQUIRED_VALUE;}
    }
  }
  for (const match of body.matchAll(/(?:^|[\s{,&;])["']?([\w.%\-\u4e00-\u9fff]{1,256})["']?\s*[:=]/g)) {
    if (sensitive(match[1])) return REQUIRED_VALUE;
  }
  return body;
}

/** Snapshot the validated pre-expansion draft without retaining a tab's upload capabilities. */
export function historySnapshot(input: RequestDraft): RequestDraft {
  const draft = parseDraft(input);
  if (!draft) throw new Error('invalid');
  draft.url = maskUrl(draft.url);
  draft.headers = draft.headers.map(pair);
  draft.query = draft.query.map(pair);
  if (draft.body !== undefined) draft.body = maskBody(draft.body);
  const body = draft.payload;
  const blank = () => ({slot: randomUUID(), filename: ''});
  if (body?.kind === 'file') body.file = blank();
  if (body?.kind === 'form') {
    body.fields = body.fields.map(pair);
    if (body.rawBody !== undefined) body.rawBody = maskBody(body.rawBody);
  }
  if (body?.kind === 'multipart') for (const part of body.parts) {
    if (part.kind === 'file') part.file = blank();
    else part.value = mask(part.name, part.value);
  }
  if (!parseDraft(draft)) throw new Error('invalid');
  return draft;
}
