import './capture.css';
import type {Pair} from '../src/protocol';
import {installSelectionCapture} from './selectionCapture';
import {
  DEFAULT_INTERCEPT_FILTER,
  matchesCaptureFilter,
  type CaptureClientMessage,
  type CaptureEntry,
  type CaptureEntrySummary,
  type CaptureHostMessage,
  type CaptureStatus,
  type InterceptEdit,
  type InterceptFilter,
  type InterceptedRequest,
} from '../src/capture/captureProtocol';

declare function acquireVsCodeApi(): {postMessage(message: CaptureClientMessage): void};

const vscode = acquireVsCodeApi();

function control<Key extends keyof HTMLElementTagNameMap>(tag: Key, id: string): HTMLElementTagNameMap[Key] {
  const el = document.getElementsByTagName(tag).namedItem(id);
  if (!el) throw new Error(`Missing capture element: #${id}`);
  return el;
}

const trustBanner = control('p', 'capture-trust');
const btnLaunch = control('button', 'btn-launch');
const attachPortInput = control('input', 'attach-port');
const btnAttach = control('button', 'btn-attach');
const btnStop = control('button', 'btn-stop');
const btnIntercept = control('button', 'btn-intercept');
const btnClear = control('button', 'btn-clear');
const statusPill = control('span', 'capture-status');
const chkHideStatic = control('input', 'chk-hide-static');
const filterUrlInput = control('input', 'filter-url');
const filterMethodSelect = control('select', 'filter-method');
const noticeBar = control('p', 'capture-notice');

const interceptPanel = control('section', 'intercept-panel');
const interceptTitle = control('strong', 'intercept-title');
const btnForward = control('button', 'btn-forward');
const btnDrop = control('button', 'btn-drop');
const btnInterceptTab = control('button', 'btn-intercept-tab');
const btnForwardAll = control('button', 'btn-forward-all');
const interceptMethod = control('input', 'intercept-method');
const interceptUrl = control('input', 'intercept-url');
const interceptHeaders = control('textarea', 'intercept-headers');
const interceptBody = control('textarea', 'intercept-body');

const rowsBody = control('tbody', 'capture-rows');
const emptyList = control('p', 'empty-list');
const inspectorEmpty = control('div', 'inspector-empty');
const inspectorContent = control('div', 'inspector-content');
const detailMethod = control('span', 'detail-method');
const detailUrl = control('span', 'detail-url');
const btnOpenTab = control('button', 'btn-open-tab');
const btnCopyCurl = control('button', 'btn-copy-curl');

const detailReqHeaders = control('pre', 'detail-req-headers');
const detailReqBody = control('pre', 'detail-req-body');
const detailResMeta = control('p', 'detail-res-meta');
const detailResHeaders = control('pre', 'detail-res-headers');
const detailResNote = control('p', 'detail-res-note');
const detailResBody = control('pre', 'detail-res-body');
const detailInitMeta = control('p', 'detail-init-meta');
const detailInitStack = control('ol', 'detail-init-stack');

const tabButtons = [
  control('button', 'tab-request'),
  control('button', 'tab-response'),
  control('button', 'tab-initiator'),
];
const tabPanes: Record<string, HTMLElement> = {
  request: control('div', 'pane-request'),
  response: control('div', 'pane-response'),
  initiator: control('div', 'pane-initiator'),
};

let trusted = false;
let currentStatus: CaptureStatus = {
  state: 'idle',
  interceptEnabled: false,
  entryCount: 0,
  storedBytes: 0,
  queueLength: 0,
};
let currentFilter: InterceptFilter = DEFAULT_INTERCEPT_FILTER;
let entries: CaptureEntrySummary[] = [];
let entryIndex = new Map<string, number>();
let selectedId: string | undefined;
let selectedDetail: CaptureEntry | undefined;
let interceptQueue: InterceptedRequest[] = [];
let editingPauseId: string | undefined;

function formatHeadersText(headers: readonly Pair[]): string {
  if (!headers.length) return '';
  return headers.map(([name, value]) => `${name}: ${value}`).join('\n');
}

function parseHeadersText(text: string): Pair[] {
  const pairs: Pair[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (name) pairs.push([name, value]);
  }
  return pairs;
}

function formatHostPath(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.host}${parsed.pathname}${parsed.search}`;
  } catch {
    return rawUrl;
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function showNotice(text: string, isError = false): void {
  noticeBar.textContent = text;
  noticeBar.dataset.error = isError ? 'true' : 'false';
  noticeBar.hidden = !text;
}

function syncControls(): void {
  trustBanner.hidden = trusted;
  const starting = currentStatus.state === 'starting';
  const running = currentStatus.state === 'running';
  btnLaunch.disabled = !trusted || starting;
  btnAttach.disabled = !trusted || starting;
  attachPortInput.disabled = !trusted || starting;
  btnStop.disabled = !running && !starting;

  btnIntercept.setAttribute('aria-pressed', currentStatus.interceptEnabled ? 'true' : 'false');
  btnIntercept.textContent = currentStatus.interceptEnabled ? '拦截: 开' : '拦截: 关';

  const stateLabel =
    currentStatus.state === 'running'
      ? `抓包中 (${currentStatus.targetInfo ?? '本机'})`
      : currentStatus.state === 'starting'
        ? '正在启动…'
        : currentStatus.state === 'error'
          ? '连接错误'
          : '空闲';
  statusPill.dataset.state = currentStatus.state;
  statusPill.textContent = `${stateLabel}，${currentStatus.entryCount} 条 (${formatBytes(currentStatus.storedBytes)})`;
}

function renderInterceptQueue(): void {
  if (!interceptQueue.length) {
    interceptPanel.hidden = true;
    editingPauseId = undefined;
    return;
  }
  const head = interceptQueue[0];
  interceptPanel.hidden = false;
  interceptTitle.textContent = `实时拦截 — 待处理 1/${interceptQueue.length} (${head.resourceType})`;
  if (editingPauseId !== head.pauseId) {
    editingPauseId = head.pauseId;
    interceptMethod.value = head.method;
    interceptUrl.value = head.url;
    interceptHeaders.value = formatHeadersText(head.headers);
    interceptBody.value = head.body ?? '';
  }
}

function readInterceptEdit(): InterceptEdit {
  const head = interceptQueue[0];
  const method = interceptMethod.value.trim();
  const url = interceptUrl.value.trim();
  const headers = parseHeadersText(interceptHeaders.value);
  const bodyValue = interceptBody.value;
  const includeBody = bodyValue.length > 0 || (head !== undefined && head.body !== undefined);
  return {
    ...(method ? {method} : {}),
    ...(url ? {url} : {}),
    headers,
    ...(includeBody ? {body: bodyValue} : {}),
  };
}

function statusClass(entry: CaptureEntrySummary): string {
  if (entry.state === 'failed') return 'status-err';
  if (entry.status === undefined) return '';
  if (entry.status >= 500) return 'status-err';
  if (entry.status >= 400) return 'status-warn';
  if (entry.status >= 300) return 'status-redirect';
  return 'status-ok';
}

function statusText(entry: CaptureEntrySummary): string {
  if (entry.state === 'failed') return 'ERR';
  if (entry.status !== undefined) return String(entry.status);
  return '…';
}

function renderTable(): void {
  const visible = entries.filter(item =>
    matchesCaptureFilter(item.method, item.url, item.resourceType, currentFilter),
  );
  emptyList.hidden = visible.length > 0;
  const fragment = document.createDocumentFragment();
  for (const item of visible) {
    const tr = document.createElement('tr');
    tr.dataset.id = item.id;
    tr.setAttribute('aria-selected', item.id === selectedId ? 'true' : 'false');

    const tdMethod = document.createElement('td');
    const methodSpan = document.createElement('span');
    methodSpan.className = 'method-badge';
    methodSpan.textContent = item.method;
    tdMethod.append(methodSpan);

    const tdStatus = document.createElement('td');
    const statusSpan = document.createElement('span');
    statusSpan.className = `status-badge ${statusClass(item)}`.trim();
    statusSpan.textContent = statusText(item);
    if (item.errorText) statusSpan.title = item.errorText;
    tdStatus.append(statusSpan);

    const tdUrl = document.createElement('td');
    tdUrl.textContent = formatHostPath(item.url);
    tdUrl.title = item.url;

    const tdType = document.createElement('td');
    tdType.textContent = item.resourceType;

    const tdTime = document.createElement('td');
    tdTime.className = 'col-time';
    tdTime.textContent = item.durationMs !== undefined ? `${item.durationMs} ms` : '…';

    const tdJs = document.createElement('td');
    tdJs.className = 'col-js';
    if (item.hasInitiatorStack) {
      const badge = document.createElement('span');
      badge.className = 'js-badge';
      badge.textContent = 'JS';
      badge.title = '包含 JS 调用栈';
      tdJs.append(badge);
    }

    tr.append(tdMethod, tdStatus, tdUrl, tdType, tdTime, tdJs);
    fragment.append(tr);
  }
  rowsBody.replaceChildren(fragment);
}

function renderInspector(entry?: CaptureEntry): void {
  if (!entry) {
    inspectorEmpty.hidden = false;
    inspectorContent.hidden = true;
    return;
  }
  inspectorEmpty.hidden = true;
  inspectorContent.hidden = false;

  detailMethod.textContent = entry.method;
  detailUrl.textContent = entry.url;
  detailUrl.title = entry.url;

  detailReqHeaders.textContent = formatHeadersText(entry.requestHeaders) || '（无请求头）';
  detailReqBody.textContent = entry.requestBody !== undefined ? entry.requestBody : '（无请求正文）';

  const statusSummary =
    entry.state === 'failed'
      ? `请求失败：${entry.errorText ?? '未知错误'}`
      : entry.status !== undefined
        ? `${entry.status} ${entry.statusText ?? ''}`.trim()
        : '等待响应…';
  const metaParts = [
    statusSummary,
    entry.mimeType ? `MIME: ${entry.mimeType}` : '',
    entry.durationMs !== undefined ? `耗时: ${entry.durationMs} ms` : '',
    entry.encodedDataLength !== undefined ? `传输: ${formatBytes(entry.encodedDataLength)}` : '',
  ].filter(Boolean);
  detailResMeta.textContent = metaParts.join('，');
  detailResHeaders.textContent = formatHeadersText(entry.responseHeaders) || '（无响应头）';

  const bodyNotes: string[] = [];
  if (entry.responseBodyBase64) bodyNotes.push('二进制响应（以 Base64 预览）');
  if (entry.responseBodyTruncated) bodyNotes.push('预览已按 512 KiB 上限截断');
  detailResNote.textContent = bodyNotes.join('，');
  detailResNote.hidden = bodyNotes.length === 0;
  detailResBody.textContent =
    entry.responseBody !== undefined
      ? entry.responseBody || '（空响应正文）'
      : entry.state === 'pending'
        ? '（等待响应完成…）'
        : '（响应正文不可用）';

  const init = entry.initiator;
  const initSummary = [
    `触发类型: ${init.type}`,
    init.url ? `来源: ${init.url}${init.lineNumber !== undefined ? `:${init.lineNumber + 1}` : ''}` : '',
    `堆栈帧数: ${init.stack.length}`,
  ].filter(Boolean);
  detailInitMeta.textContent = initSummary.join('，');

  const stackFragment = document.createDocumentFragment();
  if (!init.stack.length) {
    const li = document.createElement('li');
    li.textContent = '无 JavaScript 调用栈（可能由文档导航、静态标签或浏览器内部发起）。';
    stackFragment.append(li);
  } else {
    for (const frame of init.stack) {
      const li = document.createElement('li');
      const fn = document.createElement('span');
      fn.className = 'stack-fn';
      fn.textContent = frame.functionName || '(anonymous)';
      const loc = document.createElement('span');
      loc.className = 'stack-loc';
      const urlText = frame.url || '<inline>';
      loc.textContent = `${urlText}:${frame.lineNumber + 1}:${frame.columnNumber + 1}`;
      li.append(fn, loc);
      stackFragment.append(li);
    }
  }
  detailInitStack.replaceChildren(stackFragment);
}

function selectTab(tabName: string): void {
  for (const button of tabButtons) {
    const active = button.dataset.tab === tabName;
    button.setAttribute('aria-selected', active ? 'true' : 'false');
  }
  for (const [key, pane] of Object.entries(tabPanes)) {
    pane.hidden = key !== tabName;
  }
}

function pushFilter(): void {
  const methodValue = filterMethodSelect.value.trim();
  currentFilter = {
    urlContains: filterUrlInput.value,
    methods: methodValue ? [methodValue] : [],
    hideStatic: chkHideStatic.checked,
  };
  vscode.postMessage({type: 'setFilter', filter: currentFilter});
  renderTable();
}

function rebuildIndex(): void {
  entryIndex = new Map<string, number>();
  entries.forEach((item, idx) => entryIndex.set(item.id, idx));
}

btnLaunch.onclick = () => {
  showNotice('');
  vscode.postMessage({type: 'launch'});
};

btnAttach.onclick = () => {
  showNotice('');
  const rawPort = attachPortInput.value.trim() || '9222';
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    showNotice('请输入 1–65535 之间的本机调试端口号。', true);
    attachPortInput.focus();
    return;
  }
  vscode.postMessage({type: 'attach', port});
};

btnStop.onclick = () => vscode.postMessage({type: 'stop'});
btnClear.onclick = () => {
  selectedId = undefined;
  selectedDetail = undefined;
  renderInspector(undefined);
  vscode.postMessage({type: 'clear'});
};

btnIntercept.onclick = () => {
  vscode.postMessage({type: 'setIntercept', enabled: !currentStatus.interceptEnabled});
};

chkHideStatic.onchange = pushFilter;
filterMethodSelect.onchange = pushFilter;
filterUrlInput.oninput = pushFilter;

btnForward.onclick = () => {
  const head = interceptQueue[0];
  if (!head) return;
  vscode.postMessage({type: 'forwardIntercept', pauseId: head.pauseId, edit: readInterceptEdit()});
};

btnDrop.onclick = () => {
  const head = interceptQueue[0];
  if (!head) return;
  vscode.postMessage({type: 'dropIntercept', pauseId: head.pauseId});
};

btnInterceptTab.onclick = () => {
  const head = interceptQueue[0];
  if (!head) return;
  vscode.postMessage({type: 'openInTab', pauseId: head.pauseId, edit: readInterceptEdit()});
};

btnForwardAll.onclick = () => vscode.postMessage({type: 'forwardAll'});

rowsBody.onclick = event => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const row = target.closest('tr');
  const id = row?.dataset.id;
  if (!id) return;
  selectedId = id;
  renderTable();
  vscode.postMessage({type: 'selectEntry', id});
};

btnOpenTab.onclick = () => {
  if (!selectedId) return;
  vscode.postMessage({type: 'openInTab', entryId: selectedId});
};

btnCopyCurl.onclick = () => {
  if (!selectedId) return;
  vscode.postMessage({type: 'copyCurl', entryId: selectedId});
};

for (const button of tabButtons) {
  button.onclick = () => {
    if (button.dataset.tab) selectTab(button.dataset.tab);
  };
}

window.addEventListener('message', (event: MessageEvent<CaptureHostMessage>) => {
  const message = event.data;
  if (!message || typeof message !== 'object' || !('type' in message)) return;

  switch (message.type) {
    case 'trust':
      trusted = message.trusted;
      syncControls();
      return;
    case 'status':
      currentStatus = message.status;
      syncControls();
      return;
    case 'filter':
      currentFilter = message.filter;
      chkHideStatic.checked = currentFilter.hideStatic;
      filterUrlInput.value = currentFilter.urlContains;
      filterMethodSelect.value = currentFilter.methods[0] ?? '';
      renderTable();
      return;
    case 'entries':
      entries = [...message.entries];
      rebuildIndex();
      if (selectedId && !entryIndex.has(selectedId)) {
        selectedId = undefined;
        selectedDetail = undefined;
        renderInspector(undefined);
      }
      renderTable();
      return;
    case 'entryUpsert': {
      if (message.evictedIds?.length) {
        const evictedSet = new Set(message.evictedIds);
        entries = entries.filter(item => !evictedSet.has(item.id));
        rebuildIndex();
        if (selectedId && evictedSet.has(selectedId)) {
          selectedId = undefined;
          selectedDetail = undefined;
          renderInspector(undefined);
        }
      }
      const existingIdx = entryIndex.get(message.entry.id);
      if (existingIdx !== undefined) {
        entries[existingIdx] = message.entry;
      } else {
        entryIndex.set(message.entry.id, entries.length);
        entries.push(message.entry);
      }
      renderTable();
      if (
        selectedId === message.entry.id &&
        (selectedDetail?.state !== message.entry.state ||
          (message.entry.state === 'complete' && !selectedDetail?.responseBodyLoaded))
      ) {
        vscode.postMessage({type: 'selectEntry', id: selectedId});
      }
      return;
    }
    case 'entryDetail':
      if (selectedId === message.entry.id) {
        selectedDetail = message.entry;
        renderInspector(message.entry);
      }
      return;
    case 'interceptQueue':
      interceptQueue = [...message.queue];
      renderInterceptQueue();
      return;
    case 'notice':
      showNotice(message.text, message.isError === true);
      return;
  }
});

installSelectionCapture((shelf, text) => vscode.postMessage({type: 'captureSelection', shelf, text}));
vscode.postMessage({type: 'ready'});
