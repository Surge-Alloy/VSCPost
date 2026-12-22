import type {DecodeIssue, ManualResult, Repair} from './contract';

const ENCODER = new TextEncoder();
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const HEX_PAIR = /^[0-9a-f]{2}$/i;

function partial(bytes: Uint8Array, code: DecodeIssue['code'], offset: number,
  remainderStart = offset, warnings: Repair[] = []): ManualResult {
  return {kind: 'partial', bytes, issue: {code, unit: 'utf16', offset, remainderStart}, warnings};
}

/** Keeps complete pairs. An invalid second digit leaves both digits for inspection. */
export function decodeHex(input: string, compatible: boolean): ManualResult {
  const bytes = new Uint8Array(Math.floor(input.length / 2));
  const warnings: Repair[] = [];
  let count = 0;
  let high = -1;
  let start = 0;
  let index = input.length - input.trimStart().length;
  if (/^0x/i.test(input.slice(index, index + 2))) index += 2;
  const end = input.trimEnd().length;
  for (; index < end; index++) {
    const char = input[index];
    if (/\s/.test(char)) {
      if (high < 0 && count > 0) continue;
      if (!compatible) return partial(bytes.slice(0, count), 'hex', index, high < 0 ? index : start, warnings);
      if (!warnings.length) warnings.push('whitespace');
      continue;
    }
    const digit = Number.parseInt(char, 16);
    if (Number.isNaN(digit)) return partial(bytes.slice(0, count), 'hex', index, high < 0 ? index : start, warnings);
    if (high < 0) {high = digit; start = index;}
    else {bytes[count++] = high * 16 + digit; high = -1;}
  }
  if (high >= 0) return partial(bytes.slice(0, count), 'odd', start, start, warnings);
  return {kind: 'bytes', bytes: bytes.slice(0, count), warnings};
}

/** Percent escapes produce individual bytes. Literal Unicode uses UTF-8 and plus stays literal. */
export function decodeUrl(input: string): ManualResult {
  const bytes = ENCODER.encode(input);
  let write = 0;
  for (let read = 0; read < bytes.length; read++) {
    if (bytes[read] !== 37) {bytes[write++] = bytes[read]; continue;}
    const pair = String.fromCharCode(bytes[read + 1], bytes[read + 2]);
    if (!HEX_PAIR.test(pair)) {
      // Only ASCII escapes were shortened, so the original byte position is still known.
      const offset = new TextDecoder('utf-8', {ignoreBOM: true}).decode(ENCODER.encode(input).subarray(0, read)).length;
      return partial(bytes.slice(0, write), 'percent', offset);
    }
    bytes[write++] = Number.parseInt(pair, 16);
    read += 2;
  }
  return {kind: 'bytes', bytes: bytes.slice(0, write), warnings: []};
}

/** Commit full quartets only. An ambiguous tail is never fed to a permissive decoder. */
export function decodeBase64(input: string, compatible: boolean): ManualResult {
  const bytes = new Uint8Array(Math.floor(input.length * 3 / 4));
  const warnings: Repair[] = [];
  let count = 0;
  let variant = '';
  let bits = 0;
  let digits = 0;
  let start = 0;
  let last = 0;
  let pads = 0;
  const fail = (code: DecodeIssue['code'], offset: number) =>
    partial(bytes.slice(0, count), code, offset, digits ? start : offset, warnings);
  const end = input.trimEnd().length;
  for (let i = input.length - input.trimStart().length; i < end; i++) {
    const char = input[i];
    if (compatible && /\s/.test(char)) {
      if (!warnings.length) warnings.push('whitespace');
      continue;
    }
    if (char === '=') {
      if (digits < 2 || ++pads > 4 - digits) return fail('padding', i);
      continue;
    }
    if (pads) return fail('padding', i);
    const alphabet = /[+/]/.test(char) ? 'standard' : /[-_]/.test(char) ? 'url' : '';
    if (alphabet && variant && variant !== alphabet) return fail('alphabet', i);
    variant ||= alphabet;
    const value = ALPHABET.indexOf(char === '-' ? '+' : char === '_' ? '/' : char);
    if (value < 0) return fail('alphabet', i);
    if (!digits) start = i;
    last = i;
    bits = (bits << 6) | value;
    if (++digits === 4) {
      bytes[count++] = bits >>> 16;
      bytes[count++] = bits >>> 8;
      bytes[count++] = bits;
      digits = bits = 0;
    }
  }
  if (digits === 1 || (digits === 2 && (bits & 15)) || (digits === 3 && (bits & 3))) return fail('tail', last);
  if (digits && pads !== 4 - digits) {
    // Unpadded standard and URL-safe input was already accepted by v1.
    if (pads && !compatible) return fail('padding', end);
    if (compatible) warnings.push('padding');
  }
  if (digits === 2) bytes[count++] = bits >>> 4;
  if (digits === 3) {bytes[count++] = bits >>> 10; bytes[count++] = bits >>> 2;}
  return {kind: 'bytes', bytes: bytes.slice(0, count), warnings};
}
