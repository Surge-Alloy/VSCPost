import type {CodecPluginV2, ManualResult} from './contract';

const MAX_DIGITS = 4096;
const BASES = new Set([2, 8, 10, 16]);

function digitPattern(base: number): RegExp {
  if (base === 2) return /^[01]+$/;
  if (base === 8) return /^[0-7]+$/;
  if (base === 10) return /^[0-9]+$/;
  return /^[0-9a-f]+$/i;
}

function parseInput(input: string): bigint | ManualResult {
  const match = /^\s*(2|8|10|16)\s*:\s*([+-]?)(0[bBoOxX])?([0-9a-f]+)\s*$/i.exec(input);
  if (!match) return {kind: 'error', error: 'invalid-input'};
  const base = Number(match[1]);
  const sign = match[2];
  const prefix = match[3]?.toLowerCase();
  const digits = match[4];
  const expectedPrefix = base === 2 ? '0b' : base === 8 ? '0o' : base === 16 ? '0x' : undefined;
  if (prefix && prefix !== expectedPrefix) return {kind: 'error', error: 'invalid-input'};
  if (!BASES.has(base) || digits.length > MAX_DIGITS || !digitPattern(base).test(digits)) {
    return {kind: 'error', error: digits.length > MAX_DIGITS ? 'too-large' : 'invalid-input'};
  }
  try {
    const bigintPrefix = base === 16 ? '0x' : base === 8 ? '0o' : base === 2 ? '0b' : '';
    const magnitude = BigInt(bigintPrefix + digits);
    return sign === '-' ? -magnitude : magnitude;
  } catch {
    return {kind: 'error', error: 'invalid-input'};
  }
}

function signed(value: bigint, base: number): string {
  const prefix = base === 16 ? '0x' : base === 8 ? '0o' : base === 2 ? '0b' : '';
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString(base);
  return (negative ? '-' : '') + prefix + digits;
}

/** Converts a bounded integer declared as base:value into four normalized bases. */
export const RADIX: CodecPluginV2 = {
  id: 'radix', label: '进制整数', apiVersion: 2, operations: ['encode'],
  binaryOperations: [], repairs: [], streaming: false,
  convert(operation, input) {
    if (operation !== 'encode' || typeof input !== 'string') return {kind: 'error', error: 'unsupported'};
    if (input.length > MAX_DIGITS + 32) return {kind: 'error', error: 'too-large'};
    const parsed = parseInput(input);
    if (typeof parsed !== 'bigint') return parsed;
    return {kind: 'text', text: [2, 8, 10, 16].map(base => String(base) + ': ' + signed(parsed, base)).join(String.fromCharCode(10))};
  },
};
