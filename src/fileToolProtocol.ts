import {FILE_OPERATIONS, type FileOperation} from './tools/fileCodecs';

/** A host-owned file grant exposed to one sidebar view. */
export interface FileToolSelection {
  readonly id: string;
  readonly filename: string;
  readonly size: number;
}

/** Operations supported by the file tools. */
export type FileToolClientMessage =
  | {readonly type: 'filePick'}
  | {readonly type: 'fileMd5'; readonly fileId: string}
  | {readonly type: 'fileConvert'; readonly fileId: string; readonly operation: FileOperation}
  | {readonly type: 'fileCancel'; readonly taskId: string};

/** Progress from a host-side streaming file task. */
export interface FileToolProgress {
  readonly taskId: string;
  readonly bytesRead: number;
  readonly totalBytes: number;
}

/** Messages sent from the extension host to the file-tool Webview. */
export type FileToolViewMessage =
  | {readonly type: 'fileSelected'; readonly file: FileToolSelection}
  | {readonly type: 'fileStarted'; readonly taskId: string}
  | {readonly type: 'fileProgress'; readonly progress: FileToolProgress}
  | {readonly type: 'fileCompleted'; readonly taskId: string; readonly bytesRead: number; readonly md5: string}
  | {readonly type: 'fileSaved'; readonly taskId: string; readonly bytesWritten: number; readonly cleanupFailed?: boolean}
  | {readonly type: 'fileDismissed'}
  | {readonly type: 'fileFailed'; readonly taskId?: string; readonly code: FileToolErrorCode};

/** Safe, non-path-bearing failure codes for file tasks. */
export type FileToolErrorCode = 'trust' | 'not-found' | 'too-large' | 'busy' | 'cancelled' | 'read' | 'format' | 'write' | 'conflict' | 'disabled';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Narrows untrusted Webview input before it reaches the file-task host. */
export function parseFileToolMessage(value: unknown): FileToolClientMessage | undefined {
  if (!value || typeof value !== 'object' || !('type' in value) || typeof value.type !== 'string') return;
  if (value.type === 'filePick') return {type: 'filePick'};
  if (value.type === 'fileMd5' && 'fileId' in value && typeof value.fileId === 'string' && UUID.test(value.fileId)) {
    return {type: 'fileMd5', fileId: value.fileId};
  }
  if (value.type === 'fileConvert' && 'fileId' in value && isFileToolId(value.fileId) && 'operation' in value) {
    const operation = FILE_OPERATIONS.find(entry => entry.id === value.operation);
    if (operation) return {type: 'fileConvert', fileId: value.fileId, operation: operation.id};
  }
  if (value.type === 'fileCancel' && 'taskId' in value && typeof value.taskId === 'string' && UUID.test(value.taskId)) {
    return {type: 'fileCancel', taskId: value.taskId};
  }
  return;
}

/** Validates host-generated file-task identifiers before a message is rendered. */
export function isFileToolId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/** Narrows host messages before the Webview reads task fields. */
export function isFileToolViewMessage(value: unknown): value is FileToolViewMessage {
  if (!value || typeof value !== 'object' || !('type' in value) || typeof value.type !== 'string') return false;
  if (value.type === 'fileDismissed') return true;
  if (value.type === 'fileSaved' && 'taskId' in value && 'bytesWritten' in value) {
    return (!('cleanupFailed' in value) || typeof value.cleanupFailed === 'boolean') &&
      isFileToolId(value.taskId) && typeof value.bytesWritten === 'number' && Number.isSafeInteger(value.bytesWritten) &&
      value.bytesWritten >= 0 && value.bytesWritten <= 200 * 1024 * 1024;
  }
  if (value.type === 'fileStarted' && 'taskId' in value) return isFileToolId(value.taskId);
  if (value.type === 'fileProgress' && 'progress' in value && value.progress && typeof value.progress === 'object' &&
      'taskId' in value.progress && 'bytesRead' in value.progress && 'totalBytes' in value.progress) {
    return isFileToolId(value.progress.taskId) && typeof value.progress.bytesRead === 'number' &&
      Number.isSafeInteger(value.progress.bytesRead) && typeof value.progress.totalBytes === 'number' &&
      Number.isSafeInteger(value.progress.totalBytes) && value.progress.bytesRead >= 0 &&
      value.progress.bytesRead <= value.progress.totalBytes;
  }
  if (value.type === 'fileSelected' && 'file' in value && value.file && typeof value.file === 'object' &&
      'id' in value.file && 'filename' in value.file && 'size' in value.file) {
    return isFileToolId(value.file.id) && typeof value.file.filename === 'string' && value.file.filename.length <= 255 &&
      typeof value.file.size === 'number' && Number.isSafeInteger(value.file.size) && value.file.size >= 0;
  }
  if (value.type === 'fileCompleted' && 'taskId' in value && 'bytesRead' in value && 'md5' in value) {
    return isFileToolId(value.taskId) && typeof value.bytesRead === 'number' && Number.isSafeInteger(value.bytesRead) &&
      typeof value.md5 === 'string' && /^[0-9a-f]{32}$/.test(value.md5);
  }
  if (value.type === 'fileFailed' && (!('taskId' in value) || value.taskId === undefined || isFileToolId(value.taskId)) &&
      'code' in value) {
    return value.code === 'trust' || value.code === 'not-found' || value.code === 'too-large' || value.code === 'busy' ||
      value.code === 'cancelled' || value.code === 'read' || value.code === 'format' || value.code === 'write' ||
      value.code === 'conflict' || value.code === 'disabled';
  }
  return false;
}
