import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {FILE_OPERATIONS, FileCodec, InvalidFileEncoding} from '../src/tools/fileCodecs';
import {BUILTIN_CODECS} from '../src/tools/builtins';

test('file actions have unique IDs and inherit their built-in codec settings', () => {
  assert.equal(new Set(FILE_OPERATIONS.map(item => item.id)).size, FILE_OPERATIONS.length);
  for (const item of FILE_OPERATIONS) {
    const codec = BUILTIN_CODECS.find(entry => entry.id === item.codec);
    assert.ok(codec?.operations.some(operation => `${codec.id}-${operation}` === item.id));
  }
});

function transform(operation: ConstructorParameters<typeof FileCodec>[0], source: Uint8Array): Uint8Array {
  const codec = new FileCodec(operation);
  const output = new Uint8Array(source.length * 2 + 8);
  let count = codec.write(source.subarray(0, 1), output, false);
  count += codec.write(source.subarray(1), output.subarray(count), true);
  return output.slice(0, count);
}

test('streaming Base64 matches Node vectors across single-byte boundaries', () => {
  for (let length = 0; length <= 257; length++) {
    const input = Uint8Array.from({length}, (_, index) => (index * 71 + 13) & 255);
    const encoded = transform('base64-encode', input);
    assert.equal(Buffer.from(encoded).toString(), Buffer.from(input).toString('base64'));
    assert.deepEqual(transform('base64-decode', encoded), input);
    assert.deepEqual(transform('hex-decode', transform('hex-encode', input)), input);
  }
});

test('streaming file decoder rejects malformed and partial values', () => {
  for (const value of ['A', 'A===', '=AAA', 'AB==', 'AA=A', 'AA==A', 'AA-_']) {
    const codec = new FileCodec('base64-decode');
    const output = new Uint8Array(value.length * 2 + 4);
    assert.throws(() => codec.write(Buffer.from(value), output, true), InvalidFileEncoding, value);
  }
  for (const value of ['f', '0g', 'aa bb']) {
    const codec = new FileCodec('hex-decode');
    assert.throws(() => codec.write(Buffer.from(value), new Uint8Array(32), true), InvalidFileEncoding, value);
  }
  const digest = createHash('sha256').update(transform('hex-decode', Buffer.from('4142'))).digest('hex');
  assert.equal(digest, createHash('sha256').update('AB').digest('hex'));
});
