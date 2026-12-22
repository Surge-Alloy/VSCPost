/** Hex output always uses all supplied bytes, including leading zeros. */
export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
}

const STRICT = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const UTF8 = new TextDecoder('utf-8', {ignoreBOM: true});
const ENCODER = new TextEncoder();

/** Returns undefined for binary input. A literal U+FFFD is valid UTF-8. */
export function strictText(bytes: Uint8Array): string | undefined {
  try {return STRICT.decode(bytes);} catch {return undefined;}
}

/** Keep valid multibyte characters intact. Advance one byte on invalid sequences. */
export function readable(bytes: Uint8Array): string {
  let offset = 0;
  let output = '';
  while (offset < bytes.length) {
    const first = bytes[offset];
    const size = first < 128 ? 1 : first < 194 ? 0 : first < 224 ? 2 : first < 240 ? 3 : first < 245 ? 4 : 0;
    const span = bytes.subarray(offset, offset + size);
    const text = size === 1 ? String.fromCharCode(first) : size ? UTF8.decode(span) : '';
    if (!text || (text.includes('\uFFFD') && !(first === 239 && span[1] === 191 && span[2] === 189))) {
      output += `\\x${first.toString(16).padStart(2, '0')}`;
      offset++;
      continue;
    }
    output += /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text) ? Array.from(span, byte => `\\x${byte.toString(16).padStart(2, '0')}`).join('') :
      text === '\\' ? '\\\\' : text;
    offset += size;
  }
  return output;
}

/** Controls and invalid bytes use escapes in the default binary view. */
export type PreviewMode = 'readable' | 'hex' | 'utf8';

/** The full source stays outside the DOM, even after a mode change. */
export function preview(value: string | Uint8Array, mode: PreviewMode) {
  const bytes = typeof value === 'string' ? ENCODER.encode(value) : value;
  const limit = 4096;
  let end = Math.min(limit, bytes.length);
  // Do not manufacture an invalid character when a valid scalar crosses the preview boundary.
  if (mode !== 'hex' && end < bytes.length) {
    let start = end;
    while (start > end - 3 && (bytes[start] & 192) === 128) start--;
    if (start !== end && bytes[start] >= 194) {
      const size = bytes[start] < 224 ? 2 : bytes[start] < 240 ? 3 : 4;
      if (start + size > end && strictText(bytes.subarray(start, start + size)) !== undefined) end = start;
    }
  }
  const head = bytes.subarray(0, end);
  const text = mode === 'hex' ? toHex(head) : mode === 'readable' ? readable(head) : UTF8.decode(head);
  return {text, size: bytes.length, truncated: end < bytes.length, lossy: mode === 'utf8' && strictText(bytes) === undefined};
}
