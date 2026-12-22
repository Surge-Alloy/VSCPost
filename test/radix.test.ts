import assert from "node:assert/strict";
import test from "node:test";
import {CODEC_REGISTRY} from "../src/tools/registry";

test('D1 radix integers normalize four bases and reject malformed input', () => {
  const convert = (value: string) => CODEC_REGISTRY.run("radix", "encode", value);
  assert.deepEqual(convert("2:1010"), {kind: "text", text: "2: 0b1010\n8: 0o12\n10: 10\n16: 0xa"});
  assert.deepEqual(convert("16:-FF"), {kind: "text", text: "2: -0b11111111\n8: -0o377\n10: -255\n16: -0xff"});
  assert.deepEqual(convert('2:+0B1010'), {kind: 'text', text: '2: 0b1010\n8: 0o12\n10: 10\n16: 0xa'});
  assert.deepEqual(convert('8:0o17'), {kind: 'text', text: '2: 0b1111\n8: 0o17\n10: 15\n16: 0xf'});
  assert.deepEqual(convert('10:+00015'), {kind: 'text', text: '2: 0b1111\n8: 0o17\n10: 15\n16: 0xf'});
  assert.deepEqual(convert('16:0xFF'), {kind: 'text', text: '2: 0b11111111\n8: 0o377\n10: 255\n16: 0xff'});
  assert.deepEqual(convert("10:000"), {kind: "text", text: "2: 0b0\n8: 0o0\n10: 0\n16: 0x0"});
  assert.deepEqual(convert("8:19"), {kind: "error", error: "invalid-input"});
  assert.deepEqual(convert("9:10"), {kind: "error", error: "invalid-input"});
  assert.deepEqual(convert('2:0x10'), {kind: 'error', error: 'invalid-input'});
  assert.deepEqual(convert("16:" + "f".repeat(4097)), {kind: "error", error: "too-large"});
  assert.equal(CODEC_REGISTRY.detect("2:1010", new Set()).length, 0);
});
