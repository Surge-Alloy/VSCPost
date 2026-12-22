import type {CodecPluginV2, ManualResult, Repair} from './contract';
import {decodeBase64, decodeHex, decodeUrl} from './decoders';
import {readable, strictText, toHex} from './byteView';
import {RADIX} from './radix';
import {MORSE_CODEC} from './morse';
import {RC4_CODEC} from './rc4';

const ENCODER = new TextEncoder();

function reversible(id: string, label: string, repairs: readonly Repair[],
  encode: (bytes: Uint8Array) => string, decode: (input: string, compatible: boolean) => ManualResult,
  identify: (input: string) => number): CodecPluginV2 {
  return {
    id, label, apiVersion: 2, operations: ['encode', 'decode'], binaryOperations: ['encode'], repairs, streaming: false,
    convert(operation, input, compatible) {
      if (operation === 'encode') return {kind: 'text', text: encode(typeof input === 'string' ? ENCODER.encode(input) : input)};
      if (operation === 'decode' && typeof input === 'string') return decode(input, compatible);
      return {kind: 'error', error: 'unsupported'};
    },
    detect(input) {
      const confidence = identify(input);
      if (!confidence) return;
      const result = decode(input, false);
      if (result.kind !== 'bytes') return;
      const preview = strictText(result.bytes);
      if (!preview || preview === input || !/[\p{L}\p{N}\p{S}]/u.test(preview) ||
          /[^\P{Cc}\t\n\r]|[\p{Cf}\p{Cn}\uFFFD]/u.test(preview)) return;
      return {preview, confidence};
    },
  };
}

function base64FromBytes(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let index = 0; index < bytes.length; index += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(index, index + 8192)));
  }
  return btoa(chunks.join(''));
}

const MD5_SHIFTS = [[7, 12, 17, 22], [5, 9, 14, 20], [4, 11, 16, 23], [6, 10, 15, 21]];
const MD5_CONSTANTS = Array.from({length: 64}, (_, index) => Math.floor(Math.abs(Math.sin(index + 1)) * 0x100000000));

function digestMd5(source: Uint8Array): Uint8Array {
  const blockBytes = new Uint8Array(Math.ceil((source.length + 9) / 64) * 64);
  blockBytes.set(source);
  blockBytes[source.length] = 0x80;
  const data = new DataView(blockBytes.buffer);
  // The tool input cap keeps the length within the low 32 bits; the high word stays zero.
  data.setUint32(blockBytes.length - 8, source.length * 8, true);
  let state = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
  for (let offset = 0; offset < blockBytes.length; offset += 64) {
    let [a, b, c, d] = state;
    for (let index = 0; index < 64; index++) {
      const round = index >>> 4;
      let f: number;
      let word: number;
      if (round === 0) { f = (b & c) | (~b & d); word = index; }
      else if (round === 1) { f = (d & b) | (~d & c); word = (5 * index + 1) % 16; }
      else if (round === 2) { f = b ^ c ^ d; word = (3 * index + 5) % 16; }
      else { f = c ^ (b | ~d); word = (7 * index) % 16; }
      const shift = MD5_SHIFTS[round][index % 4];
      const mixed = (a + f + MD5_CONSTANTS[index] + data.getUint32(offset + word * 4, true)) | 0;
      [a, b, c, d] = [d, (b + ((mixed << shift) | (mixed >>> (32 - shift)))) | 0, b, c];
    }
    state = state.map((value, index) => (value + [a, b, c, d][index]) | 0);
  }
  const result = new DataView(new ArrayBuffer(16));
  state.forEach((value, index) => result.setUint32(index * 4, value, true));
  return new Uint8Array(result.buffer);
}

function encodeUrl(bytes: Uint8Array): string {
  return Array.from(bytes, byte => {
    const char = String.fromCharCode(byte);
    return /[A-Za-z0-9_.!~*'()-]/.test(char) ? char : `%${byte.toString(16).padStart(2, '0').toUpperCase()}`;
  }).join('');
}

const BASE64 = reversible('base64', 'Base64', ['whitespace', 'padding'], base64FromBytes, decodeBase64, (input) => {
  if (input.length < 8 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(input)) return 0;
  if (/[=+/_-]/.test(input)) return 0.97;
  return input.length >= 12 && /[A-Z]/.test(input) && /[a-z]/.test(input) && /\d/.test(input) ? 0.89 : 0;
});
const URL_CODEC = reversible('url', 'URL 编码', [], encodeUrl, decodeUrl, (input) => (input.match(/%[0-9a-f]{2}/gi) ?? []).length >= 2 ? 0.98 : 0);
const HEX = reversible('hex', '十六进制', ['whitespace'], toHex, decodeHex, (input) => {
  if (/^0x[0-9a-f]{4,}$/i.test(input) || /^(?:[0-9a-f]{2}\s+){2,}[0-9a-f]{2}$/i.test(input)) return 0.97;
  return /^[0-9a-f]{8,}$/i.test(input) && /[a-f]/i.test(input) && ![32, 40, 64].includes(input.length) ? 0.86 : 0;
});
const MD5: CodecPluginV2 = {
  id: 'md5', label: 'MD5 摘要', apiVersion: 2, operations: ['digest'], binaryOperations: ['digest'], repairs: [], streaming: false,
  convert(operation, input) {
    if (operation !== 'digest') return {kind: 'error', error: 'unsupported'};
    return {kind: 'bytes', bytes: digestMd5(typeof input === 'string' ? ENCODER.encode(input) : input), warnings: []};
  },
};

/** Audited, side-effect-free built-ins in display order. */
export const BUILTIN_CODECS: readonly CodecPluginV2[] = [BASE64, URL_CODEC, HEX, RADIX, MORSE_CODEC, RC4_CODEC, MD5];
