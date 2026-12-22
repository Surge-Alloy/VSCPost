import assert from 'node:assert/strict';
import {test} from 'node:test';
import {importCurl} from '../src/curlImport';
import {exportSnippet, presetHeaders, type Client} from '../src/clientSnippets';
import type {RequestDraft} from '../src/protocol';

const BASE: RequestDraft = {method: 'PATCH', url: 'https://example.test/p?q=a%20b', query: [['q', '你好'], ['q', '+']], headers: [], body: "@line 'one'\n$literal`"};
const CLIENTS: Client[] = ['curl', 'fetch', 'python'];

test('cURL literal round trip preserves duplicate fields, escaping, existing query spelling and UTF-8', () => {
  const headers: [string, string][] = [['X-A', 'one'], ['x-a', 'two'], ['X-Empty', '']];
  const draft = importCurl(exportSnippet({...BASE, headers}, 'curl').code);
  assert.equal(draft.url, BASE.url + '&q=%E4%BD%A0%E5%A5%BD&q=%2B');
  assert.deepEqual(draft.headers, headers); assert.equal(draft.method, BASE.method); assert.equal(draft.body, BASE.body);
  const unicode = "中文'\n末行";
  assert.equal(importCurl(exportSnippet({...BASE, body: unicode}, 'curl').code).body, unicode);
  assert.equal(importCurl(exportSnippet({...BASE, body: ''}, 'curl').code).body, '');
});

test('literal cURL options handle GET data, compact flags, quoted whitespace and continuation lines', () => {
  const draft = importCurl("curl -G https://example.test/p?q=1 \\\r\n --data-urlencode 'q=中 +&' -HX-A:one --header='X-A: two'");
  assert.equal(draft.method, 'GET'); assert.equal(draft.body, undefined);
  assert.equal(draft.url, 'https://example.test/p?q=1&q=%E4%B8%AD%20%2B%26');
  assert.deepEqual(draft.headers, [['X-A','one'], ['X-A','two']]);
  const post = importCurl("curl --url https://example.test -d'a=1' -d 'a=2'");
  assert.equal(post.body, 'a=1&a=2'); assert.equal(post.method, 'POST');
  assert.equal(post.headers[0][1], 'application/x-www-form-urlencoded');
});

test('import rejects compound commands, file options, credentials in URL and unsupported flags atomically', () => {
  for (const tail of ['; other', '\nother', '| other', '--config settings', '-d @fixture', '-H @fixture', '--data-urlencode @fixture', '-H "X-A: $VAR"', '-d `other`', '-H "unfinished', 'https://second.test', '-X CONNECT']) {
    assert.throws(() => importCurl('curl https://example.test ' + tail));
  }
  assert.throws(() => importCurl('curl https://u:pass@example.test'));
  assert.equal(importCurl("curl https://example.test --data-raw '$HOME; $(literal)' ").body, '$HOME; $(literal)');
});

test('templates mask credential headers, encoded query names, structured form values and configured aliases', () => {
  for (const client of CLIENTS) {
    const draft: RequestDraft = {...BASE, body: undefined, url: 'https://example.test/?%74oken=private1', query: [['sid','private2']],
      headers: [['Authorization','private3']], payload: {kind: 'form', fields: [['password','private4'], ['a','1'], ['a','2']]},
      auth: {kind: 'apiKey', placement: 'query', key: 'sid', ref: 'private5'}};
    const snippet = exportSnippet(draft, client);
    assert.doesNotMatch(snippet.code, /private[1-5]/); assert.match(snippet.code, /a=1&a=2/); assert.ok(snippet.notes.length);
    assert.throws(() => exportSnippet({...BASE, url: 'https://u:private6@example.test'}, client));
  }
});

test('presets keep existing headers and incompatible representations report their limits', () => {
  const headers: [string,string][] = [['accept','text/plain']];
  const merged = presetHeaders('python', headers); assert.deepEqual(merged, [...headers, ['User-Agent','python-requests']]);
  assert.deepEqual(presetHeaders('python', merged), merged); assert.equal(headers.length, 1);
  assert.throws(() => exportSnippet({...BASE, headers: [['A','1'],['a','2']]}, 'python'), /同名/);
  assert.throws(() => exportSnippet({...BASE, method: 'GET'}, 'fetch'), /方法/);
  assert.throws(() => exportSnippet({...BASE, headers: [['Cookie','s']]}, 'fetch'), /浏览器控制/);
  assert.throws(() => exportSnippet({...BASE, payload: {kind: 'file', file: {slot:'x', filename:'x'}}}, 'curl'), /文件/);
});

test('multipart textual templates preserve ordered fields across clients', () => {
  const draft: RequestDraft = {...BASE, body: undefined, payload: {kind: 'multipart', parts: [
    {kind:'text', name:'a', value:'@first'}, {kind:'text', name:'a', value:'第二'}]}};
  assert.deepEqual(importCurl(exportSnippet(draft, 'curl').code).payload, draft.payload);
  assert.match(exportSnippet(draft, 'python').code, /\[\["a","@first"\],\["a","第二"\]\]/);
  assert.match(exportSnippet(draft, 'fetch').code, /form\.append/);
});
