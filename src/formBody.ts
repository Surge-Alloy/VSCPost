import type {Pair} from './protocol';

/** Serializes a form using either browser-standard encoding or literal UTF-8 text. */
export function serializeFormBody(fields: readonly Pair[], autoEncode = true): string {
  if (!autoEncode) return fields.map(([name, value]) => `${name}=${value}`).join('&');
  const entries: [string, string][] = [];
  for (const [name, value] of fields) entries.push([name, value]);
  return new URLSearchParams(entries).toString();
}

/** Parses only when the original body can be reconstructed byte-for-byte as UTF-8. */
export function parseFormBody(text: string, autoEncode: boolean): Pair[] | undefined {
  if (text.length > 4 * 1024 * 1024) return;
  if (!text) return [];
  const fields: Pair[] = [];
  for (let start = 0; start <= text.length;) {
    const end = text.indexOf('&', start);
    const stop = end < 0 ? text.length : end;
    const entry = text.slice(start, stop);
    const separator = entry.indexOf('=');
    if (separator <= 0) return;
    if (autoEncode) {
      const parsed = new URLSearchParams(entry);
      let pair: Pair | undefined;
      parsed.forEach((value, name) => {pair = [name, value];});
      if (!pair || parsed.size !== 1) return;
      fields.push(pair);
    } else fields.push([entry.slice(0, separator), entry.slice(separator + 1)]);
    if (fields.length > 100) return;
    if (end < 0) break;
    start = end + 1;
  }
  return serializeFormBody(fields, autoEncode) === text ? fields : undefined;
}
