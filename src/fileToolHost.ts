import {createHash, randomUUID} from 'node:crypto';
import {basename, dirname, join} from 'node:path';
import {link, lstat, open, rename, unlink, type FileHandle} from 'node:fs/promises';
import type {BigIntStats} from 'node:fs';
import {FileCodec, InvalidFileEncoding, outputLimit, type FileOperation} from './tools/fileCodecs';
import type {FileToolErrorCode, FileToolProgress, FileToolSelection} from './fileToolProtocol';

/** Safe error type used to map host failures to fixed UI messages. */
export class FileToolFailure extends Error {
  constructor(readonly code: FileToolErrorCode) {super(code);}
}

/** Maximum accepted input, independent of the output budget. */
export const FILE_TOOL_MAX_BYTES = 100 * 1024 * 1024;
/** Fixed read size used to bound task memory. */
export const FILE_TOOL_CHUNK_BYTES = 64 * 1024;

interface GrantedFile extends FileToolSelection {
  readonly path: string;
  readonly identity: BigIntStats;
}

type Progress = (progress: FileToolProgress) => void;
type Consumer = (chunk: Uint8Array, final: boolean) => Promise<void>;

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function unchanged(a: BigIntStats, b: BigIntStats): boolean {
  return sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function readFailure(): never {
  throw new FileToolFailure('read');
}

async function destination(path: string): Promise<BigIntStats | undefined> {
  try {return await lstat(path, {bigint: true});} catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw new FileToolFailure('write');
  }
}

/** Host-owned grants are single-use and scoped to the lifetime of their sidebar. */
export class FileToolSession {
  private file?: GrantedFile;
  private active?: {id: string; controller: AbortController; finished: Promise<unknown>};
  private generation = 0;

  constructor(private readonly trusted: () => boolean) {}

  /** Grants only the most recent selection, keeping the identity for subsequent checks. */
  async select(path: string): Promise<FileToolSelection> {
    this.requireTrusted();
    if (this.active) throw new FileToolFailure('busy');
    const revision = ++this.generation;
    this.file = undefined;
    let identity: BigIntStats;
    try {identity = await lstat(path, {bigint: true});} catch {throw new FileToolFailure('not-found');}
    if (!identity.isFile()) throw new FileToolFailure('read');
    if (identity.size > FILE_TOOL_MAX_BYTES) throw new FileToolFailure('too-large');
    this.requireTrusted();
    if (revision !== this.generation) throw new FileToolFailure('cancelled');
    const selection = {id: randomUUID(), filename: basename(path), size: Number(identity.size)};
    this.file = {...selection, path, identity};
    return selection;
  }

  /** Resolves an authorized selection for the host save dialog. */
  selectedPath(fileId: string): string {
    this.requireTrusted();
    if (this.active) throw new FileToolFailure('busy');
    if (this.file?.id !== fileId) throw new FileToolFailure('not-found');
    return this.file.path;
  }

  /** Computes the digest without buffering the whole file. */
  startMd5(fileId: string, progress: Progress) {
    return this.start(fileId, progress, async (file, read) => {
      const hash = createHash('md5');
      await read(async chunk => {hash.update(chunk);});
      return {bytesRead: file.size, md5: hash.digest('hex')};
    });
  }

  /** Writes an exclusive sibling file and publishes only validated, closed output. */
  startConversion(fileId: string, operation: FileOperation, target: string, progress: Progress,
      confirmReplace: () => Promise<boolean>) {
    return this.start(fileId, progress, async (file, read, check) => {
      const prior = await destination(target);
      check();
      if (prior && (!prior.isFile() || sameFile(prior, file.identity))) throw new FileToolFailure('conflict');
      if (prior && !await confirmReplace()) throw new FileToolFailure('cancelled');
      check();
      const limit = outputLimit(operation, file.size);
      const temp = join(dirname(target), `.vscpost-${randomUUID()}.tmp`);
      let temporary = false;
      let bytesWritten = 0;
      try {
        const handle = await open(temp, 'wx', 0o600);
        temporary = true;
        try {
          const codec = new FileCodec(operation);
          const output = Buffer.allocUnsafe(FILE_TOOL_CHUNK_BYTES * 2 + 4);
          await read(async (chunk, final) => {
            const length = codec.write(chunk, output, final);
            if (bytesWritten + length > limit) throw new InvalidFileEncoding();
            for (let offset = 0; offset < length;) {
              check();
              const {bytesWritten: count} = await handle.write(output, offset, length - offset);
              if (!count) throw new FileToolFailure('write');
              offset += count;
              bytesWritten += count;
            }
          });
          await handle.sync();
        } finally {await handle.close();}
        const current = await destination(target);
        if (prior ? !current || !unchanged(prior, current) : current) throw new FileToolFailure('conflict');
        check();
        // New destinations must never replace a file created after the last check.
        if (prior) {await rename(temp, target); temporary = false;}
        else {
          await link(temp, target);
          // Publishing succeeded. Report cleanup separately so callers do not retry a completed save.
          temporary = false;
          try {await unlink(temp);} catch {return {bytesWritten, cleanupFailed: true};}
        }
        return {bytesWritten};
      } catch (error) {
        if (error instanceof FileToolFailure) throw error;
        throw new FileToolFailure(error instanceof InvalidFileEncoding ? 'format' : 'write');
      } finally {
        if (temporary) await unlink(temp).catch(() => {throw new FileToolFailure('write');});
      }
    });
  }

  /** Stale cancellation messages have no effect on subsequent tasks. */
  cancel(taskId: string): void {
    if (this.active?.id === taskId) this.active.controller.abort();
  }

  /** Revokes selection and waits for cancellation, including temporary file cleanup. */
  async clear(): Promise<void> {
    this.generation++;
    this.file = undefined;
    this.active?.controller.abort();
    await this.active?.finished.catch(() => undefined);
  }

  private requireTrusted(): void {
    if (!this.trusted()) throw new FileToolFailure('trust');
  }

  private start<T>(fileId: string, progress: Progress, work: (file: GrantedFile,
      read: (consume: Consumer) => Promise<void>, check: () => void) => Promise<T>) {
    this.selectedPath(fileId);
    const file = this.file;
    if (!file) throw new FileToolFailure('not-found');
    this.file = undefined;
    const taskId = randomUUID();
    const controller = new AbortController();
    const check = () => {
      if (controller.signal.aborted) throw new FileToolFailure('cancelled');
      this.requireTrusted();
    };
    const read = async (consume: Consumer) => {
      check();
      let handle: FileHandle;
      try {handle = await open(file.path, 'r');} catch {throw new FileToolFailure('not-found');}
      try {
        if (!unchanged(file.identity, await handle.stat({bigint: true}).catch(readFailure))) readFailure();
        const buffer = Buffer.allocUnsafe(FILE_TOOL_CHUNK_BYTES);
        let bytesRead = 0;
        let reported = 0;
        const report = () => progress({taskId, bytesRead, totalBytes: file.size});
        report();
        if (!file.size) await consume(buffer.subarray(0, 0), true);
        while (bytesRead < file.size) {
          check();
          const length = Math.min(buffer.length, file.size - bytesRead);
          const read = await handle.read(buffer, 0, length, bytesRead).catch(readFailure);
          if (!read.bytesRead) throw new FileToolFailure('read');
          check();
          bytesRead += read.bytesRead;
          await consume(buffer.subarray(0, read.bytesRead), bytesRead === file.size);
          if (bytesRead - reported >= 1024 * 1024 || bytesRead === file.size) {
            report();
            reported = bytesRead;
          }
        }
        // A replaced pathname can leave an open descriptor pointing at the old file.
        if (!unchanged(file.identity, await handle.stat({bigint: true}).catch(readFailure)) ||
            !unchanged(file.identity, await lstat(file.path, {bigint: true}).catch(readFailure))) readFailure();
      } finally {await handle.close().catch(readFailure);}
      check();
    };
    const result = work(file, read, check).catch((error: unknown) => {
      throw error instanceof FileToolFailure ? error : new FileToolFailure('read');
    }).finally(() => {this.active = undefined;});
    this.active = {id: taskId, controller, finished: result};
    return {taskId, result};
  }
}
