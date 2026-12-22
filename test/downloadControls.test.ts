import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile, readdir, rm} from 'node:fs/promises';
import http from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {downloadMode, QueueProbe, runControl} from './downloadControls';

test('diagnostics default to the real transport and reject unrecognized paths', () => {
  assert.equal(downloadMode(undefined), 'product');
  for (const mode of ['product', 'receive', 'write', 'direct', 'product-receive']) assert.equal(downloadMode(mode), mode);
  assert.throws(() => downloadMode('other'));
});

test('controls distinguish received bytes from persisted bytes and never overwrite a target', async () => {
  const block = Buffer.alloc(16384, 0x5a);
  const digest = createHash('sha256').update(block).digest('hex');
  const dir = await mkdtemp(join(tmpdir(), 'vscpost-io-test-'));
  let requests = 0;
  const server = http.createServer((_request, response) => {requests++; response.end(block);});
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); assert.ok(address && typeof address === 'object');
    const url = `http://127.0.0.1:${address.port}`;
    for (const mode of ['receive', 'write', 'direct'] as const) {
      const file = join(dir, mode);
      const result = await runControl(mode, url, file, () => [block], new QueueProbe());
      assert.equal(result.bytes, block.length);
      if (mode !== 'write') assert.equal(result.receivedHash, digest);
      if (mode === 'receive') assert.deepEqual(await readdir(dir), []);
      else {
        assert.deepEqual(await readFile(file), block);
        await assert.rejects(runControl(mode, url, file, () => [], new QueueProbe()), {code: 'EEXIST'});
        assert.deepEqual(await readFile(file), block);
      }
    }
    assert.equal(requests, 2);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve())); await rm(dir, {recursive: true, force: true});
  }
});
