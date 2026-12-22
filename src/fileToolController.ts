import * as vscode from 'vscode';
import {FileToolFailure, FileToolSession} from './fileToolHost';
import type {FileToolClientMessage, FileToolProgress, FileToolViewMessage} from './fileToolProtocol';
import {FILE_OPERATIONS} from './tools/fileCodecs';
import {toolSettings} from './toolSettings';

/** Owns VS Code dialogs and task messages for exactly one sidebar instance. */
export function fileToolController(view: vscode.Webview) {
  let disposed = false;
  let busy = false;
  const files = new FileToolSession(() => vscode.workspace.isTrusted && !disposed);
  function post(message: FileToolViewMessage): void {
    if (!disposed) void view.postMessage(message).then(undefined, () => {});
  }
  const progress = (value: FileToolProgress) => post({type: 'fileProgress', progress: value});
  function checkEnabled(id: string): void {
    if (toolSettings().disabledTools.includes(id)) throw new FileToolFailure('disabled');
  }
  async function receive(message: FileToolClientMessage): Promise<void> {
    if (message.type === 'fileCancel') {files.cancel(message.taskId); return;}
    if (disposed || busy) return;
    busy = true;
    let taskId: string | undefined;
    try {
      if (!vscode.workspace.isTrusted) throw new FileToolFailure('trust');
      if (message.type === 'filePick') {
        const picked = await vscode.window.showOpenDialog({title: '选择文件', canSelectMany: false,
          canSelectFolders: false, canSelectFiles: true});
        if (!picked?.length) return post({type: 'fileDismissed'});
        if (picked[0].scheme !== 'file') throw new FileToolFailure('read');
        post({type: 'fileSelected', file: await files.select(picked[0].fsPath)});
      } else if (message.type === 'fileMd5') {
        checkEnabled('md5');
        const task = files.startMd5(message.fileId, progress);
        taskId = task.taskId;
        post({type: 'fileStarted', taskId});
        post({type: 'fileCompleted', taskId, ...await task.result});
      } else {
        const operation = FILE_OPERATIONS.find(entry => entry.id === message.operation);
        if (!operation) throw new FileToolFailure('format');
        checkEnabled(operation.codec);
        const source = files.selectedPath(message.fileId);
        const target = await vscode.window.showSaveDialog({title: `${operation.label}，另存为`,
          defaultUri: vscode.Uri.file(source + operation.suffix)});
        if (!target) return post({type: 'fileDismissed'});
        if (target.scheme !== 'file') throw new FileToolFailure('write');
        checkEnabled(operation.codec);
        const task = files.startConversion(message.fileId, message.operation, target.fsPath, progress,
          async () => await vscode.window.showWarningMessage('确定替换已有文件？', {modal: true}, '替换') === '替换');
        taskId = task.taskId;
        post({type: 'fileStarted', taskId});
        post({type: 'fileSaved', taskId, ...await task.result});
      }
    } catch (error) {
      await files.clear();
      post({type: 'fileFailed', taskId, code: error instanceof FileToolFailure ? error.code : 'read'});
    } finally {busy = false;}
  }
  return {receive, dispose() {disposed = true; void files.clear();}};
}
