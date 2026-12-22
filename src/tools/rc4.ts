import type {CodecPluginV2, ManualResult} from './contract';

const MAX_KEY_BYTES = 256;

function invalid(): ManualResult {
  return {kind: 'error', error: 'invalid-input'};
}

function parseHex(value: string): Uint8Array | undefined {
  if (value.length % 2 !== 0 || !/^(?:[0-9a-f]{2})*$/i.test(value)) return;
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function transform(key: Uint8Array, input: Uint8Array): Uint8Array {
  const state = Uint8Array.from({length: 256}, (_value, index) => index);
  let swapIndex = 0;
  for (let index = 0; index < state.length; index++) {
    swapIndex = (swapIndex + state[index] + key[index % key.length]) & 0xff;
    [state[index], state[swapIndex]] = [state[swapIndex], state[index]];
  }

  const output = new Uint8Array(input.length);
  let firstIndex = 0;
  let secondIndex = 0;
  for (let index = 0; index < input.length; index++) {
    firstIndex = (firstIndex + 1) & 0xff;
    secondIndex = (secondIndex + state[firstIndex]) & 0xff;
    [state[firstIndex], state[secondIndex]] = [state[secondIndex], state[firstIndex]];
    const streamByte = state[(state[firstIndex] + state[secondIndex]) & 0xff];
    output[index] = input[index] ^ streamByte;
  }
  return output;
}

/** Applies RC4 to a hex key and payload using the bounded format keyHex:dataHex. */
export const RC4_CODEC: CodecPluginV2 = {
  id: 'rc4', label: 'RC4（不安全）', apiVersion: 2, operations: ['encode', 'decode'],
  binaryOperations: [], repairs: [], streaming: false,
  convert(_operation, input) {
    if (typeof input !== 'string') return {kind: 'error', error: 'unsupported'};
    const separator = input.indexOf(':');
    if (separator < 0 || input.indexOf(':', separator + 1) >= 0) return invalid();
    const key = parseHex(input.slice(0, separator));
    const payload = parseHex(input.slice(separator + 1));
    if (!key || key.length === 0 || key.length > MAX_KEY_BYTES || !payload) return invalid();
    return {kind: 'bytes', bytes: transform(key, payload), warnings: []};
  },
};
