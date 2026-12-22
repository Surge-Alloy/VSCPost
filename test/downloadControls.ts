import assert from 'node:assert/strict';
import {open} from 'node:fs/promises';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {Writable} from 'node:stream';
import {pipeline} from 'node:stream/promises';

/** Real product path or a single-purpose control; no mode changes extension behavior. */
export type DownloadMode = 'product' | 'product-receive' | 'receive' | 'write' | 'direct';

/** Reject typos rather than silently measuring a different path. */
export function downloadMode(value: string | undefined): DownloadMode {
  if (value === undefined) return 'product';
  if (value === 'product' || value === 'product-receive' || value === 'receive' || value === 'write' || value === 'direct') return value;
  throw new Error('Expected VSCPOST_DOWNLOAD_MODE=product, product-receive, receive, write or direct');
}

/** HWM and queue samples refer to Node streams, not native allocation sizes. */
export class QueueProbe {
  input?: http.IncomingMessage;
  output?: Writable;
  readPeakBytes = 0;
  writePeakBytes = 0;
  drains = 0;

  /** Snapshot without consuming any bytes or changing backpressure. */
  sample(): void {
    this.readPeakBytes = Math.max(this.readPeakBytes, this.input?.readableLength ?? 0);
    this.writePeakBytes = Math.max(this.writePeakBytes, this.output?.writableLength ?? 0);
  }
}

/** Controls share the producer and byte budget but omit the product's transforms and rename. */
export async function runControl(mode: Exclude<DownloadMode, 'product' | 'product-receive'>, url: string, path: string,
    payload: () => Iterable<Buffer>, queues: QueueProbe) {
  const signal = AbortSignal.timeout(30000);
  const file = mode === 'receive' ? undefined : await open(path, 'wx');
  try {
    const writer = file?.createWriteStream();
    if (writer) {
      queues.output = writer;
      writer.on('drain', () => {queues.drains++;});
    }
    if (mode === 'write' && writer) {
      await pipeline(payload(), writer, {signal});
      return {bytes: writer.bytesWritten};
    }
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get(url, {agent: false, signal}, resolve).once('error', reject);
    });
    queues.input = response;
    assert.equal(response.statusCode, 200);
    // The two HTTP controls hash the same stream in-flight; the product path never adds a hash transform.
    const hash = createHash('sha256');
    let bytes = 0;
    response.on('data', (chunk: Buffer) => {hash.update(chunk); bytes += chunk.length;});
    await pipeline(response, writer ?? new Writable({write(_chunk, _encoding, done) {done();}}), {signal});
    assert.ok(response.complete);
    if (writer) assert.equal(writer.bytesWritten, bytes);
    return {bytes, receivedHash: hash.digest('hex')};
  } finally {
    queues.input?.destroy(); queues.output?.destroy(); await file?.close();
  }
}
