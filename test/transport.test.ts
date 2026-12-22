import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { executeRequest, type ExecutionOptions } from '../src/transport';
import {authorize, resolveVariables, parseEnvironments, credentialOrigin, maskPreview} from '../src/preparation';
import type {AuthSpec} from '../src/authSpec';
import type { RequestDraft } from '../src/protocol';

const binary = Buffer.from([0, 1, 255, 42]);
let base: string;
let tlsBase: string;
let other: string;
const otherServer = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ headers: req.headers, method: req.method }));
});
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  switch (url.pathname) {
    case '/auth': res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({host: req.headers.host, auth: req.headers.authorization, key: req.headers['x-key'], query: url.searchParams.get('api_key')})); break;
    case '/method': res.setHeader('X-Observed-Method', req.method ?? ''); res.end(); break;
    case '/json': {
      const body: Buffer[] = [];
      for await (const chunk of req) body.push(chunk);
      res.writeHead(201, [['Content-Type', 'application/json'], ['X-Duplicate', 'first'], ['X-Duplicate', 'second']]);
      res.end(JSON.stringify({ path: req.url, header: req.headers['x-test'], method: req.method, body: Buffer.concat(body).toString() }));
      break;
    }
    case '/gzip':
      res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Type': 'text/plain' }).end(gzipSync('中文'.repeat(100)));
      break;
    case '/stack':
      res.writeHead(200, { 'Content-Encoding': 'gzip, br', 'Content-Type': 'text/plain' }).end(brotliCompressSync(gzipSync('stack')));
      break;
    case '/broken':
      res.writeHead(200, { 'Content-Encoding': 'br' }).end('not a valid brotli stream');
      break;
    case '/binary':
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(binary);
      break;
    case '/redirect':
    case '/loop':
    case '/other':
    case '/other303':
      res.writeHead(url.pathname === '/other303' ? 303 : 307, { Location:
        url.pathname === '/redirect' ? '/json' : url.pathname === '/loop' ? '/loop' : other }).end();
      break;
    case '/not-modified':
      res.writeHead(304, { 'Content-Encoding': 'gzip' }).end();
      break;
    case '/empty':
      res.sendDate = false;
      res.writeHead(502, {'Content-Length': '0', Connection: 'close'}).end();
      break;
    case '/disconnect': req.socket.destroy(); break;
    case '/stall':
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('partial');
      break;
    case '/large':
      res.end(Buffer.alloc(512));
      break;
    default:
      res.end('ok');
  }
});
const tlsServer = https.createServer({ key: readFileSync('test/fixtures/loopback-key.pem'), cert: readFileSync('test/fixtures/loopback-cert.pem') }, (req, res) => {
  if (req.url === '/downgrade') res.writeHead(302, { Location: base }).end();
  else res.end('secure');
});

async function listen(server: http.Server | https.Server, host: string): Promise<number> {
  server.listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

before(async () => {
  base = `http://127.0.0.1:${await listen(server, '127.0.0.1')}`;
  other = `http://127.0.0.1:${await listen(otherServer, '127.0.0.1')}`;
  tlsBase = `https://localhost:${await listen(tlsServer, '127.0.0.1')}`;
});
after(async () => {
  await Promise.all([server, otherServer, tlsServer].map(s => new Promise<void>(resolve => {
    s.close(() => resolve());
    s.closeAllConnections();
  })));
});

const request = (path: string, draft: Partial<RequestDraft> = {}, options: Partial<ExecutionOptions> = {}) => executeRequest({
  url: `${base}${path}`, method: 'GET', query: [], headers: [], ...draft
}, { signal: new AbortController().signal, timeoutMs: 3000, maxRedirects: 5, followRedirects: true,
  maxResponseBytes: 256 * 1024 * 1024, previewBytes: 1024 * 1024, ...options });
const text = (result: Awaited<ReturnType<typeof request>>) => {
  assert.equal(result.preview.kind, 'text');
  return result.preview.text;
};

test('sends UTF-8 text with ordered repeated query and headers; retains raw response headers', async () => {
  const result = await request('/json?raw=%20#ignore', {
    method: 'POST', query: [['q', 'one'], ['q', 'two words']], headers: [['X-Test', 'one'], ['X-Test', 'two']], body: '中文'
  });
  assert.equal(result.status, 201);
  assert.equal(result.protocol, 'HTTP/1.1');
  assert.deepEqual(JSON.parse(text(result)), { path: '/json?raw=%20&q=one&q=two+words', header: 'one, two', method: 'POST', body: '中文' });
  assert.deepEqual(result.headers.filter(([key]) => key === 'X-Duplicate'), [['X-Duplicate', 'first'], ['X-Duplicate', 'second']]);
});

test('version 2 sends an edited canonical query exactly once', async () => {
  const result = await request('/json?a=1&a=3&empty=', {version: 2, method: 'GET'});
  assert.deepEqual(JSON.parse(text(result)), {path: '/json?a=1&a=3&empty=', method: 'GET', body: ''});
});

test('502 with zero bytes preserves status and headers; disabled previews are not truncated', async () => {
  const empty = await request('/empty');
  assert.equal(empty.status, 502);
  assert.equal(empty.headers.length, 2);
  assert.equal(empty.wireBytes, 0);
  assert.equal(empty.decodedBytes, 0);
  assert.equal(text(empty), '');
  const disabled = await request('/json', {}, {previewBytes: 0});
  assert.equal(disabled.preview.kind, 'disabled');
  assert.ok(disabled.decodedBytes > 0);
  assert.equal(disabled.truncated, false);
});

test('both modes keep TLS checks, repeated fields and POST data across a same-origin redirect', async () => {
  for (const proxyMode of ['direct', 'inherit'] as const) {
    const result = await request('/redirect', {
      method: 'POST', body: '示例', headers: [['X-Test', 'one'], ['X-Test', 'two']]
    }, {proxyMode});
    assert.deepEqual(JSON.parse(text(result)), {path: '/json', method: 'POST', header: 'one, two', body: '示例'});
    assert.equal(text(await request('', {url: tlsBase}, {proxyMode})), 'secure');
    await assert.rejects(request('', {url: tlsBase.replace('localhost', '127.0.0.1')}, {proxyMode}), {code: 'tls'});
  }
});

test('a disconnect before headers is distinct from failure after HTTP status', async () => {
  await assert.rejects(request('/disconnect'), {code: 'connection', receivedStatus: undefined});
  await assert.rejects(request('/broken'), {code: 'encoding', receivedStatus: 200});
  await assert.rejects(request('/large', {}, {maxResponseBytes: 100}), {code: 'responseLimit', receivedStatus: 200});
});

test('B1 begins history only once for redirects and never for failed upload preflight', async () => {
  let count = 0;
  const onDispatch = () => {count++;};
  await assert.rejects(request('/json', {payload: {kind: 'file', file: {
    slot: 'aaaa0000-aaaa-aaaa-aaaa-aaaaaaaaaaaa', filename: 'fixture.txt'
  }}}, {onDispatch}), {code: 'upload'});
  assert.equal(count, 0);
  await request('/redirect', {}, {onDispatch});
  assert.equal(count, 1);
});

test('supports GET bodies without implicit transfer encoding', async () => {
  assert.equal(JSON.parse(text(await request('/json', { body: 'example' }))).body, 'example');
});

test('decodes gzip, tracks separate byte sizes, and previews only complete UTF-8 characters', async () => {
  const result = await request('/gzip', {}, { previewBytes: 4 });
  assert.equal(text(result), '中');
  assert.equal(result.decodedBytes, 600);
  assert.ok(result.wireBytes < result.decodedBytes);
  assert.equal(result.truncated, true);
});

test('handles stacked compression and categorizes invalid compressed data', async () => {
  assert.equal(text(await request('/stack')), 'stack');
  await assert.rejects(request('/broken'), { code: 'encoding' });
});

test('bodyless responses do not try to decompress; preview can be disabled', async () => {
  assert.equal(text(await request('/not-modified')), '');
  assert.deepEqual((await request('/json', {}, { previewBytes: 0 })).preview, { kind: 'disabled' });
});

test('enforces independent wire and inflated-byte limits', async () => {
  await assert.rejects(request('/large', {}, { maxResponseBytes: 128 }), { code: 'responseLimit' });
  await assert.rejects(request('/gzip', {}, { maxResponseBytes: 128 }), { code: 'responseLimit' });
});

test('returns original redirect if disabled; enforces hop count; retains same-origin 307 text body', async () => {
  assert.equal((await request('/redirect', {}, { followRedirects: false })).status, 307);
  assert.equal((await request('/redirect', {}, { maxRedirects: 0 })).status, 307);
  await assert.rejects(request('/loop', {}, { maxRedirects: 2 }), { code: 'redirect' });
  const result = await request('/redirect', { method: 'POST', body: 'follow' });
  assert.equal(result.redirects, 1);
  assert.equal(JSON.parse(text(result)).body, 'follow');
});

test('strips all custom headers on cross-origin redirects and refuses forwarding a retained body', async () => {
  const headers: RequestDraft['headers'] = [['Authorization', 'Bearer fixture'], ['Cookie', 'id=fixture'], ['X-Secret', 'fixture']];
  const result = JSON.parse(text(await request('/other303', { method: 'POST', headers, body: 'private' })));
  assert.equal(result.method, 'GET');
  for (const name of ['authorization', 'cookie', 'x-secret']) assert.equal(result.headers[name], undefined);
  await assert.rejects(request('/other', { method: 'POST', body: 'private' }), { code: 'crossOriginBody' });
});

test('validates TLS certificates and prevents HTTPS downgrade', async () => {
  assert.equal(text(await request('', { url: tlsBase })), 'secure');
  await assert.rejects(request('', { url: tlsBase.replace('localhost', '127.0.0.1') }), { code: 'tls' });
  await assert.rejects(request('', { url: `${tlsBase}/downgrade` }), { code: 'downgrade' });
});

test('rejects unsupported URLs and user information', async () => {
  for (const url of ['ftp://localhost/', 'file:///temp', 'http://user:pass@localhost/', 'http:localhost', 'http://localhost/a\nb']) {
    await assert.rejects(request('', { url }), { code: 'invalid' });
  }
});

test('timeout and caller cancellation interrupt a stalled response', async () => {
  await assert.rejects(request('/stall', {}, { timeoutMs: 100 }), { code: 'timeout' });
  const controller = new AbortController();
  let cancelTimer: NodeJS.Timeout | undefined;
  const reception = new Promise<void>(resolve => server.once('request', () => resolve()));
  const pending = request('/stall', {}, { signal: controller.signal });
  try {
    await reception;
    cancelTimer = setTimeout(() => controller.abort(), 25);
    await assert.rejects(pending, { code: 'cancelled' });
  } finally { clearTimeout(cancelTimer); }
});

test('streams a decoded download, keeps binary out of previews, and cleans up incomplete downloads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vscpost-test-'));
  const path = join(dir, 'response.bin');
  try {
    const received: Array<[number, number]> = [];
    const saved = await request('/binary', {}, { downloadPath: path,
      onDecodedChunk: (bytes, chunkCount) => received.push([bytes, chunkCount]) });
    assert.equal(saved.saved, true);
    assert.equal(saved.preview.kind, 'binary');
    assert.deepEqual(await readFile(path), binary);
    assert.ok(received.length > 0);
    assert.equal(received.at(-1)?.[0], binary.length);
    assert.equal(received.at(-1)?.[1], received.length);
    const destination = join(dir, 'text.txt');
    await request('/gzip', {}, { previewBytes: 16, downloadPath: destination });
    assert.equal(await readFile(destination, 'utf8'), '中文'.repeat(100));
    await writeFile(path, 'previous');
    await assert.rejects(request('/stall', {}, { timeoutMs: 100, downloadPath: path }), { code: 'timeout' });
    assert.equal(await readFile(path, 'utf8'), 'previous');
    assert.deepEqual((await readdir(dir)).sort(), ['response.bin', 'text.txt']);
  } finally {
    for (const file of await readdir(dir)) await unlink(join(dir, file));
    await rmdir(dir);
  }
});

test('loopback receives each standard request method and a WebDAV verb', async () => {
  for (const method of ['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS','TRACE','PROPFIND']) {
    const result = await request('/method', {method});
    assert.deepEqual(result.headers.find(([name]) => name.toLowerCase() === 'x-observed-method'), ['X-Observed-Method', method]);
  }
});


test('two environments route one template to different loopback origins and preserve the saved draft', async () => {
  const profiles = parseEnvironments({schemaVersion: 1, profiles: {dev: {root: base}, qa: {root: other}}});
  const template: RequestDraft = {method: 'GET', url: '{{root}}/auth', headers: [], query: []};
  for (const env of ['dev', 'qa']) {
    const wire = resolveVariables({...template, environment: env}, profiles);
    const response = await request('', wire);
    const data: unknown = JSON.parse(text(response));
    assert.ok(data && typeof data === 'object');
    if (env === 'qa') assert.ok('headers' in data && typeof data.headers === 'object' && data.headers && 'host' in data.headers && data.headers.host === new URL(other).host);
    else assert.ok('host' in data && data.host === new URL(base).host);
  }
  assert.equal(template.url, '{{root}}/auth');
});

test('Basic, Bearer, header and query API keys arrive on the wire and literal echoes are masked', async () => {
  const modes: AuthSpec[] = [{kind: 'basic', ref: 'test', user: 'reader'}, {kind: 'bearer', ref: 'test'},
    {kind: 'apiKey', placement: 'header', key: 'X-Key', ref: 'test'}, {kind: 'apiKey', placement: 'query', key: 'api_key', ref: 'test'}];
  const secret = 'sample+123';
  for (const auth of modes) {
    const {wire, masks} = authorize({url: `${base}/auth`, method: 'GET', headers: [], query: [], auth}, secret);
    const result = await request('', wire, {authenticated: true});
    const observed: unknown = JSON.parse(text(result));
    assert.ok(observed && typeof observed === 'object');
    if (auth.kind === 'basic') assert.ok('auth' in observed && observed.auth === `Basic ${Buffer.from(`reader:${secret}`).toString('base64')}`);
    else if (auth.kind === 'bearer') assert.ok('auth' in observed && observed.auth === `Bearer ${secret}`);
    else if (auth.placement === 'header') assert.ok('key' in observed && observed.key === secret);
    else assert.ok('query' in observed && observed.query === secret);
    const masked = text(maskPreview(result, masks));
    assert.ok(masked.includes('•••') && masks.every(mask => !masked.includes(mask)));
  }
  await assert.rejects(request('/other', {}, {authenticated: true}), {code: 'authRedirect'});
});

test('preflight rejects missing references and collisions, resolves once, and bounds expansion', () => {
  const profiles = parseEnvironments({schemaVersion: 1, profiles: {dev: {root: base, nested: '{{root}}', big: 'a'.repeat(16384)}}});
  const draft: RequestDraft = {url: '{{root}}', method: 'POST', headers: [], query: [], environment: 'dev'};
  assert.throws(() => resolveVariables({...draft, query: [['x', '{{missing}}']]}, profiles), /Query 第 1 行.*missing/);
  assert.throws(() => resolveVariables({...draft, environment: 'deleted'}, profiles), /环境已移除/);
  assert.throws(() => resolveVariables({...draft, url: '{{big}}{{big}}'}, profiles), /大小上限/);
  assert.equal(resolveVariables({...draft, body: '{{nested}}'}, profiles).body, '{{root}}');
  const api: AuthSpec = {kind: 'apiKey', ref: 'key', key: 'q', placement: 'query'};
  assert.throws(() => authorize({...draft, url: `${base}?q=other`, auth: api}, 'key'), /重复/);
  assert.throws(() => authorize({...draft, auth: api}, undefined), /尚未设置/);
  assert.throws(() => authorize({...draft, auth: {kind: 'bearer', ref: 'test'}, headers: [['authorization','existing']]}, 'key'), /重复/);
  assert.throws(() => credentialOrigin('http://user:password@localhost'), /内嵌凭据/);
});
