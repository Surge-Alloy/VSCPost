import assert from 'node:assert/strict';
import test from 'node:test';
import {CODEC_REGISTRY} from '../src/tools/registry';

test('D1 Morse conversion normalizes case and preserves word boundaries', () => {
  const convert = (operation: 'encode' | 'decode', value: string) => CODEC_REGISTRY.run('morse', operation, value);
  assert.deepEqual(convert('encode', 'SOS 2026'), {kind: 'text', text: '... --- ... / ..--- ----- ..--- -....'});
  assert.deepEqual(convert('decode', '... --- ... / ..--- ----- ..--- -....'), {kind: 'text', text: 'SOS 2026'});
  assert.deepEqual(convert('encode', 'Hello, world!'), {kind: 'text', text: '.... . .-.. .-.. --- --..-- / .-- --- .-. .-.. -.. -.-.--'});
  assert.deepEqual(convert('decode', '.... . .-.. .-.. --- --..-- / .-- --- .-. .-.. -.. -.-.--'), {kind: 'text', text: 'HELLO, WORLD!'});
  assert.deepEqual(convert('encode', ''), {kind: 'text', text: ''});
  assert.deepEqual(convert('decode', ''), {kind: 'text', text: ''});
});

test('D1 Morse conversion rejects unsupported characters and malformed word separators', () => {
  const convert = (operation: 'encode' | 'decode', value: string) => CODEC_REGISTRY.run('morse', operation, value);
  assert.deepEqual(convert('encode', '你好'), {kind: 'error', error: 'invalid-input'});
  assert.deepEqual(convert('encode', 'ß'), {kind: 'error', error: 'invalid-input'});
  assert.deepEqual(convert('decode', '... ? ...'), {kind: 'error', error: 'invalid-input'});
  assert.deepEqual(convert('decode', '/ ...'), {kind: 'error', error: 'invalid-input'});
  assert.deepEqual(convert('decode', '... / / ---'), {kind: 'error', error: 'invalid-input'});
  assert.deepEqual(convert('decode', '... /'), {kind: 'error', error: 'invalid-input'});
  assert.equal(CODEC_REGISTRY.detect('... --- ...', new Set()).length, 0);
});
