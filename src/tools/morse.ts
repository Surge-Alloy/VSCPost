import type {CodecPluginV2, ManualResult} from './contract';

const MORSE: Readonly<Record<string, string>> = {
  A: '.-', B: '-...', C: '-.-.', D: '-..', E: '.', F: '..-.', G: '--.', H: '....', I: '..', J: '.---',
  K: '-.-', L: '.-..', M: '--', N: '-.', O: '---', P: '.--.', Q: '--.-', R: '.-.', S: '...', T: '-',
  U: '..-', V: '...-', W: '.--', X: '-..-', Y: '-.--', Z: '--..',
  '0': '-----', '1': '.----', '2': '..---', '3': '...--', '4': '....-',
  '5': '.....', '6': '-....', '7': '--...', '8': '---..', '9': '----.',
  '.': '.-.-.-', ',': '--..--', '?': '..--..', "'": '.----.', '!': '-.-.--', '/': '-..-.', '(': '-.--.',
  ')': '-.--.-', '&': '.-...', ':': '---...', ';': '-.-.-.', '=': '-...-', '+': '.-.-.', '-': '-....-',
  '_': '..--.-', '"': '.-..-.', '$': '...-..-', '@': '.--.-.',
};

const REVERSE: ReadonlyMap<string, string> = new Map(Object.entries(MORSE).map(([character, code]) => [code, character]));

function invalid(): ManualResult {
  return {kind: 'error', error: 'invalid-input'};
}

function encode(input: string): ManualResult {
  if (/[^\x00-\x7f]/u.test(input)) return invalid();
  const words = input.toUpperCase().split(/\s+/u).filter(Boolean);
  const encoded: string[] = [];
  for (const [wordIndex, word] of words.entries()) {
    if (wordIndex > 0) encoded.push('/');
    for (const character of Array.from(word)) {
      const code = MORSE[character];
      if (!code) return invalid();
      encoded.push(code);
    }
  }
  return {kind: 'text', text: encoded.join(' ')};
}

function decode(input: string): ManualResult {
  const tokens = input.trim().split(/\s+/u).filter(Boolean);
  const decoded: string[] = [];
  let word = '';
  for (const token of tokens) {
    if (token === '/') {
      if (!word) return invalid();
      decoded.push(word);
      word = '';
      continue;
    }
    const character = REVERSE.get(token);
    if (!character) return invalid();
    word += character;
  }
  if (tokens.at(-1) === '/' || (tokens.length > 0 && !word)) return invalid();
  if (word) decoded.push(word);
  return {kind: 'text', text: decoded.join(' ')};
}

/** Converts supported International Morse letters, digits, and punctuation manually. */
export const MORSE_CODEC: CodecPluginV2 = {
  id: 'morse', label: '摩斯电码', apiVersion: 2, operations: ['encode', 'decode'],
  binaryOperations: [], repairs: [], streaming: false,
  convert(operation, input) {
    if (typeof input !== 'string') return {kind: 'error', error: 'unsupported'};
    if (operation === 'encode') return encode(input);
    if (operation === 'decode') return decode(input);
    return {kind: 'error', error: 'unsupported'};
  },
};
