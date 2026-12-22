import assert from 'node:assert/strict';
import test from 'node:test';
import {performance} from 'node:perf_hooks';
import {DEFAULT_HIGHLIGHT_PREFERENCES, findHighlightRanges, isHighlightPreferences} from '../src/highlight';

test('contest structures outrank overlapping words and preserve original offsets', () => {
  const source = '🙂 NSSCTF{demo} flag{} flag{multi\nline}';
  const matches = findHighlightRanges(source, DEFAULT_HIGHLIGHT_PREFERENCES);
  assert.deepEqual(matches.map(item => source.slice(item.start, item.end)), ['NSSCTF{demo}']);
  assert.equal(matches[0].category, 'contest');
  assert.equal(matches[0].strong, true);
});

test('word and path boundaries avoid partial matches and short words need JSON keys', () => {
  const source = 'configurable monkey /etc/passwd select SELECT';
  const matches = findHighlightRanges(source, DEFAULT_HIGHLIGHT_PREFERENCES);
  assert.deepEqual(matches.map(item => source.slice(item.start, item.end)), ['/etc/passwd', 'select', 'SELECT']);
  assert.deepEqual(findHighlightRanges('{"id":1,"value":"id"}', DEFAULT_HIGHLIGHT_PREFERENCES).map(item => item.category), []);
  const structured = findHighlightRanges('{"id":1,"value":"id"}', DEFAULT_HIGHLIGHT_PREFERENCES, true);
  assert.deepEqual(structured.map(item => '{"id":1,"value":"id"}'.slice(item.start, item.end)), ['"id"']);
});

test('contest prefix list highlights standalone names without matching larger words', () => {
  const source = 'nssctf NSS configurable xctf ctfshow';
  assert.deepEqual(findHighlightRanges(source, DEFAULT_HIGHLIGHT_PREFERENCES).map(item => source.slice(item.start, item.end)),
    ['nssctf', 'NSS', 'xctf', 'ctfshow']);
});

test('category switches, total switch, scan budget and hit budget are bounded', () => {
  const off = {...DEFAULT_HIGHLIGHT_PREFERENCES, categories: {...DEFAULT_HIGHLIGHT_PREFERENCES.categories, contest: false}};
  assert.deepEqual(findHighlightRanges('flag{demo}', off), []);
  assert.deepEqual(findHighlightRanges('flag{demo}', {...off, enabled: false}), []);
  const tooLate = `${'x'.repeat(256 * 1024)} flag{demo}`;
  assert.deepEqual(findHighlightRanges(tooLate, DEFAULT_HIGHLIGHT_PREFERENCES), []);
  assert.equal(findHighlightRanges('success '.repeat(3000), DEFAULT_HIGHLIGHT_PREFERENCES).length, 2000);
});

test('highlight preference boundary rejects incomplete or mistyped structures', () => {
  assert.equal(isHighlightPreferences(DEFAULT_HIGHLIGHT_PREFERENCES), true);
  assert.equal(isHighlightPreferences({enabled: true, categories: {contest: true}}), false);
  assert.equal(isHighlightPreferences({enabled: true, categories: {...DEFAULT_HIGHLIGHT_PREFERENCES.categories, auth: 'yes'}}), false);
});

test('64 KiB dense preview decoration stays below the 100 ms p95 target', () => {
  const source = 'success error flag{demo} config configurable monkey '.repeat(1280).slice(0, 65536);
  const samples: number[] = [];
  for (let index = 0; index < 20; index++) {
    const started = performance.now();
    findHighlightRanges(source, DEFAULT_HIGHLIGHT_PREFERENCES);
    samples.push(performance.now() - started);
  }
  samples.sort((left, right) => left - right);
  const p95 = samples[Math.ceil(samples.length * 0.95) - 1];
  console.log(`E5 64 KiB dense matching p95: ${p95.toFixed(2)} ms`);
  assert.ok(p95 <= 100, `Expected p95 <= 100 ms; observed ${p95.toFixed(2)} ms`);
});
