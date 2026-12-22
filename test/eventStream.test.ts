import assert from 'node:assert/strict';
import {createServer, type RequestListener} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import {gzipSync} from 'node:zlib';
import {EventWindow} from '../src/eventWindow';
import {credentialMask} from '../src/preparation';
import type {EventSnapshot} from '../src/protocol';
import {executeRequest, type ExecutionOptions} from '../src/transport';

const identity = (value: string) => value;

test('SSE handles split UTF-8, BOM, CRLF, empty data, inherited id and unfinished EOF', () => {
  const events = new EventWindow(256, identity);
  const input = Buffer.from('\ufeffid: 42\r\nevent: 测试\rdata: 第一句\ndata:  第二句\r\n\r\n: heartbeat\nid: ignored\0\ndata:\n\nid:\ndata: tail');
  for (const byte of input) events.push(Buffer.from([byte]));
  assert.deepEqual(events.snapshot(), {events: [{name: '测试', id: '42', data: '第一句\n 第二句'}, {name: 'message', id: '42', data: ''}], omitted: 0});
});

test('SSE retains a UTF-8 byte window and latest 500 complete events; oversized data recovers', () => {
  const small = new EventWindow(14, identity);
  small.push(Buffer.from(`data: ${'x'.repeat(1024)}\n\ndata: 你好\n\ndata: 完\n\n`));
  assert.deepEqual(small.snapshot(), {events: [{id: '', name: 'message', data: '完'}], omitted: 2});
  const many = new EventWindow(65536, identity);
  for (let i = 0; i < 503; i++) many.push(Buffer.from(`data:${i}\n\n`));
  const {events, omitted} = many.snapshot(); assert.equal(events.length, 500); assert.equal(omitted, 3); assert.equal(events[0].data, '3');
});

async function withServer(handler: RequestListener, run: (url: string) => Promise<void>): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  try {
    const address = server.address(); assert.ok(address && typeof address === 'object');
    await run(`http://127.0.0.1:${address.port}`);
  } finally {server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()));}
}
function send(url: string, options: Partial<ExecutionOptions>) {
  return executeRequest({url, method: 'GET', headers: [], query: []}, {signal: new AbortController().signal, timeoutMs: 3000,
    maxRedirects: 3, followRedirects: true, previewBytes: 1024, maxResponseBytes: 4096, ...options});
}

test('compressed SSE masks complete events and records timings on final redirect hop', async () => {
  await withServer((req, res) => {
    if (req.url === '/') {res.writeHead(302, {Location: '/events'}).end(); return;}
    setTimeout(() => {
      res.writeHead(200, {'Content-Type': 'Text/Event-Stream; charset=utf-8', 'Content-Encoding': 'gzip'}); res.flushHeaders();
      setTimeout(() => res.end(gzipSync('id: secret\nevent: secret\ndata: secret\n\n')), 35);
    }, 35);
  }, async url => {
    const updates: EventSnapshot[] = [];
    const result = await send(url, {onEvents: snapshot => updates.push(snapshot), maskEventText: credentialMask(['secret'])});
    assert.deepEqual(updates.at(-1)?.events, [{id: '•••', name: '•••', data: '•••'}]);
    assert.equal(result.preview.kind, 'events'); assert.equal(result.redirects, 1);
    assert.ok(result.phases.connectMs !== undefined && result.phases.connectMs >= 0);
    assert.ok((result.phases.firstByteMs ?? 0) >= 20); assert.ok(result.phases.downloadMs >= 20);
    const disabled: EventSnapshot[] = [];
    assert.equal((await send(url, {previewBytes: 0, onEvents: snapshot => disabled.push(snapshot)})).preview.kind, 'disabled');
    assert.deepEqual(disabled, [{events: [], omitted: 0}]);
  });
});

test('SSE idle deadline refreshes on heartbeat, then expires and retains completed events', async () => {
  await withServer((_req, res) => {
    res.writeHead(200, {'Content-Type': 'text/event-stream'}); res.write('data: alive\n\n');
    const timer = setInterval(() => res.write(':keepalive\n\n'), 25);
    const stop = setTimeout(() => clearInterval(timer), 250);
    res.on('close', () => {clearTimeout(stop); clearInterval(timer);});
  }, async url => {
    const updates: EventSnapshot[] = []; const start = performance.now();
    await assert.rejects(send(url, {timeoutMs: 120, eventIdleMs: 180, onEvents: snapshot => updates.push(snapshot)}), {code: 'timeout'});
    assert.ok(performance.now() - start >= 325); assert.equal(updates.at(-1)?.events[0].data, 'alive');
  });
});

test('SSE emits before EOF and preserves complete records on caller cancellation and broken connection', async () => {
  await withServer((req, res) => {
    res.writeHead(200, {'Content-Type': 'text/event-stream'}); res.write('data: ready\n\ndata: partial');
    if (req.url === '/broken') void delay(35).then(() => res.destroy());
  }, async url => {
    for (const path of ['/cancel', '/broken']) {
      const controller = new AbortController(); const updates: EventSnapshot[] = [];
      await assert.rejects(send(url + path, {signal: controller.signal, onEvents: snapshot => {
        updates.push(snapshot); if (path === '/cancel' && snapshot.events.length) controller.abort();
      }}), {code: path === '/cancel' ? 'cancelled' : 'connection'});
      assert.deepEqual(updates.at(-1)?.events.map(event => event.data), ['ready']);
    }
  });
});
