import assert from 'node:assert/strict';
import { test } from 'node:test';
import {maskedAuthFragment} from '../src/authSpec';
import {parseDraft, type RequestDraft, parseClientMessage} from '../src/protocol';
import {queryRows, requestUrl, splitAddress, writeRow} from '../src/query';
import {parseHttpMessage, serializeHttpMessage} from '../src/httpMessage';

const send = { type: 'send', save: false, draft: { url: 'https://localhost', method: 'MY-METHOD', query: [['a', '1'], ['a', '2']], headers: [['X-Test', 'a'], ['X-Test', 'b']] } };

test('validates messages and preserves repeated fields in order', () => {
  assert.deepEqual(parseClientMessage(send), { ...send, draft: { ...send.draft, body: undefined } });
  assert.deepEqual(parseClientMessage({type: 'cancel'}), {type: 'cancel'});
});

test('query rows retain duplicate order, bare keys, empty values and original escaping', () => {
  const rows = queryRows('?a=1&a=2&empty=&bare&plus=a+b&escaped=%2f');
  assert.deepEqual(rows.map(row => row.pair), [['a', '1'], ['a', '2'], ['empty', ''], ['bare', ''], ['plus', 'a b'], ['escaped', '/']]);
  assert.equal(writeRow(['a', '3'], rows[1]), 'a=3');
  assert.equal(writeRow(rows[3].pair, rows[3]), 'bare');
  assert.equal(writeRow(rows[5].pair, rows[5]), 'escaped=%2f');
  assert.deepEqual(splitAddress('https://example.test/items?a=1#local'), {
    base: 'https://example.test/items', origin: 'https://example.test', search: '?a=1', target: '/items?a=1', fragment: '#local'
  });
});

test('read-time Query composition preserves raw URL fields, repeats and fragments without mutating the draft', () => {
  const source = 'https://example.test/items?a=1&a=2&empty=&bare&x=%2f#local';
  const fields: RequestDraft = {method: 'GET', url: source, query: [['a', '2'], ['tag', '中文'], ['b', '3']], headers: []};
  const address = requestUrl(fields);
  assert.equal(address, 'https://example.test/items?a=1&a=2&empty=&bare&x=%2f&a=2&tag=%E4%B8%AD%E6%96%87&b=3#local');
  assert.equal(fields.url, source);
  assert.equal(requestUrl(fields), address);
  assert.equal(requestUrl({url: 'https://example.test/?', query: [['b','3']]}), 'https://example.test/?b=3');
  const saved = parseDraft({...fields, version: 2, url: address, query: []});
  assert.ok(saved);
  assert.equal(requestUrl(saved), address);
  assert.equal(parseDraft({...saved, url: requestUrl({url: 'x'.repeat(16384), query: [['b', '3']]})}), undefined);
});

test('version 2 drafts require one canonical query in the URL', () => {
  const valid = {version: 2, method: 'GET', url: 'https://example.test/?a=1&a=2', query: [], headers: []};
  assert.ok(parseDraft(valid));
  assert.equal(parseDraft({...valid, version: 3}), undefined);
  assert.equal(parseDraft({...valid, query: [['a', '1']]}), undefined);
  assert.equal(parseDraft({...valid, url: `https://example.test/?${Array.from({length: 101}, (_, index) => `a${index}=1`).join('&')}`}), undefined);
});

test('HTTP message round trip preserves repeated headers, relative target and body blank lines', () => {
  const draft: RequestDraft = {version: 2, method: 'PATCH', url: 'https://example.test/items?a=1&a=3#local', query: [],
    headers: [['X-Dupe', 'one'], ['X-Dupe', 'two']], body: 'first\n\nlast'};
  const message = serializeHttpMessage(draft);
  assert.equal(message, 'PATCH /items?a=1&a=3 HTTP/1.1\r\nX-Dupe: one\r\nX-Dupe: two\r\n\r\nfirst\n\nlast');
  assert.deepEqual(parseHttpMessage(message, {...draft, url: 'https://example.test/old#local'}), draft);
  assert.throws(() => parseHttpMessage('GET https://other.test/path HTTP/1.1\r\n\r\n', draft), /相对路径/);
  assert.throws(() => parseHttpMessage('GET / HTTP/1.1\r\nHost: other.test\r\n\r\n', draft));
});

test('form messages retain selected encoding and preserve edited raw bodies for explicit conversion', () => {
  const draft: RequestDraft = {version: 2, method: 'POST', url: 'https://example.test/send', query: [], headers: [],
    payload: {kind: 'form', fields: [['q', 'a%20b+c'], ['q', '中文']], autoEncode: false}};
  const serialized = serializeHttpMessage(draft);
  assert.match(serialized, /\r\n\r\nq=a%20b\+c&q=中文$/);
  assert.deepEqual(parseHttpMessage(serialized, draft).payload, draft.payload);
  const changed = serialized.replace('q=a%20b+c&q=中文', 'q=a&b=%GG');
  const parsed = parseHttpMessage(changed, draft);
  assert.equal(parsed.payload?.kind === 'form' ? parsed.payload.rawBody : undefined, 'q=a&b=%GG');
  assert.equal(serializeHttpMessage(parsed), changed);
});

test('rejects invalid envelopes and managed headers', () => {
  for (const input of [null, {}, { ...send, save: 'yes' }, { ...send, draft: { ...send.draft, method: 'CONNECT' } },
    { ...send, draft: { ...send.draft, method: 'GET\n' } }, { ...send, draft: { ...send.draft, query: [['a', 2]] } },
    ...[['Content-Length', '0'], ['Host', 'elsewhere'], ['X-Injected', 'a\r\nb'], ['X-Name\n', 'value'], ['X-Invalid', '🌱']].map(header =>
      ({ ...send, draft: { ...send.draft, headers: [header] } }))]) {
    assert.equal(parseClientMessage(input), undefined, JSON.stringify(input));
  }
});


test('sharing an auth fragment projects untrusted metadata and never exports a supplied plaintext value', () => {
  const copied = parseClientMessage({type: 'copyAuth', auth: {kind: 'apiKey', ref: 'qa', key: 'X-API-Key', placement: 'header', value: 'demo-secret'}});
  assert.ok(copied?.type === 'copyAuth');
  assert.equal(maskedAuthFragment(copied.auth), 'X-API-Key: <redacted>');
  assert.ok(!JSON.stringify(copied).includes('demo-secret'));
});
