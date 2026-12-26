import {isFileToolViewMessage, type FileToolClientMessage, type FileToolSelection} from '../src/fileToolProtocol';
import {FILE_OPERATIONS, outputLimit} from '../src/tools/fileCodecs';
import {isToolPreferences} from '../src/tools/hoverPolicy';

function control<Key extends keyof HTMLElementTagNameMap>(tag: Key, id: string): HTMLElementTagNameMap[Key] {
  const element = document.getElementsByTagName(tag).namedItem(id);
  if (!element) throw new Error(`Missing file tool control ${id}`);
  return element;
}

/** Binds file-tool controls without exposing paths or file contents to the Webview. */
export function bindFileTools(host: {postMessage(message: FileToolClientMessage): void}): void {
  const pick = control('button', 'file-pick');
  const hash = control('button', 'file-md5');
  const cancel = control('button', 'file-cancel');
  const status = control('p', 'file-status');
  const progress = control('progress', 'file-progress');
  const name = control('strong', 'file-name');
  const size = control('span', 'file-size');
  const result = control('textarea', 'file-result');
  const digest = control('label', 'file-digest');
  const operations = control('div', 'file-operations');
  const summary = control('small', 'file-summary');
  const tabBadge = control('span', 'file-tab-badge');
  let selected: FileToolSelection | undefined;
  let taskId: string | undefined;
  let busy = false;
  let disabled: readonly string[] = [];
  const bytes = (count: number) => `${count.toLocaleString()} B`;
  function updateSummary(): void {
    const file = selected ? `${selected.filename} (${bytes(selected.size)})` : '';
    const currentStatus = status.textContent || '';
    summary.textContent = busy && file && currentStatus ? `${file} - ${currentStatus}` :
      file || currentStatus || '未选择文件';

    if (busy && taskId) {
      const pct = progress.max > 0 ? Math.min(100, Math.floor((progress.value / progress.max) * 100)) : 0;
      tabBadge.textContent = progress.value > 0 ? `${pct}%` : '…';
      tabBadge.dataset.state = 'running';
      tabBadge.title = summary.textContent;
      tabBadge.hidden = false;
    } else if (busy) {
      tabBadge.textContent = '…';
      tabBadge.dataset.state = 'running';
      tabBadge.title = '等待选择文件…';
      tabBadge.hidden = false;
    } else if (selected) {
      tabBadge.textContent = '•';
      tabBadge.dataset.state = 'ready';
      tabBadge.title = file;
      tabBadge.hidden = false;
    } else if (currentStatus.startsWith('完成') || currentStatus.startsWith('已保存')) {
      tabBadge.textContent = '✓';
      tabBadge.dataset.state = 'done';
      tabBadge.title = currentStatus;
      tabBadge.hidden = false;
    } else if (currentStatus) {
      tabBadge.textContent = '!';
      tabBadge.dataset.state = 'warn';
      tabBadge.title = currentStatus;
      tabBadge.hidden = false;
    } else {
      tabBadge.textContent = '';
      tabBadge.removeAttribute('data-state');
      tabBadge.title = '';
      tabBadge.hidden = true;
    }
  }
  const buttons = FILE_OPERATIONS.map(operation => {
    const button = document.createElement('button');
    button.id = `file-${operation.id}`;
    button.onclick = () => {
      if (selected) start({type: 'fileConvert', fileId: selected.id, operation: operation.id});
    };
    operations.append(button);
    return {button, operation};
  });
  function refresh(): void {
    pick.disabled = busy;
    hash.hidden = disabled.includes('md5');
    hash.disabled = busy || !selected;
    cancel.hidden = !taskId;
    name.textContent = selected?.filename ?? '未选择文件';
    size.textContent = selected ? bytes(selected.size) : '';
    updateSummary();
    digest.hidden = !result.value;
    for (const {button, operation} of buttons) {
      button.disabled = busy || !selected;
      button.hidden = disabled.includes(operation.codec);
      const limit = selected ? outputLimit(operation.id, selected.size) : 0;
      button.textContent = selected ? `${operation.label}… (≤ ${bytes(limit)})` : `${operation.label}…`;
    }
  }
  function start(message: FileToolClientMessage): void {
    if (busy) return;
    busy = true;
    refresh();
    host.postMessage(message);
  }
  pick.onclick = () => start({type: 'filePick'});
  hash.onclick = () => {if (selected) start({type: 'fileMd5', fileId: selected.id});};
  cancel.onclick = () => {if (taskId) host.postMessage({type: 'fileCancel', taskId});};
  window.addEventListener('message', (event: MessageEvent<unknown>) => {
    const message = event.data;
    if (isToolPreferences(message)) {disabled = message.disabledTools; refresh(); return;}
    if (!isFileToolViewMessage(message)) return;
    if (message.type === 'fileProgress') {
      if (taskId === message.progress.taskId) {
        progress.value = message.progress.bytesRead;
        status.textContent = `读取 ${bytes(message.progress.bytesRead)} / ${bytes(message.progress.totalBytes)}`;
        updateSummary();
      }
      return;
    }
    if (message.type === 'fileStarted') {
      taskId = message.taskId;
      progress.max = selected?.size || 1;
      progress.value = 0;
      result.value = '';
      status.textContent = '正在处理…';
    } else {
      if ('taskId' in message && message.taskId !== taskId) return;
      busy = false;
      taskId = undefined;
      if (message.type === 'fileSelected') {
        selected = message.file;
        progress.value = 0;
        result.value = '';
        status.textContent = '文件已选择。';
      } else if (message.type !== 'fileDismissed') {
        selected = undefined;
        if (message.type === 'fileFailed') {
          progress.value = 0;
          result.value = '';
          status.textContent = {
            trust: '工作区未受信任。', 'not-found': '文件不可用，请重新选择。', 'too-large': '文件超过 100 MiB。',
            busy: '已有任务正在运行。', cancelled: '任务已取消。', read: '文件无法读取或已变化。',
            format: '编码格式无效或不完整，未保存。', write: '写入失败，请检查目录权限和磁盘空间。',
            conflict: '目标与输入相同或已变化，请另选文件。', disabled: '该工具已禁用。',
          }[message.code];
        } else {
          progress.value = progress.max;
          if (message.type === 'fileCompleted') {
            result.value = message.md5;
            status.textContent = `完成，已读取 ${bytes(message.bytesRead)}。`;
          } else {
            status.textContent = `已保存 ${bytes(message.bytesWritten)}。` +
              (message.cleanupFailed ? '目标目录的临时文件未能清理。' : '');
          }
        }
      }
    }
    refresh();
  });
  refresh();
}
