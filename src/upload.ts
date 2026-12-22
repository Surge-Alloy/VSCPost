import {basename} from 'node:path';
import {open, type FileHandle} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import type {FileSlot} from './bodySpec';
import {serializeFormBody} from './formBody';
import type {RequestDraft} from './protocol';
import {RequestError} from './requestError';

/** Holds native picker grants for the lifetime of one request tab. */
export class UploadGrants {
  private readonly paths = new Map<string, string>();
  constructor(private readonly trusted: () => boolean) {}

  /** Records only the result of a host-owned local file picker. */
  select(slot: string, path: string): FileSlot {
    if (!this.trusted()) throw new RequestError('trust');
    this.paths.set(slot, path);
    return {slot, filename: basename(path)};
  }

  /** Rechecks trust and display identity before each open. */
  async openFile(file: FileSlot): Promise<FileHandle> {
    if (!this.trusted()) throw new RequestError('trust');
    const path = this.paths.get(file.slot);
    if (!path || basename(path) !== file.filename) throw new RequestError('upload');
    try {return await open(path, 'r');} catch {throw new RequestError('upload');}
  }

  /** Revokes all grants when the tab closes. */
  clear(): void {this.paths.clear();}
}

type Segment = Buffer | {handle: FileHandle; size: number};
/** A known-length body, with bounded disk reads and explicit replay policy. */
export interface UploadBody {
  length: number;
  contentType?: string;
  hasFiles: boolean;
  chunks(): AsyncGenerator<Buffer>;
  close(): Promise<void>;
}

/** Opens every referenced file before connecting; releases partial acquisitions on failure. */
export async function prepareBody(draft: RequestDraft, signal: AbortSignal,
    openFile?: (file: FileSlot) => Promise<FileHandle>): Promise<UploadBody | undefined> {
  const payload = draft.payload;
  if (!payload && draft.body === undefined) return;
  const segments: Segment[] = [];
  const handles: FileHandle[] = [];
  let contentType: string | undefined;
  const text = (value: string) => segments.push(Buffer.from(value));
  async function addFile(file: FileSlot): Promise<void> {
    signal.throwIfAborted();
    if (!openFile) throw new RequestError('upload');
    const handle = await openFile(file);
    handles.push(handle);
    const stat = await handle.stat();
    if (!stat.isFile() || !Number.isSafeInteger(stat.size)) throw new RequestError('upload');
    segments.push({handle, size: stat.size});
  }
  const close = async () => {await Promise.all(handles.map(handle => handle.close()));};
  try {
    if (!payload) text(draft.body ?? '');
    else if (payload.kind === 'form') {
      contentType = 'application/x-www-form-urlencoded';
      text(payload.rawBody ?? serializeFormBody(payload.fields, payload.autoEncode !== false));
    } else if (payload.kind === 'file') {
      contentType = 'application/octet-stream';
      await addFile(payload.file);
    } else {
      const boundary = `VSCPost-${randomUUID()}`;
      contentType = `multipart/form-data; boundary=${boundary}`;
      // Encode quoted-string delimiters; field names and filenames already exclude controls.
      const quote = (value: string) => value.replace(/\\/g, '\\\\').replace(/"/g, '%22');
      for (const part of payload.parts) {
        text(`--${boundary}\r\nContent-Disposition: form-data; name="${quote(part.name)}"`);
        if (part.kind === 'text') text(`\r\n\r\n${part.value}`);
        else {
          text(`; filename="${quote(part.file.filename)}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
          await addFile(part.file);
        }
        text('\r\n');
      }
      text(`--${boundary}--\r\n`);
    }
    const length = segments.reduce((total, segment) => total + (Buffer.isBuffer(segment) ? segment.length : segment.size), 0);
    if (!Number.isSafeInteger(length)) throw new RequestError('upload');
    return {length, hasFiles: handles.length > 0, contentType, close, async *chunks() {
      for (const segment of segments) {
        signal.throwIfAborted();
        if (Buffer.isBuffer(segment)) {if (segment.length) yield segment; continue;}
        // Stop at the declared size if the file grows; fail if it shrinks during transmission.
        for (let offset = 0; offset < segment.size;) {
          signal.throwIfAborted();
          const buffer = Buffer.allocUnsafe(Math.min(65536, segment.size - offset));
          const {bytesRead} = await segment.handle.read(buffer, 0, buffer.length, offset);
          if (!bytesRead) throw new RequestError('upload');
          yield buffer.subarray(0, bytesRead);
          offset += bytesRead;
        }
      }
    }};
  } catch (error) {
    await close();
    throw error instanceof RequestError ? error : new RequestError('upload');
  }
}
