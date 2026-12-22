import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseFormBody, serializeFormBody} from '../src/formBody';
import {parseDraft} from '../src/protocol';

test('standard form encoding remains the default and preserves repeated Unicode fields', () => {
  const fields: [string, string][] = [['q', 'a b+c'], ['q', '中文'], ['empty', '']];
  assert.equal(serializeFormBody(fields), 'q=a+b%2Bc&q=%E4%B8%AD%E6%96%87&empty=');
  assert.deepEqual(parseFormBody('q=a+b%2Bc&q=%E4%B8%AD%E6%96%87&empty=', true), fields);
  assert.deepEqual(parseDraft({method: 'POST', url: 'https://example.test', headers: [], query: [],
    payload: {kind: 'form', fields}})?.payload, {kind: 'form', fields, autoEncode: true});
});

test('literal form mode preserves percent escapes, plus signs and UTF-8 text', () => {
  const fields: [string, string][] = [['q', 'a%20b+c'], ['q', '中文'], ['empty', '']];
  const body = 'q=a%20b+c&q=中文&empty=';
  assert.equal(serializeFormBody(fields, false), body);
  assert.deepEqual(parseFormBody(body, false), fields);
  assert.equal(parseDraft({method: 'POST', url: 'https://example.test', headers: [], query: [],
    payload: {kind: 'form', fields, autoEncode: false}})?.payload?.kind, 'form');
});

test('ambiguous or noncanonical raw form bodies are retained rather than split or normalized', () => {
  for (const autoEncode of [true, false]) {
    for (const body of ['q=a&b', 'q=a=b', 'q=%2fb', 'q=%GG']) {
      if (parseFormBody(body, autoEncode) !== undefined) assert.equal(serializeFormBody(parseFormBody(body, autoEncode) ?? [], autoEncode), body);
    }
  }
  assert.equal(parseFormBody('q=a&b', false), undefined);
  assert.equal(parseFormBody('q=%2fb', true), undefined);
  const draft = parseDraft({method: 'POST', url: 'https://example.test', headers: [], query: [], payload: {
    kind: 'form', fields: [['q', 'old']], autoEncode: false, rawBody: 'q=a&b'}});
  assert.equal(draft?.payload?.kind === 'form' ? draft.payload.rawBody : undefined, 'q=a&b');
  assert.equal(parseDraft({method: 'POST', url: 'https://example.test', headers: [], query: [], payload: {
    kind: 'form', fields: [], autoEncode: 'false'}}), undefined);
});

test('form parser enforces body and field-count limits before constructing all pairs', () => {
  assert.equal(parseFormBody(Array.from({length: 101}, (_, index) => `k${index}=v`).join('&'), false), undefined);
  assert.equal(parseFormBody('x'.repeat(4 * 1024 * 1024 + 1), false), undefined);
});
