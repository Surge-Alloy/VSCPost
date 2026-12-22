import assert from 'node:assert/strict';
import test from 'node:test';
import {CODEC_REGISTRY} from '../src/tools/registry';
import {toHex} from '../src/tools/byteView';

function resultHex(operation: 'encode' | 'decode', input: string): string {
  const result = CODEC_REGISTRY.run('rc4', operation, input);
  assert.equal(result.kind, 'bytes');
  return toHex(result.bytes);
}

test('D1 RC4 matches the published zero-stream vector and is symmetric', () => {
  const key = '0102030405';
  const plain = '00000000000000000000000000000000';
  const cipher = 'b2396305f03dc027ccc3524a0a1118a8';
  assert.equal(resultHex('encode', key + ':' + plain), cipher);
  assert.equal(resultHex('decode', key + ':' + cipher), plain);
  assert.equal(CODEC_REGISTRY.detect(cipher, new Set()).length, 0);
});

test('D1 RC4 rejects malformed bounded hex input', () => {
  assert.deepEqual(CODEC_REGISTRY.run('rc4', 'encode', ':'), {kind: 'error', error: 'invalid-input'});
  assert.deepEqual(CODEC_REGISTRY.run('rc4', 'encode', '0:00'), {kind: 'error', error: 'invalid-input'});
  assert.deepEqual(CODEC_REGISTRY.run('rc4', 'encode', '01f:00'), {kind: 'error', error: 'invalid-input'});
  assert.deepEqual(CODEC_REGISTRY.run('rc4', 'encode', '01:0g'), {kind: 'error', error: 'invalid-input'});
  assert.deepEqual(CODEC_REGISTRY.run('rc4', 'encode', '01:00:00'), {kind: 'error', error: 'invalid-input'});
  assert.deepEqual(CODEC_REGISTRY.run('rc4', 'encode', '00'.repeat(257) + ':00'), {kind: 'error', error: 'invalid-input'});
  assert.deepEqual(CODEC_REGISTRY.run('rc4', 'digest', '01:00'), {kind: 'error', error: 'unsupported'});
});
