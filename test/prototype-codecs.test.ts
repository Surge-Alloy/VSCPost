import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import test from 'node:test';
import {CODEC_REGISTRY, CodecRegistry, MANUAL_LIMIT} from '../src/tools/registry';
import type {CodecPlugin, CodecPluginV2, ManualResult} from '../src/tools/contract';
import {preview, readable, strictText, toHex} from '../src/tools/byteView';

const DISABLED = new Set<string>();
const ENCODER = new TextEncoder();

function tool(id: string): CodecPluginV2 {
  const plugin = CODEC_REGISTRY.get(id);
  assert.ok(plugin);
  return plugin;
}

function bytes(result: ManualResult): Uint8Array {
  assert.equal(result.kind, 'bytes');
  return result.bytes;
}

function decode(id: string, value: string, compatible = false): ManualResult {
  return CODEC_REGISTRY.run(id, 'decode', value, compatible);
}

test('registry validates ids, operations, capabilities and registration order', () => {
  assert.deepEqual(CODEC_REGISTRY.list().map(plugin => plugin.id), ['base64', 'url', 'hex', 'radix', 'morse', 'rc4', 'md5']);
  const plugin = tool('url');
  assert.throws(() => new CodecRegistry([plugin, plugin]));
  for (const invalid of [{id: 'Bad'}, {operations: []}, {operations: ['digest'] as const},
    {binaryOperations: ['decode'] as const}, {operations: ['encode', 'encode'] as const},
    {privateReport: true}, {repairs: ['padding', 'padding'] as const}]) {
    assert.throws(() => new CodecRegistry([{...plugin, ...invalid}]));
  }
  for (const invalid of [{apiVersion: 3}, {streaming: true}, {operations: ['unknown']}]) {
    const source = {...plugin};
    Object.assign(source, invalid);
    assert.throws(() => new CodecRegistry([source]));
  }
});

test('v1 text adapter and v2 enforce output budgets and reject undeclared operations', () => {
  const legacy: CodecPlugin = {apiVersion: 1, id: 'legacy', label: 'Legacy', operations: ['encode'],
    transform: (_, value) => ({ok: true, value: value.repeat(4)})};
  const plugin: CodecPluginV2 = {...tool('hex'), convert: () => ({kind: 'bytes', bytes: new Uint8Array(3 * MANUAL_LIMIT + 1), warnings: []})};
  const registry = new CodecRegistry([legacy, plugin]);
  assert.deepEqual(registry.run('legacy', 'encode', 'a'), {kind: 'text', text: 'aaaa'});
  const unsupported = {kind: 'error', error: 'unsupported'};
  assert.deepEqual(registry.run('legacy', 'encode', new Uint8Array()), unsupported);
  assert.deepEqual(registry.run('legacy', 'decode', ''), unsupported);
  assert.deepEqual(registry.run('hex', 'decode', new Uint8Array()), unsupported);
  for (const id of ['hex', 'legacy']) {
    assert.deepEqual(registry.run(id, 'encode', 'x'.repeat(MANUAL_LIMIT)), {kind: 'error', error: 'output-limit'});
  }
});

test('text round trips preserve empty input, BOM, Unicode, whitespace and literal plus', () => {
  for (const id of ['base64', 'url', 'hex']) {
    for (const original of ['', '\uFEFF 你好 👋\r\n', 'a+b%20c', '\uFFFD']) {
      const encoded = CODEC_REGISTRY.run(id, 'encode', original);
      assert.equal(encoded.kind, 'text');
      if (id === 'url') assert.equal(encoded.text, encodeURIComponent(original));
      assert.equal(strictText(bytes(decode(id, encoded.text))), original);
    }
    assert.deepEqual(CODEC_REGISTRY.run(id, 'encode', '\uD800'), {kind: 'error', error: 'invalid-input'});
    for (const input of ['你'.repeat(90000), new Uint8Array(MANUAL_LIMIT + 1)]) {
      assert.deepEqual(CODEC_REGISTRY.run(id, 'encode', input), {kind: 'error', error: 'too-large'});
    }
  }
  assert.equal(strictText(bytes(decode('base64', '8J-YgA'))), '😀');
  assert.equal(strictText(bytes(decode('url', 'a+b%20c'))), 'a+b c');
  assert.equal(strictText(bytes(decode('hex', '0x48 65 6c 6c 6F'))), 'Hello');
  assert.equal(CODEC_REGISTRY.run('url', 'encode', new Uint8Array(MANUAL_LIMIT)).kind, 'text');
});

test('manual binary views retain zero and invalid bytes with independent loss markers', () => {
  for (const [id, value] of [['hex', '41 FF 00 42'], ['base64', 'Qf8AQg=='], ['url', 'A%FF%00B']]) {
    const raw = bytes(decode(id, value));
    assert.equal(preview(raw, 'readable').text, 'A\\xff\\x00B');
    assert.deepEqual(preview(raw, 'utf8'), {size: 4, text: 'A�\x00B', truncated: false, lossy: true});
    assert.equal(preview(raw, 'hex').text, '41ff0042');
    assert.deepEqual(CODEC_REGISTRY.run('hex', 'encode', raw), {kind: 'text', text: '41ff0042'});
  }
  assert.equal(readable(Uint8Array.of(0xe4, 0x41, 0xff, 0x5c, 0xc0, 0xaf)), '\\xe4A\\xff\\\\\\xc0\\xaf');
  assert.equal(readable(ENCODER.encode('你好😀�')), '你好😀�');
  assert.equal(preview(ENCODER.encode('�'), 'utf8').lossy, false);
  assert.equal(toHex(bytes(decode('hex', 'ff'))), 'ff');
  assert.equal(toHex(bytes(decode('base64', '/w=='))), 'ff');
});

test('partial decoders report original UTF-16 positions and retain confirmed prefix only', () => {
  for (const [id, input, offset, prefix, remaining] of [
    ['hex', '414', 2, '41', '4'], ['hex', '0x41 4Z', 6, '41', '4Z'], ['url', '🙂%00%ZZ', 5, 'f09f998200', '%ZZ'],
    ['url', '%E4%FF%ZZ', 6, 'e4ff', '%ZZ'], ['url', 'a%', 1, '61', '%'], ['base64', 'Zh==', 1, '', 'Zh=='],
    ['base64', 'YWJj Z', 5, '616263', 'Z'], ['base64', 'YWJj-+==', 5, '616263', '-+=='],
  ] as const) {
    const result = decode(id, input, true);
    assert.equal(result.kind, 'partial');
    assert.equal(result.issue.unit, 'utf16');
    assert.equal(result.issue.offset, offset);
    assert.equal(toHex(result.bytes), prefix);
    assert.equal(input.slice(result.issue.remainderStart), remaining);
  }
});

test('manual compatibility only repairs declared whitespace and deterministic padding', () => {
  for (const value of ['Zg=', 'Z g==', 'Z g=']) assert.equal(decode('base64', value).kind, 'partial');
  assert.equal(decode('base64', 'Zg').kind, 'bytes');
  assert.deepEqual(decode('base64', 'Z g=', true), {kind: 'bytes', bytes: Uint8Array.of(102), warnings: ['whitespace', 'padding']});
  assert.equal(decode('hex', '4 1').kind, 'partial');
  assert.deepEqual(decode('hex', '4 1', true), {kind: 'bytes', bytes: Uint8Array.of(65), warnings: ['whitespace']});
  for (const value of ['Y', 'Zh==', 'Zg===', 'Zg=x', 'YWJj=', 'YQ$']) assert.equal(decode('base64', value, true).kind, 'partial');
  for (const value of ['Qf8AQg==', 'SGV sbG8=', 'SGVsbG8hZg=', '41 FF 00 42', '%FF%00']) {
    assert.deepEqual(CODEC_REGISTRY.detect(value, DISABLED), []);
  }
});

test('random byte arrays round trip in all three codecs without a UTF-8 conversion', () => {
  for (const length of [0, 1, 2, 3, 4, 127, 4095, 4096, 4097, 8193, 65535]) {
    const original = randomBytes(length);
    for (const id of ['base64', 'url', 'hex']) {
      const encoded = CODEC_REGISTRY.run(id, 'encode', original);
      assert.equal(encoded.kind, 'text');
      if (id === 'base64' || id === 'hex') assert.equal(encoded.text, original.toString(id));
      assert.deepEqual(bytes(decode(id, encoded.text)), Uint8Array.from(original));
    }
  }
});

test('4 KiB view never splits a scalar or shortens the next conversion', () => {
  for (const n of [4093, 4094, 4095]) {
    const raw = ENCODER.encode('x'.repeat(n) + '😀');
    for (const mode of ['utf8', 'readable'] as const) {
      assert.deepEqual(preview(raw, mode), {size: n + 4, truncated: true, text: 'x'.repeat(n), lossy: false});
    }
    assert.deepEqual(CODEC_REGISTRY.run('hex', 'encode', raw), {kind: 'text', text: '78'.repeat(n) + 'f09f9880'});
  }
});

test('MD5 returns 16 bytes matching Node for binary, Unicode and block-edge inputs', () => {
  for (const value of ['', 'hello', '你好👋', Uint8Array.of(255, 0), ...[55, 56, 63, 64, 65, 1024].map(count => 'x'.repeat(count))]) {
    const digest = bytes(CODEC_REGISTRY.run('md5', 'digest', value));
    assert.equal(digest.length, 16);
    assert.equal(toHex(digest), createHash('md5').update(value).digest('hex'));
  }
  assert.deepEqual(decode('md5', '5d41402abc4b2a76b9719d911017c592'), {kind: 'error', error: 'unsupported'});
  assert.equal(tool('md5').detect, undefined);
});

test('prototype detection is conservative, configurable and bounded', () => {
  for (const [id, input, expected] of [
    ['base64', 'SGVsbG8sIFZTQ1Bvc3Qh', 'Hello, VSCPost!'],
    ['url', '%E4%BD%A0%E5%A5%BD', '你好'], ['hex', '0x48656c6c6f', 'Hello'],
  ]) {
    assert.equal(CODEC_REGISTRY.detect(input, DISABLED)[0]?.preview, expected);
    assert.equal(CODEC_REGISTRY.detect(input, new Set([id])).length, 0);
  }
  for (const value of ['normalWord', '550e8400-e29b-41d4-a716-446655440000', '5d41402abc4b2a76b9719d911017c592',
    'SGVsbG9B===', '%E4%AA%FF', '%20%0A', '0xc0af', `${' '.repeat(4096)}0x4869`]) {
    assert.equal(CODEC_REGISTRY.detect(value, DISABLED).length, 0, value.slice(0, 40));
  }
  const unicode = CODEC_REGISTRY.detect('%E4%BD%A0'.repeat(450), DISABLED)[0];
  assert.equal(unicode?.preview.length, 450);
  const long = CODEC_REGISTRY.detect('%41'.repeat(600), DISABLED)[0];
  assert.equal(long?.preview, 'A'.repeat(512));
  assert.equal(long?.truncated, true);
});
