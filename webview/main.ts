import './main.css';
import {missingFields, missingNotice} from '../src/requiredFields';
import {bindExchange} from './exchange';
import type {ProxyMode, RequestDraft} from '../src/protocol';
import {bodyEditor} from './bodyEditor';
import {authFields} from './authFields';
import {parseDraft, isRequestName, parseClientMessage, type ClientMessage, type ErrorCode, type HostMessage} from '../src/protocol';
import {isToolPreferences} from '../src/tools/hoverPolicy';
import {FieldHover} from './fieldHover';
import {editPairs, renderHeaders, renderJson, renderText} from './fieldViews';
import {bindResponsePreview} from './responsePreview';
import {draftEditor} from './draftEditor';
import {installSelectionCapture} from './selectionCapture';
import {DEFAULT_HIGHLIGHT_PREFERENCES, isHighlightPreferences, type HighlightPreferences} from '../src/highlight';
import {createTabs} from './tabs';

type RequestTabKey = 'query' | 'headers' | 'body' | 'auth' | 'exchange';
type ResponseTabKey = 'body' | 'details' | 'render' | 'stream';

declare function acquireVsCodeApi(): {postMessage(message: ClientMessage): void};
const vscode = acquireVsCodeApi();

function control<Key extends keyof HTMLElementTagNameMap>(tag: Key, id: string): HTMLElementTagNameMap[Key] {
  const node = document.getElementsByTagName(tag).namedItem(id);
  if (!node) throw new Error(`Missing request workbench control #${id}`);
  return node;
}

const form = control('form', 'request');
const method = control('select', 'method');
const customMethod = control('input', 'custom-method');
const customField = control('span', 'custom-field');
const requestName = control('input', 'request-name');
const saveDraft = control('button', 'save-draft');
const toggleSave = control('button', 'toggle-save');
const draftPanel = control('div', 'draft-panel');
const draftSummary = control('span', 'draft-summary');
const saveStatus = control('p', 'save-status');
const moreActions = control('button', 'more-actions');
const moreActionsMenu = control('div', 'more-actions-menu');
const url = control('input', 'url');
const send = control('button', 'send');
const save = control('button', 'save');
const status = control('p', 'status');
const notice = control('p', 'notice');
const responseWorkspace = control('div', 'response-workspace');
const result = control('div', 'result');
const networkInfo = control('p', 'network-info');
const responseCode = control('strong', 'response-code');
const responseBodySummary = control('span', 'response-body-summary');
const responseMeta = control('span', 'response-meta');
const badgeQuery = control('span', 'badge-query');
const badgeHeaders = control('span', 'badge-headers');
const badgeBody = control('span', 'badge-body');
const badgeAuth = control('span', 'badge-auth');
const badgeRender = control('span', 'badge-render');
const badgeStream = control('span', 'badge-stream');

const preview = bindResponsePreview();
const authentication = authFields();
const hover = new FieldHover();
const queryPairs = editPairs(control('div', 'query'), 'Query', hover);
const headerPairs = editPairs(control('div', 'headers'), 'Header', hover);
const body = bodyEditor(control('div', 'request-body'), control('textarea', 'body'), hover, slot => vscode.postMessage({type: 'pickUpload', slot}));

const requestTabs = createTabs<RequestTabKey>(
  control('div', 'request-tabs'),
  [
    {key: 'query', tab: control('button', 'req-tab-query'), panel: control('div', 'req-pane-query')},
    {key: 'headers', tab: control('button', 'req-tab-headers'), panel: control('div', 'req-pane-headers')},
    {key: 'body', tab: control('button', 'req-tab-body'), panel: control('div', 'req-pane-body')},
    {key: 'auth', tab: control('button', 'req-tab-auth'), panel: control('div', 'auth-panel')},
    {key: 'exchange', tab: control('button', 'req-tab-exchange'), panel: control('div', 'exchange')},
  ],
  'query',
  () => hover.dismiss(),
);

const responseTabs = createTabs<ResponseTabKey>(
  control('div', 'response-tabs'),
  [
    {key: 'body', tab: control('button', 'res-tab-body'), panel: control('div', 'res-pane-body')},
    {key: 'details', tab: control('button', 'res-tab-details'), panel: control('div', 'res-pane-details')},
    {key: 'render', tab: control('button', 'res-tab-render'), panel: control('div', 'response-render')},
    {key: 'stream', tab: control('button', 'res-tab-stream'), panel: control('div', 'stream')},
  ],
  'body',
  () => hover.dismiss(),
);
responseTabs.setVisible('render', false);
responseTabs.setVisible('stream', false);

let saving = false;
let revision = 0;
let submittingRevision = 0;
let savingName = '';
let changed = false;
let savedLabel = '';
let showLineEndings = true;
let highlightPreferences: HighlightPreferences = DEFAULT_HIGHLIGHT_PREFERENCES;
let responseBody: {text: string; sourceText: boolean; json: boolean; truncated: boolean} | undefined;
let trusted = false;
let busy = false;
let cancelling = false;

function setBadge(badge: HTMLElement, text: string): void {
  badge.textContent = text;
  badge.hidden = !text;
}

function setDraftPanelOpen(open: boolean): void {
  draftPanel.hidden = !open;
  toggleSave.setAttribute('aria-expanded', String(open));
  if (open) setMoreActionsOpen(false);
}

function setMoreActionsOpen(open: boolean): void {
  moreActionsMenu.hidden = !open;
  moreActions.setAttribute('aria-expanded', String(open));
  if (open) setDraftPanelOpen(false);
}

toggleSave.onclick = () => {
  const next = draftPanel.hidden;
  setDraftPanelOpen(next);
  if (next) requestName.focus();
};

moreActions.onclick = () => {
  setMoreActionsOpen(moreActionsMenu.hidden);
};

draftPanel.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    event.preventDefault();
    setDraftPanelOpen(false);
    toggleSave.focus();
  }
});

moreActionsMenu.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    event.preventDefault();
    setMoreActionsOpen(false);
    moreActions.focus();
  }
});

requestName.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    saveDraft.click();
  }
});
requestName.addEventListener('input', () => {
  if (!saving) saveStatus.textContent = '';
});

function drawResponseBody(): boolean {
  const root = control('pre', 'response-body');
  const boundary = control('p', 'line-ending-boundary');
  const highlightStatus = control('p', 'highlight-status');
  if (!responseBody) {root.textContent = ''; boundary.hidden = true; highlightStatus.textContent = ''; return false;}
  if (responseBody.json) {
    hover.dismiss();
    renderJson(root, responseBody.text, hover, showLineEndings, highlightPreferences);
    highlightStatus.textContent = root.dataset.highlightNotice ?? '';
    boundary.hidden = true;
    return false;
  }
  const uncertain = responseBody.sourceText ? renderText(root, responseBody.text, showLineEndings, responseBody.truncated, highlightPreferences) :
    (root.textContent = responseBody.text, false);
  highlightStatus.textContent = responseBody.sourceText ? root.dataset.highlightNotice ?? '' : '';
  boundary.hidden = !uncertain || !showLineEndings;
  return uncertain;
}

function syncMethod(): void {
  customMethod.disabled = method.disabled || !!method.value;
  customMethod.required = !method.value;
  customField.hidden = !!method.value;
}
method.onchange = () => {syncMethod(); if (!method.value) customMethod.focus();};

const editor = draftEditor(url, method, customMethod, queryPairs, headerPairs, body, authentication, syncMethod, syncButtons);

function refreshSummary(): void {
  const queryCount = queryPairs.read().length;
  const headerCount = headerPairs.read().length;
  setBadge(badgeQuery, queryCount ? String(queryCount) : '');
  setBadge(badgeHeaders, headerCount ? String(headerCount) : '');
  setBadge(badgeBody, body.summary());

  const environment = control('select', 'environment');
  const auth = control('select', 'auth-kind');
  const envLabel = environment.value ? (environment.selectedOptions[0]?.textContent || environment.value) : '';
  const authLabel = auth.value ? (auth.selectedOptions[0]?.textContent || auth.value) : '';
  setBadge(badgeAuth, [envLabel, authLabel].filter(Boolean).join(' · '));

  const draftBadge = saving
    ? '保存中…'
    : savedLabel
      ? (changed ? `${savedLabel} · 有未保存修改` : savedLabel)
      : (changed ? '有未保存修改' : '未保存');
  draftSummary.textContent = draftBadge;
  draftSummary.title = draftBadge;
  toggleSave.dataset.dirty = changed ? 'true' : 'false';
  toggleSave.dataset.saved = savedLabel ? 'true' : 'false';
}

function edited(): void {
  changed = true;
  revision++;
  if (!control('p', 'missing-fields').hidden) {
    const current = readDraft();
    if (current) showMissing(current);
  }
  if (!saving) saveStatus.textContent = '';
  refreshSummary();
}

form.addEventListener('input', event => {
  if (!(event.target instanceof Element) || event.target.closest('#exchange') || event.target.closest('#draft-panel')) return;
  edited();
});
form.addEventListener('click', event => {
  if (!(event.target instanceof Element)) return;
  const button = event.target.closest('button');
  if (button?.closest('#headers, #query, #request-body') || button?.id.startsWith('preset-')) edited();
});
form.addEventListener('change', refreshSummary);

const errors: Record<ErrorCode, string> = {
  proxyMode: '网络模式无效，请检查 vscpost.proxy.mode。未发送请求。',
  localOnly: '当前扩展宿主无法使用本机直连。未发送请求，可在设置中选择跟随 VS Code。',
  upload: '无法读取上传文件。请在当前标签页重新选择文件。',
  uploadType: '请删除手填的 Content-Type，由当前正文模式生成。',
  uploadReplay: '重定向要求重新上传文件。请核对目标地址并手动发送。',
  invalid: '请求字段或鉴权配置无效。请确认密钥别名、用户名或 API Key 键名。请检查 HTTP(S) URL、方法和参数格式；请求正文大小不能超过 4 MiB。',
  authRedirect: '已阻止带鉴权请求跳转到其他站点。',
  trust: '未受信任的工作区不能发送请求。',
  cancelled: '已取消。', timeout: '请求超时。', redirect: '重定向地址无效或超过跳数上限。',
  downgrade: '已阻止从 HTTPS 降级到 HTTP。', crossOriginBody: '已阻止将请求正文转发到其他源。',
  responseLimit: '响应超过传输或解压大小上限。', encoding: '响应压缩格式不支持或无法解码。',
  tls: 'TLS 验证或握手失败。', dns: '无法解析主机名。', connection: '连接失败或响应被中断。',
  save: '无法保存响应，请检查目标位置。', network: '请求失败，请查看 VSCPost 输出。',
};

function syncButtons(): void {
  const blocked = editor.blocked();
  control('button', 'import-curl').disabled = busy || saving;
  document.querySelectorAll<HTMLButtonElement>('[id^=export-]').forEach(button => {button.disabled = blocked;});
  body.setEnabled(trusted && !busy);
  send.disabled = !trusted || cancelling || (!busy && blocked);
  send.textContent = cancelling ? '正在取消…' : busy ? '取消' : '发送';
  saveDraft.disabled = !trusted || saving || blocked;
  for (const id of ['set-secret', 'remove-secret'] as const) control('button', id).disabled = !trusted || busy;
  save.disabled = !trusted || busy || blocked;
}

function showNetworkInfo(id: string, mode?: ProxyMode): void {
  const label = mode === 'direct' ? '本机直连' : mode === 'inherit' ? '跟随 VS Code' : '配置无效';
  networkInfo.textContent = `所选模式：${label}，实际路径：未确认。请求 ID：${id}`;
  networkInfo.hidden = false;
}

function clearResult(): void {
  networkInfo.hidden = true;
  networkInfo.textContent = '';
  setBadge(responseMeta, '');
  setBadge(responseBodySummary, '');
  setBadge(badgeRender, '');
  setBadge(badgeStream, '');
  responseCode.textContent = '';
  delete responseCode.dataset.statusClass;
  hover.dismiss();
  control('div', 'event-list').textContent = '';
  control('p', 'event-count').textContent = '';
  responseWorkspace.hidden = true;
  result.hidden = true;
  control('pre', 'response-headers').textContent = '';
  control('pre', 'response-body').textContent = '';
  responseBody = undefined;
  control('p', 'line-ending-boundary').hidden = true;
  control('p', 'highlight-status').textContent = '';
  preview.reset();
  responseTabs.setVisible('render', false);
  responseTabs.setVisible('stream', false);
  responseTabs.setVisible('body', true);
  responseTabs.setVisible('details', true);
  responseTabs.select('body');
  notice.textContent = '';
  notice.hidden = true;
}

function startOrCancel(download: boolean): void {
  if (busy) {
    if (!cancelling && !download) {
      cancelling = true;
      syncButtons();
      vscode.postMessage({type: 'cancel'});
    }
    return;
  }
  if (!trusted || editor.blocked() || !form.reportValidity()) return;
  clearResult();
  try {
    const message = parseClientMessage({type: 'send', save: download, draft: readDraft()});
    if (!message || message.type !== 'send') throw new Error('invalid');
    if (showMissing(message.draft)) {status.textContent = '字段未补全，尚未发送。'; return;}
    busy = true;
    status.textContent = download ? '等待保存位置…' : '正在发送…';
    syncButtons();
    vscode.postMessage(message);
  } catch {status.textContent = errors.invalid;}
}

function readDraft(): RequestDraft | undefined {return editor.read();}

function showMissing(draft: RequestDraft): boolean {
  const note = control('p', 'missing-fields');
  const fields = missingFields(draft);
  note.textContent = missingNotice(draft);
  note.hidden = !note.textContent;
  if (fields.includes('Query')) requestTabs.select('query');
  else if (fields.includes('Header')) requestTabs.select('headers');
  else if (fields.some(field => field === '正文' || field === '表单' || field === 'Multipart' || field === '文件')) requestTabs.select('body');
  return !note.hidden;
}

function restoreFields(draft: RequestDraft): void {
  showMissing(draft);
  editor.restore(draft);
}

bindExchange(readDraft, draft => {
  restoreFields(draft); edited(); clearResult(); status.textContent = '尚未发送请求。';
}, headerPairs);

control('button', 'copy-auth').onclick = () => {
  const {auth} = authentication.read();
  if (auth) vscode.postMessage({type: 'copyAuth', auth});
};
control('button', 'configure-env').onclick = () => vscode.postMessage({type: 'configureEnvironments'});
for (const id of ['set-secret', 'remove-secret'] as const) {
  control('button', id).onclick = () => {
    const draft = readDraft();
    if (!draft?.auth) {control('p', 'credential-status').textContent = '请检查地址、密钥别名和鉴权字段。'; return;}
    vscode.postMessage({type: 'credential', draft, remove: id === 'remove-secret'});
  };
}

saveDraft.onclick = () => {
  const name = requestName.value.trim();
  const draft = readDraft();
  if (!isRequestName(name)) {
    setDraftPanelOpen(true);
    saveStatus.textContent = '请填写 1–80 字的请求名称。';
    requestName.focus();
    return;
  }
  if (!draft) {
    setDraftPanelOpen(true);
    saveStatus.textContent = errors.invalid;
    return;
  }
  submittingRevision = revision;
  savingName = name;
  saving = true;
  refreshSummary();
  syncButtons();
  saveStatus.textContent = '正在保存…';
  vscode.postMessage({type: 'saveDraft', name, draft});
};

form.noValidate = true; // Cancel must work even if the form was edited while a request was running.
form.addEventListener('submit', event => {event.preventDefault(); startOrCancel(false);});
save.addEventListener('click', () => {setMoreActionsOpen(false); startOrCancel(true);});
installSelectionCapture((shelf, text) => vscode.postMessage({type: 'captureSelection', shelf, text}));

window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
  const message = event.data;
  switch (message.type) {
    case 'saveRequest':
      if (!isRequestName(requestName.value.trim())) {
        setDraftPanelOpen(true);
        saveStatus.textContent = '请填写 1–80 字的请求名称。';
        requestName.focus();
      } else {
        saveDraft.click();
      }
      break;
    case 'pickedUpload': body.picked(message.file); edited(); break;
    case 'environments':
      if (Array.isArray(message.names) && message.names.every(isRequestName)) authentication.updateNames(message.names);
      break;
    case 'credentialStatus': control('p', 'credential-status').textContent = message.text; break;
    case 'preflight': status.textContent = message.text; break;
    case 'libraryRemoved':
      savedLabel = '';
      edited();
      saveStatus.textContent = '原保存记录已删除，当前草稿仍可编辑。';
      break;
    case 'libraryRename':
      if (isRequestName(message.name)) {
        if (requestName.value === message.previous) requestName.value = message.name;
        if (savedLabel === message.previous) savedLabel = message.name;
      }
      break;
    case 'restoreDraft': {
      const draft = parseDraft(message.draft);
      if (!draft || (message.name !== undefined && !isRequestName(message.name))) break;
      requestName.value = savedLabel = message.name ?? '';
      changed = false;
      restoreFields(draft);
      break;
    }
    case 'saveStatus':
      saving = false;
      if (message.ok) {savedLabel = savingName; changed = revision !== submittingRevision;}
      saveStatus.textContent = message.ok && changed ? '提交的版本已保存，后续修改尚未保存。' : message.text;
      if (!message.ok) setDraftPanelOpen(true);
      break;
    case 'tools':
      if (isToolPreferences(message.preferences)) hover.configure(message.preferences);
      break;
    case 'lineEndings':
      showLineEndings = message.enabled;
      body.setLineEndings(message.enabled);
      drawResponseBody();
      break;
    case 'highlights':
      if (isHighlightPreferences(message.preferences)) {highlightPreferences = message.preferences; drawResponseBody();}
      break;
    case 'trust':
      trusted = message.trusted;
      control('p', 'trust').hidden = trusted;
      break;
    case 'events': {
      responseWorkspace.hidden = false;
      if (result.hidden) {
        responseTabs.setVisible('body', false);
        responseTabs.setVisible('details', false);
      }
      responseTabs.setVisible('stream', true);
      responseTabs.select('stream');
      const {events, omitted} = message.snapshot;
      setBadge(badgeStream, message.previewEnabled ? String(events.length) : 'SSE');
      control('p', 'event-count').textContent = message.previewEnabled ? `已显示 ${events.length} 条，已略去 ${omitted} 条` : '事件预览已关闭。';
      const eventList = control('div', 'event-list');
      eventList.replaceChildren(...events.map(itemEvent => {
        const item = document.createElement('article');
        item.className = 'event-item';
        const heading = document.createElement('header');
        const name = document.createElement('strong');
        name.textContent = itemEvent.name;
        heading.append(name);
        if (itemEvent.id) {
          const id = document.createElement('span');
          id.className = 'event-id';
          id.textContent = `事件 ID：${itemEvent.id}`;
          heading.append(id);
        }
        const data = document.createElement('pre');
        data.textContent = itemEvent.data;
        item.append(heading, data);
        return item;
      }));
      if (!cancelling) status.textContent = '正在接收事件…';
      break;
    }
    case 'started':
      busy = true;
      status.textContent = '请求处理中…';
      break;
    case 'idle':
      busy = cancelling = false;
      break;
    case 'failed':
      busy = cancelling = false;
      status.textContent = errors[message.code];
      if (message.id) {
        showNetworkInfo(message.id, message.mode);
        if (message.receivedStatus !== undefined) status.textContent += `已收到 HTTP ${message.receivedStatus}，处理未完成。`;
        else if (['connection', 'dns', 'tls', 'timeout', 'network', 'cancelled'].includes(message.code)) {
          status.textContent += '未收到最终 HTTP 响应。';
        }
      }
      break;
    case 'response': {
      const r = message.result;
      preview.reset();
      showNetworkInfo(message.id, message.mode);
      status.textContent = '已收到 HTTP 响应。';
      responseCode.textContent = `${r.status} ${r.statusText}`.trim();
      responseCode.dataset.statusClass = r.status >= 500 ? 'err' : r.status >= 400 ? 'warn' : r.status >= 300 ? 'redirect' : r.status >= 200 ? 'ok' : '';
      control('span', 'response-protocol').textContent = r.protocol;
      control('span', 'response-duration').textContent = `${r.durationMs.toLocaleString()} ms`;
      control('span', 'response-wire-bytes').textContent = `${r.wireBytes.toLocaleString()} B`;
      control('span', 'response-decoded-bytes').textContent = `${r.decodedBytes.toLocaleString()} B`;
      const ms = (value?: number) => value === undefined ? '不可用' : `${value} ms`;
      control('dd', 'phase-connect').textContent = ms(r.phases.connectMs);
      control('dd', 'phase-first-byte').textContent = ms(r.phases.firstByteMs);
      control('dd', 'phase-download').textContent = ms(r.phases.downloadMs);
      hover.dismiss();
      renderHeaders(control('pre', 'response-headers'), r.headers, hover);
      const contentType = r.headers.find(([key]) => key.toLowerCase() === 'content-type')?.[1]?.split(';', 1)[0].trim().toLowerCase() ?? '';
      let bodyText = r.preview.kind === 'text' ? r.preview.text : r.preview.kind === 'binary' ?
        '非文本响应。可通过顶部「⋯」→「发送并另存响应…」保存。' : r.preview.kind === 'events' ? '见事件流标签页。' : '响应预览已关闭。';
      // Preserve exact numeric tokens and duplicate keys instead of round-tripping through JSON.parse.
      if (!r.decodedBytes) bodyText = r.preview.kind === 'disabled' ? '空正文（0 B），响应预览已关闭。' : '空正文（0 B）。';
      else if (r.preview.kind === 'text' && !bodyText) bodyText = '预览内没有可显示的完整字符。';
      const json = !!r.decodedBytes && r.preview.kind === 'text' && r.preview.json && !r.truncated;
      responseBody = {text: bodyText, sourceText: !!r.decodedBytes && r.preview.kind === 'text', json, truncated: r.truncated};
      setBadge(responseBodySummary, `${r.decodedBytes.toLocaleString()} B${r.truncated ? ' · 截断' : ''}`);
      drawResponseBody();
      const notes = [r.redirects ? `跟随了 ${r.redirects} 次重定向。` : '', r.saved ? '完整正文已保存。' : '',
        r.truncated && r.preview.kind !== 'disabled' ? '预览已截断，响应读取成功。' : ''].filter(Boolean);
      notice.textContent = notes.join(' ');
      notice.hidden = !notes.length;

      const renderPlan = r.decodedBytes && r.preview.kind === 'text'
        ? preview.prepare({text: r.preview.text, contentType, truncated: r.truncated})
        : undefined;
      const canRender = renderPlan?.allowed === true;
      setBadge(badgeRender, canRender ? (contentType === 'text/html' ? 'HTML' : 'JSON') : '');
      setBadge(responseMeta, String(r.headers.length));
      control('button', 'res-tab-details').title = `${r.headers.length} 个响应头`;
      control('h3', 'body-title').hidden = control('pre', 'response-body').hidden = r.preview.kind === 'events' && r.decodedBytes > 0;

      const isEvents = r.preview.kind === 'events';
      responseWorkspace.hidden = false;
      result.hidden = false;
      responseTabs.setVisible('body', true);
      responseTabs.setVisible('details', true);
      responseTabs.setVisible('render', canRender);
      responseTabs.setVisible('stream', isEvents);
      responseTabs.select(isEvents && r.decodedBytes > 0 ? 'stream' : 'body');
      break;
    }
  }
  if (message.type !== 'events') refreshSummary();
  syncButtons();
});

refreshSummary();
syncButtons();
vscode.postMessage({type: 'ready'});
url.focus();
