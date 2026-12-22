import test from 'node:test';
import assert from 'node:assert/strict';
import {canInspect, isSensitiveText, isToolPreferences, jsonFields, textCandidate} from '../src/tools/hoverPolicy';

test('sensitive names and secret references are excluded before detection', () => {
  for (const key of ['Authorization', 'Set-Cookie', 'access_token', 'X-API-Key', '密码', 'session[id]', 'clientSecret', '']) {
    assert.equal(canInspect(key, 'SGVsbG8sIFZTQ1Bvc3Qh'), false);
  }
  assert.equal(canInspect('note', '${secret:example}'), false);
  assert.equal(canInspect('message', '0x48656c6c6f'), true);
});

test('E4 selection capture rejects credential-shaped snippets without trimming safe text', () => {
  for (const sample of ['Authorization: Bearer abc', 'password=hunter2', 'https://user:pass@example.test',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature', '--cookie=session=abc']) {
    assert.equal(isSensitiveText(sample), true);
  }
  assert.equal(isSensitiveText('  harmless payload\n'), false);
  assert.equal(isSensitiveText('{"message":"SGVsbG8="}'), false);
});

test('independent controls allow unnamed rows without relaxing structured field rules', () => {
  const sample = 'SGVsbG8sIFZTQ1Bvc3Qh';
  assert.equal(textCandidate({kind: 'pair', key: sample}, sample), sample);
  assert.equal(textCandidate({kind: 'pair', key: ''}, sample), sample);
  assert.equal(textCandidate({kind: 'plain'}, sample), sample);
  assert.equal(canInspect('', sample), false);
  for (const key of ['Authorization', 'X-API-Key', 'Password', 'Cookie', '令牌', '%74oken']) {
    assert.equal(textCandidate({kind: 'pair', key}, sample, [0, sample.length]), undefined);
  }
});

test('selection and caret use one bounded candidate and never borrow a stale pointer position', () => {
  const sample = '0x48656c6c6f';
  for (const text of [`https://example.org/?note=${sample}&n=1`, `first line\n${sample} next`, `{"note":"${sample}"}`]) {
    const start = text.indexOf(sample);
    assert.equal(textCandidate({kind: 'plain'}, text, [start, start + sample.length]), sample);
    assert.equal(textCandidate({kind: 'plain'}, text, [start + 3, start + 3]), sample);
    assert.equal(textCandidate({kind: 'plain'}, text), undefined);
  }
  assert.equal(textCandidate({kind: 'plain'}, 'a'.repeat(4097), [0, 0]), undefined);
  assert.equal(textCandidate({kind: 'plain'}, '界'.repeat(1500)), undefined);
  assert.equal(textCandidate({kind: 'plain'}, 'hello', [0, 10]), undefined);
  assert.equal(textCandidate({kind: 'plain'}, '48 65 6c 6c 6f', [2, 2]), '48 65 6c 6c 6f');
});

test('selection cannot escape credential contexts and protected JSON parents', () => {
  const sample = '0x48656c6c6f';
  for (const text of [`Bearer ${sample}`, `Basic ${sample}`, `https://example.org/?api_key=${sample}`,
    `https://example.org/?%74oken=${sample}`, `https://user:${sample}@example.org`, `Authorization: ${sample}`,
    `{"credential":{"note":"${sample}"}}`, `{"note":"${sample}"`, `{{${sample}}}`, `-----BEGIN PRIVATE KEY-----\n${sample}`,
    `curl https://example.org/ -H 'Authorization: ${sample}'`, `const headers = {"Cookie":"${sample}"}`,
    `curl -u name:${sample}`, `cookie: test=${sample}`, `access-token = ${sample}`, `eyJabc.${sample}.part`]) {
    const start = text.indexOf(sample);
    assert.equal(textCandidate({kind: 'plain'}, text, [start, start + sample.length]), undefined, text);
  }
});

test('JSON fields preserve source spelling, duplicates, ancestor sensitivity and array context', () => {
  const raw = String.raw`{"credential":{"note":"one","list":["two"]},"\u0074oken":[{"child":"three"}],"big":9007199254740993,"tag":"\u0031","tag":["two",{"note":"three"}]}`;
  const fields = jsonFields(raw);
  assert.deepEqual(fields.map(item => item.value), ['1', 'two', 'three']);
  assert.deepEqual(fields.map(item => raw.slice(item.start, item.end)), ['"\\u0031"', '"two"', '"three"']);
});

test('oversized, heavily nested, dense and incomplete JSON fall back to plain text', () => {
  for (const raw of ['{"note":"SGVsbG8=', ' '.repeat(65537), '['.repeat(65) + '"a"' + ']'.repeat(65), JSON.stringify(Array(513).fill('a'))]) {
    assert.deepEqual(jsonFields(raw), []);
  }
});

test('settings reject malformed tool lists and invalid dwell values', () => {
  const prefs = {enabled: true, delayMs: 400, disabledTools: ['hex']};
  assert.ok(isToolPreferences(prefs));
  for (const invalid of [null, {...prefs, delayMs: NaN}, {...prefs, delayMs: -1}, {...prefs, disabledTools: [null]}]) assert.equal(isToolPreferences(invalid), false);
});
