import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {downloadMode, QueueProbe, runControl} from './downloadControls';
import { executeRequest } from '../src/transport';

const MIB = 1024 * 1024;
const BLOCK = Buffer.alloc(64 * 1024, 0x5a);
const DEFAULT_DOWNLOAD_MIB = 100;
function downloadMiB(): number {
  const value = Number(process.env.VSCPOST_DOWNLOAD_MIB ?? DEFAULT_DOWNLOAD_MIB);
  if (!Number.isInteger(value) || value < 1 || value > 256) throw new Error('VSCPOST_DOWNLOAD_MIB must be an integer from 1 to 256');
  return value;
}
function* payload(sizeMiB: number) { for (let index = 0; index < sizeMiB * MIB / BLOCK.length; index++) yield BLOCK; }

async function serve() {
  const sizeMiB = downloadMiB();
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': sizeMiB * MIB });
    void pipeline(payload(sizeMiB), res).catch(() => {});
  });
  process.once('disconnect', () => { server.close(); server.closeAllConnections(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  process.send?.(address.port);
}

/** Measures one path per fresh process. Idle and file verification are outside the transfer peak. */
export async function measureDownload(serverEntry = __filename) {
  const sizeMiB = downloadMiB();
  const mode = downloadMode(process.env.VSCPOST_DOWNLOAD_MODE);
  const product = mode === 'product' || mode === 'product-receive';
  const writesFile = mode !== 'receive' && mode !== 'product-receive';
  const dir = await mkdtemp(join(tmpdir(), 'vscpost-bench-'));
  const target = join(dir, 'download.bin');
  const child = fork(serverEntry, ['--serve'], {execArgv: [], execPath: process.env.VSCPOST_TEST_NODE || process.execPath});
  try {
    const port = await new Promise<number>((resolve, reject) => {
      const startup = setTimeout(() => reject(new Error('Benchmark server startup timed out')), 5000);
      child.once('message', value => { clearTimeout(startup); resolve(Number(value)); });
      child.once('exit', () => { clearTimeout(startup); reject(new Error('Benchmark server exited')); });
      child.once('error', error => { clearTimeout(startup); reject(error); });
    });
    const initial = process.memoryUsage();
    const peaks = {rss: initial.rss, heapUsed: initial.heapUsed, arrayBuffers: initial.arrayBuffers, external: initial.external};
    const keys = ['rss', 'heapUsed', 'arrayBuffers', 'external'] as const;
    const queues = new QueueProbe();
    const milestones: Array<{downloadedBytes: number; chunkCount: number; rssMiB: number; externalMiB: number}> = [];
    let nextMilestone = 25 * MIB;
    let decodedChunks = 0;
    let observations = 0;
    function sample(): void {
      queues.sample(); observations++;
      const usage = process.memoryUsage();
      for (const key of keys) peaks[key] = Math.max(peaks[key], usage[key]);
    }
    const sampler = setInterval(sample, 5);
    const previewBytes = process.env.VSCPOST_NO_PREVIEW === '1' ? 0 : MIB;
    const url = `http://127.0.0.1:${port}`;
    const start = performance.now();
    let durationMs: number;
    let receivedHash: string | undefined;
    try {
      if (product) {
        const response = await executeRequest({method: 'GET', url, query: [], headers: []}, {
          signal: new AbortController().signal, timeoutMs: 30000, followRedirects: true, maxRedirects: 5,
          previewBytes, maxResponseBytes: 256 * MIB, downloadPath: writesFile ? target : undefined,
          onDecodedChunk: (bytes, chunkCount) => {
            decodedChunks = chunkCount;
            while (bytes >= nextMilestone) {
              const usage = process.memoryUsage();
              milestones.push({downloadedBytes: nextMilestone, chunkCount, rssMiB: Number(((usage.rss - initial.rss) / MIB).toFixed(2)), externalMiB: Number(((usage.external - initial.external) / MIB).toFixed(2))});
              nextMilestone += 25 * MIB;
            }
          }
        });
        assert.equal(response.decodedBytes, sizeMiB * MIB); assert.equal(response.saved, writesFile); assert.ok(response.truncated);
        assert.equal(response.wireBytes, sizeMiB * MIB);
        durationMs = response.durationMs;
      } else {
        const result = await runControl(mode, url, target, () => payload(sizeMiB), queues);
        durationMs = Math.round(performance.now() - start);
        assert.equal(result.bytes, sizeMiB * MIB); receivedHash = result.receivedHash;
      }
      sample();
    } finally { clearInterval(sampler); }
    const delta = (usage: NodeJS.MemoryUsage) => Object.fromEntries(keys.map(key => [key, Number(((usage[key] - initial[key]) / MIB).toFixed(2))]));
    const atEnd = delta(process.memoryUsage());
    await delay(1000);
    const afterIdle = delta(process.memoryUsage());
    const expected = createHash('sha256');
    for (const chunk of payload(sizeMiB)) expected.update(chunk);
    const expectedHash = expected.digest('hex');
    let hash = receivedHash;
    if (receivedHash) assert.equal(receivedHash, expectedHash);
    if (writesFile) {
      const actual = createHash('sha256');
      for await (const chunk of createReadStream(target)) actual.update(chunk);
      hash = actual.digest('hex');
    }
    // The unmodified product discard path exposes only byte counts. Do not invent a digest.
    if (mode !== 'product-receive') assert.equal(hash, expectedHash);
    return {node: process.versions.node, platform: process.platform, downloadedMiB: sizeMiB, mode,
      processKind: process.versions.electron ? 'extensionHost' : 'node', previewBytes: product ? previewBytes : 0,
      observations, atEnd, afterIdle, milestones: product ? milestones : [], decodedChunks: product ? decodedChunks : null,
      queues: product ? null : {
        readPeakBytes: queues.input ? queues.readPeakBytes : null, writePeakBytes: queues.output ? queues.writePeakBytes : null,
        fileDrains: queues.output ? queues.drains : null,
        readHwm: queues.input?.readableHighWaterMark, writeHwm: queues.output?.writableHighWaterMark},
      peakDeltaMiB: Object.fromEntries(keys.map(key => [key, Number(((peaks[key] - initial[key]) / MIB).toFixed(2))])),
      durationMs, processRssDeltaMiB: Number(((peaks.rss - initial.rss) / MIB).toFixed(2)), sha256: hash ?? null };
  } finally {
    if (child.connected) child.disconnect();
    await unlink(target).catch(() => {});
    await rmdir(dir);
  }
}
if (require.main === module && /(?:^|[\\/])bench\.cjs$/.test(__filename)) void (process.argv.includes('--serve') ? serve() : measureDownload().then(result => console.log(JSON.stringify(result)))).catch(error => {
  console.error(error);
  if (process.connected) process.disconnect?.();
  process.exitCode = 1;
});
