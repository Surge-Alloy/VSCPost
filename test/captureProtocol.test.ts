import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseDraft} from '../src/protocol';
import {
  capturedToDraft,
  formatCapturedCurl,
  isStaticResource,
  matchesCaptureFilter,
  parseCaptureClientMessage,
} from '../src/capture/captureProtocol';

test('parseCaptureClientMessage narrows valid envelopes and rejects malformed payloads', () => {
  assert.deepEqual(parseCaptureClientMessage({type: 'ready'}), {type: 'ready'});
  assert.deepEqual(parseCaptureClientMessage({type: 'stop'}), {type: 'stop'});
  assert.deepEqual(parseCaptureClientMessage({type: 'clear'}), {type: 'clear'});
  assert.deepEqual(parseCaptureClientMessage({type: 'forwardAll'}), {type: 'forwardAll'});
  assert.deepEqual(parseCaptureClientMessage({type: 'launch'}), {type: 'launch'});
  assert.deepEqual(parseCaptureClientMessage({type: 'launch', startUrl: 'https://example.test/login'}), {
    type: 'launch',
    startUrl: 'https://example.test/login',
  });
  assert.deepEqual(parseCaptureClientMessage({type: 'attach', port: 9222}), {type: 'attach', port: 9222});
  assert.deepEqual(parseCaptureClientMessage({type: 'setIntercept', enabled: true}), {
    type: 'setIntercept',
    enabled: true,
  });
  assert.deepEqual(
    parseCaptureClientMessage({
      type: 'setFilter',
      filter: {urlContains: '/api', methods: ['post', 'GET'], hideStatic: true},
    }),
    {type: 'setFilter', filter: {urlContains: '/api', methods: ['POST', 'GET'], hideStatic: true}},
  );
  assert.deepEqual(parseCaptureClientMessage({type: 'selectEntry', id: 'cap-1'}), {
    type: 'selectEntry',
    id: 'cap-1',
  });
  assert.deepEqual(
    parseCaptureClientMessage({
      type: 'forwardIntercept',
      pauseId: 'pause-1',
      edit: {method: 'PUT', url: 'https://example.test/v2', headers: [['X-Custom', '1']], body: '{"ok":true}'},
    }),
    {
      type: 'forwardIntercept',
      pauseId: 'pause-1',
      edit: {method: 'PUT', url: 'https://example.test/v2', headers: [['X-Custom', '1']], body: '{"ok":true}'},
    },
  );
  assert.deepEqual(parseCaptureClientMessage({type: 'dropIntercept', pauseId: 'pause-2'}), {
    type: 'dropIntercept',
    pauseId: 'pause-2',
  });
  assert.deepEqual(parseCaptureClientMessage({type: 'openInTab', entryId: 'cap-7'}), {
    type: 'openInTab',
    entryId: 'cap-7',
  });
  assert.deepEqual(parseCaptureClientMessage({type: 'copyCurl', pauseId: 'pause-3', edit: {body: 'x=1'}}), {
    type: 'copyCurl',
    pauseId: 'pause-3',
    edit: {body: 'x=1'},
  });
  assert.deepEqual(parseCaptureClientMessage({type: 'captureSelection', shelf: 'session', text: '  raw snippet \n'}), {
    type: 'captureSelection',
    shelf: 'session',
    text: '  raw snippet \n',
  });
  assert.deepEqual(parseCaptureClientMessage({type: 'captureSelection', shelf: 'workspace', text: 'saved'}), {
    type: 'captureSelection',
    shelf: 'workspace',
    text: 'saved',
  });

  const invalidInputs: unknown[] = [
    null,
    undefined,
    'ready',
    {},
    {type: 'unknown'},
    {type: 'launch', startUrl: 'javascript:alert(1)'},
    {type: 'launch', startUrl: 'file:///etc/passwd'},
    {type: 'attach', port: 0},
    {type: 'attach', port: 70000},
    {type: 'attach', port: '9222'},
    {type: 'attach', port: 9222.5},
    {type: 'setIntercept', enabled: 'true'},
    {type: 'setFilter', filter: {urlContains: '', methods: ['BAD METHOD'], hideStatic: true}},
    {type: 'selectEntry', id: ''},
    {type: 'selectEntry', id: 'cap\n1'},
    {type: 'forwardIntercept', pauseId: 'pause-1', edit: {method: 'CONNECT'}},
    {type: 'forwardIntercept', pauseId: 'pause-1', edit: {url: 'https://example.test/\r\n'}},
    {type: 'forwardIntercept', pauseId: 'pause-1', edit: {headers: [['Bad\nName', 'v']]}},
    {type: 'openInTab'},
    {type: 'openInTab', entryId: 'cap-1', pauseId: 'pause-1'},
    {type: 'copyCurl'},
    {type: 'captureSelection', shelf: 'other', text: 'x'},
    {type: 'captureSelection', shelf: 'session', text: 123},
    {type: 'captureSelection', shelf: 'workspace'},
  ];
  for (const input of invalidInputs) {
    assert.equal(parseCaptureClientMessage(input), undefined, JSON.stringify(input));
  }
});

test('isStaticResource and matchesCaptureFilter filter assets while keeping APIs and scripts', () => {
  assert.equal(isStaticResource('Image', 'https://example.test/avatar'), true);
  assert.equal(isStaticResource('Stylesheet', 'https://example.test/app'), true);
  assert.equal(isStaticResource('Font', 'https://example.test/font'), true);
  assert.equal(isStaticResource('Media', 'https://example.test/video'), true);
  assert.equal(isStaticResource('Other', 'https://example.test/static/logo.PNG?v=2#top'), true);
  assert.equal(isStaticResource('Other', 'https://example.test/bundle.js.map'), true);
  assert.equal(isStaticResource('XHR', 'https://example.test/api/users'), false);
  assert.equal(isStaticResource('Fetch', 'https://example.test/api/v1/login.json'), false);
  assert.equal(isStaticResource('Document', 'https://example.test/index.html'), false);
  assert.equal(isStaticResource('Script', 'https://example.test/app.js'), false);

  const filter = {urlContains: '/api/', methods: ['POST'], hideStatic: true};
  assert.equal(matchesCaptureFilter('POST', 'https://example.test/api/submit', 'Fetch', filter), true);
  assert.equal(matchesCaptureFilter('GET', 'https://example.test/api/submit', 'Fetch', filter), false);
  assert.equal(matchesCaptureFilter('POST', 'https://example.test/api/logo.png', 'Image', filter), false);
  assert.equal(matchesCaptureFilter('POST', 'https://example.test/other', 'Fetch', filter), false);
});

test('capturedToDraft drops managed and pseudo headers, preserves repeated order, and passes parseDraft', () => {
  const draft = capturedToDraft({
    method: 'POST',
    url: 'https://api.example.test/v1/items?a=1&a=2',
    headers: [
      [':method', 'POST'],
      [':authority', 'api.example.test'],
      ['Host', 'api.example.test'],
      ['Connection', 'keep-alive'],
      ['Content-Length', '12'],
      ['Transfer-Encoding', 'chunked'],
      ['X-Trace', 'first'],
      ['Content-Type', 'application/json'],
      ['X-Trace', 'second'],
      ['Cookie', 'sid=abc'],
      ['X-Invalid-Newline', 'a\r\nb'],
    ],
    body: '{"name":"测试"}',
  });

  assert.equal(draft.version, 2);
  assert.equal(draft.method, 'POST');
  assert.equal(draft.url, 'https://api.example.test/v1/items?a=1&a=2');
  assert.deepEqual(draft.query, []);
  assert.deepEqual(draft.headers, [
    ['X-Trace', 'first'],
    ['Content-Type', 'application/json'],
    ['X-Trace', 'second'],
    ['Cookie', 'sid=abc'],
  ]);
  assert.equal(draft.body, '{"name":"测试"}');

  const validated = parseDraft(draft);
  assert.ok(validated);
  assert.deepEqual(validated, draft);

  // Over-limit inputs still yield a parseDraft-compatible v2 draft.
  const manyParams = Array.from({length: 120}, (_, i) => `k${i}=v`).join('&');
  const manyHeaders: Array<[string, string]> = Array.from({length: 120}, (_, i) => [`X-H-${i}`, 'val']);
  const clamped = capturedToDraft({
    method: 'CONNECT',
    url: `https://example.test/path?${manyParams}`,
    headers: manyHeaders,
  });
  assert.equal(clamped.method, 'GET');
  assert.equal(clamped.headers.length, 100);
  assert.ok(parseDraft(clamped));
});

test('formatCapturedCurl preserves headers, escaping, and UTF-8 body', () => {
  const draft = capturedToDraft({
    method: 'POST',
    url: "https://example.test/api?q=it's",
    headers: [
      ['Content-Type', 'application/json'],
      ['X-Multi', 'a'],
      ['X-Multi', 'b'],
    ],
    body: '{"msg":"你好"}',
  });
  const curl = formatCapturedCurl(draft);
  assert.match(curl, /^printf '%s'/);
  assert.match(curl, /--request 'POST'/);
  assert.match(curl, /--header 'X-Multi: a'/);
  assert.match(curl, /--header 'X-Multi: b'/);
  assert.match(curl, /--data-binary '@-'/);
});
