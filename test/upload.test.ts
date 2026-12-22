import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {createServer} from 'node:http';
import {mkdtemp, writeFile, unlink, rmdir, type FileHandle} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {executeRequest, type ExecutionOptions} from '../src/transport';
import {UploadGrants} from '../src/upload';
import type {StructuredBody} from '../src/bodySpec';
import {resolveVariables} from '../src/preparation';
import {parseDraft, type RequestDraft} from '../src/protocol';

let url = '';
let dir = '';
const received: {data: Buffer; type?: string; length?: string; method?: string}[] = [];
let stalled: (() => void) | undefined;
const server = createServer((req, res) => {
  if (req.url === '/stall') {req.pause(); stalled?.(); return;}
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    received.push({data: Buffer.concat(chunks), type: req.headers['content-type'], length: req.headers['content-length'], method: req.method});
    if (req.url === '/307' || req.url === '/303') res.writeHead(Number(req.url.slice(1)), {Location: '/done'});
    res.end('ok');
  });
});
const grants = new UploadGrants(() => true);
const bytes = Buffer.from([0, 255, 13, 10, 128, 42]);
const binaryName = '中文.bin';
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vscpost-upload-'));
  await writeFile(join(dir, binaryName), bytes);
  await writeFile(join(dir, 'empty'), '');
  await writeFile(join(dir, 'large'), Buffer.alloc(16 * 1024 * 1024));
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const address = server.address(); assert.ok(address && typeof address === 'object'); url = `http://127.0.0.1:${address.port}`;
});
after(async () => {
  server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()));
  for (const name of [binaryName, 'empty', 'large']) await unlink(join(dir, name));
  await rmdir(dir);
});
const draft = (payload: StructuredBody, path = '/echo'): RequestDraft => ({method: 'POST', url: url + path, headers: [], query: [], payload});
const options = (): ExecutionOptions => ({timeoutMs: 5000, previewBytes: 64, maxResponseBytes: 1024, followRedirects: true,
  maxRedirects: 3, signal: new AbortController().signal, openUpload: file => grants.openFile(file)});
const select = (name: string) => grants.select(randomUUID(), join(dir, name));

test('form preserves duplicate order, Unicode and variable expansion over a 307', async () => {
  const template = draft({kind: 'form', fields: [['q', '{{v}}'], ['q', '+ &'], ['empty', '']]}, '/307');
  const ready = resolveVariables({...template, environment: 'test'}, new Map([['test', new Map([['v', '中文']])]]));
  const result = await executeRequest(ready, options()); assert.equal(result.redirects, 1);
  for (const entry of received.slice(-2)) {
    assert.equal(entry.data.toString(), 'q=%E4%B8%AD%E6%96%87&q=%2B+%26&empty=');
    assert.equal(entry.type, 'application/x-www-form-urlencoded'); assert.equal(Number(entry.length), entry.data.length);
  }
  assert.throws(() => resolveVariables(template, new Map()), /表单第 1 行/);
});

test('literal form mode sends the previewed UTF-8 bytes without URL encoding', async () => {
  const fields: [string, string][] = [['q', 'a%20b+c'], ['q', '中文'], ['empty', '']];
  await executeRequest(draft({kind: 'form', fields, autoEncode: false}), options());
  const entry = received.at(-1); assert.ok(entry);
  assert.deepEqual(entry.data, Buffer.from('q=a%20b+c&q=中文&empty=', 'utf8'));
  assert.equal(entry.type, 'application/x-www-form-urlencoded');
  await executeRequest(draft({kind: 'form', fields, autoEncode: false, rawBody: 'q=a&b=%GG'}), options());
  assert.deepEqual(received.at(-1)?.data, Buffer.from('q=a&b=%GG', 'utf8'));
});

test('multipart preserves text, repeated names, quoted names, empty file and exact binary bytes', async () => {
  const request = draft({kind: 'multipart', parts: [
    {kind: 'text', name: 'field', value: '你好'}, {kind: 'file', name: 'field', file: select('empty')},
    {kind: 'file', name: 'a"b', file: select(binaryName)}]});
  await executeRequest(request, options());
  const entry = received.at(-1); assert.ok(entry?.type);
  const boundary = /^multipart\/form-data; boundary=(.+)$/.exec(entry.type)?.[1]; assert.ok(boundary);
  const expected = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="field"\r\n\r\n你好\r\n--${boundary}\r\nContent-Disposition: form-data; name="field"; filename="empty"\r\nContent-Type: application/octet-stream\r\n\r\n\r\n--${boundary}\r\nContent-Disposition: form-data; name="a%22b"; filename="中文.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  assert.deepEqual(entry.data, expected); assert.equal(Number(entry.length), expected.length);
});

test('raw and zero-length files retain bytes; file replay is blocked; 303 clears entity headers', async () => {
  for (const [name, expected] of [[binaryName, bytes], ['empty', Buffer.alloc(0)]] as const) {
    const body = {kind: 'file', file: select(name)} as const;
    await executeRequest(draft(body), options()); assert.deepEqual(received.at(-1)?.data, expected);
    await assert.rejects(executeRequest(draft(body, '/307'), options()), {code: 'uploadReplay'});
    await executeRequest(draft(body, '/303'), options());
    assert.equal(received.at(-1)?.method, 'GET'); assert.equal(received.at(-1)?.type, undefined);
  }
});

test('refuses stale, forged, untrusted and conflicting upload drafts before network access', async () => {
  let trusted = true;
  const tab = new UploadGrants(() => trusted);
  const file = tab.select(randomUUID(), join(dir, binaryName));
  const send = () => executeRequest(draft({kind: 'file', file}), {...options(), openUpload: ref => tab.openFile(ref)});
  const before = received.length;
  trusted = false;
  assert.throws(() => tab.select(randomUUID(), dir), {code: 'trust'});
  await assert.rejects(send(), {code: 'trust'});
  trusted = true;
  await assert.rejects(tab.openFile({...file, filename: 'other'}), {code: 'upload'});
  tab.clear(); await assert.rejects(send(), {code: 'upload'});
  assert.equal(parseDraft({...draft({kind: 'file', file}), body: 'x'}), undefined);
  assert.equal(parseDraft(draft({kind: 'file', file: {...file, slot: dir}})), undefined);
  await assert.rejects(executeRequest({...draft({kind: 'multipart', parts: []}), headers: [['Content-Type', 'text/plain']]}, options()), {code: 'uploadType'});
  assert.equal(received.length, before);
});

test('cancelling a backpressured upload closes its actual disk handle', async () => {
  const controller = new AbortController(); let handle: FileHandle | undefined;
  const waiting = new Promise<void>(done => {stalled = done;});
  const result = executeRequest(draft({kind: 'file', file: select('large')}, '/stall'), {...options(), signal: controller.signal,
    openUpload: async file => {handle = await grants.openFile(file); return handle;}});
  const rejected = assert.rejects(result, {code: 'cancelled'});
  await waiting; controller.abort(); await rejected; assert.ok(handle); assert.equal(handle.fd, -1);
});
