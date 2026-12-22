import './main.css';
import {installCollapsible} from './collapsible';
import {missingNotice} from '../src/requiredFields';
import {bindExchange} from './exchange';
import type {ProxyMode, RequestDraft} from '../src/protocol';
import {bodyEditor} from './bodyEditor';
import {authFields} from './authFields';
import { parseDraft, isRequestName, parseClientMessage, type ClientMessage, type ErrorCode, type HostMessage } from '../src/protocol';
import {isToolPreferences} from '../src/tools/hoverPolicy';
import {FieldHover} from './fieldHover';
import {editPairs, renderHeaders, renderJson, renderText} from './fieldViews';
import {bindResponsePreview} from './responsePreview';
import {draftEditor} from './draftEditor';
import {installSelectionCapture} from './selectionCapture';
import {DEFAULT_HIGHLIGHT_PREFERENCES, isHighlightPreferences, type HighlightPreferences} from '../src/highlight';

declare function acquireVsCodeApi(): { postMessage(message: ClientMessage): void };
const vscode = acquireVsCodeApi();
const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
installCollapsible(document.querySelector('main')!, 'fold-controls', 'request');
const form = element<HTMLFormElement>('request');
const method = element<HTMLSelectElement>('method');
const customMethod = element<HTMLInputElement>('custom-method');
const requestName = element<HTMLInputElement>('request-name');
const saveDraft = element<HTMLButtonElement>('save-draft');
let saving = false;
let revision = 0;
let submittingRevision = 0;
let savingName = '';
let changed = false;
let savedLabel = '';
let showLineEndings = true;
let highlightPreferences: HighlightPreferences = DEFAULT_HIGHLIGHT_PREFERENCES;
let responseBody: {text: string; sourceText: boolean; json: boolean; truncated: boolean} | undefined;
function drawResponseBody(): boolean {
  const root = element('response-body');
  const boundary = element('line-ending-boundary');
  if (!responseBody) {root.textContent = ''; boundary.hidden = true; element('highlight-status').textContent = ''; return false;}
  if (responseBody.json) {
    hover.dismiss();
    renderJson(root, responseBody.text, hover, showLineEndings, highlightPreferences);
    element('highlight-status').textContent = root.dataset.highlightNotice ?? '';
    boundary.hidden = true;
    return false;
  }
  const uncertain = responseBody.sourceText ? renderText(root, responseBody.text, showLineEndings, responseBody.truncated, highlightPreferences) :
    (root.textContent = responseBody.text, false);
  element('highlight-status').textContent = responseBody.sourceText ? root.dataset.highlightNotice ?? '' : '';
  boundary.hidden = !uncertain || !showLineEndings;
  return uncertain;
}
function syncMethod(): void {
  customMethod.disabled = method.disabled || !!method.value;
  customMethod.required = !method.value;
  element('custom-field').hidden = !!method.value;
}
method.onchange = () => {syncMethod(); if (!method.value) customMethod.focus();};
const url = element<HTMLInputElement>('url');
const send = element<HTMLButtonElement>('send');
const save = element<HTMLButtonElement>('save');
const status = element('status');
const notice = element('notice');
const result = element('result');
const preview = bindResponsePreview();
const authentication = authFields();
const hover = new FieldHover();
const queryPairs = editPairs(element('query'), 'Query', hover);
const headerPairs = editPairs(element('headers'), 'Header', hover);
const body = bodyEditor(element('request-body'), element<HTMLTextAreaElement>('body'), hover, slot => vscode.postMessage({type: 'pickUpload', slot}));
let trusted = false;
let busy = false;
let cancelling = false;
const editor = draftEditor(url, method, customMethod, queryPairs, headerPairs, body, authentication, syncMethod, syncButtons);
function refreshSummary(): void {
  const count = (n: number, label: string) => n ? `${label} ${n}` : '';
  element('params-summary').textContent = [count(queryPairs.read().length, 'Query'), count(headerPairs.read().length, 'Header'), body.summary()].filter(Boolean).join('，') || '无附加参数';
  const environment = element<HTMLSelectElement>('environment');
  const auth = element<HTMLSelectElement>('auth-kind');
  element('auth-summary').textContent = `${environment.selectedOptions[0]?.textContent || '无环境'}，${auth.selectedOptions[0]?.textContent || '无鉴权'}`;
  element('draft-summary').textContent = [savedLabel, saving ? '保存中…' : changed ? '有未保存修改' : savedLabel ? '已保存' : '未保存'].filter(Boolean).join('，');
}
function edited(): void {
  changed = true; revision++;
  if (!element('missing-fields').hidden) {const current = readDraft(); if (current) showMissing(current);}
  if (!saving) element('save-status').textContent = '';
  refreshSummary();
}
form.addEventListener('input', event => {
  if (!(event.target instanceof Element) || event.target.closest('#exchange')) return;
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
  save: '无法保存响应，请检查目标位置。', network: '请求失败，请查看 VSCPost 输出。'
};

function syncButtons(): void {
  const blocked = editor.blocked();
  element<HTMLButtonElement>('import-curl').disabled = busy || saving;
  document.querySelectorAll<HTMLButtonElement>('[id^=export-]').forEach(button => {button.disabled = blocked;});
  body.setEnabled(trusted && !busy);
  send.disabled = !trusted || cancelling || (!busy && blocked);
  send.textContent = cancelling ? '正在取消…' : busy ? '取消' : '发送';
  saveDraft.disabled = !trusted || saving || blocked;
  for (const id of ['set-secret', 'remove-secret']) element<HTMLButtonElement>(id).disabled = !trusted || busy;
  save.disabled = !trusted || busy || blocked;
}

function showNetworkInfo(id: string, mode?: ProxyMode): void {
  const info = element('network-info');
  const label = mode === 'direct' ? '本机直连' : mode === 'inherit' ? '跟随 VS Code' : '配置无效';
  info.textContent = `所选模式：${label}，实际路径：未确认。请求 ID：${id}`;
  info.hidden = false;
}

function clearResult(): void {
  element('network-info').hidden = true;
  element('network-info').textContent = '';
  element('response-meta').textContent = '';
  element('response-code').textContent = '';
  element('response-summary').textContent = '等待响应';
  element('response-body-summary').textContent = '';
  hover.dismiss();
  element('stream').hidden = true; element('event-list').textContent = '';
  result.hidden = true;
  element('response-headers').textContent = '';
  element('response-body').textContent = '';
  responseBody = undefined;
  element('line-ending-boundary').hidden = true;
  preview.reset();
  notice.textContent = '';
}

function startOrCancel(download: boolean): void {
  if (busy) {
    if (!cancelling && !download) {
      cancelling = true;
      syncButtons();
      vscode.postMessage({ type: 'cancel' });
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
  } catch { status.textContent = errors.invalid; }
}

function readDraft(): RequestDraft | undefined {return editor.read();}

function showMissing(draft: RequestDraft): boolean {
  const note = element('missing-fields');
  note.textContent = missingNotice(draft);
  note.hidden = !note.textContent;
  if (!note.hidden) element<HTMLDetailsElement>('advanced').open = true;
  return !note.hidden;
}

function restoreFields(draft: RequestDraft): void {
  showMissing(draft);
  editor.restore(draft);
}

bindExchange(readDraft, draft => {
  restoreFields(draft); edited(); clearResult(); status.textContent = '尚未发送请求。';
}, headerPairs);

element('copy-auth').onclick = () => {
  const {auth} = authentication.read();
  if (auth) vscode.postMessage({type: 'copyAuth', auth});
};
element('configure-env').onclick = () => vscode.postMessage({type: 'configureEnvironments'});
for (const id of ['set-secret', 'remove-secret']) element(id).onclick = () => {
  const draft = readDraft();
  if (!draft?.auth) {element('credential-status').textContent = '请检查地址、密钥别名和鉴权字段。'; return;}
  vscode.postMessage({type: 'credential', draft, remove: id === 'remove-secret'});
};

saveDraft.onclick = () => {
  const name = requestName.value.trim();
  const draft = readDraft();
  const feedback = element('save-status');
  if (!isRequestName(name)) {feedback.textContent = '请填写 1–80 字的请求名称。'; requestName.focus(); return;}
  if (!draft) {feedback.textContent = errors.invalid; return;}
  submittingRevision = revision; savingName = name; saving = true; refreshSummary(); syncButtons(); feedback.textContent = '正在保存…';
  vscode.postMessage({type: 'saveDraft', name, draft});
};

form.noValidate = true; // Cancel must work even if the form was edited while a request was running.
form.addEventListener('submit', event => { event.preventDefault(); startOrCancel(false); });
save.addEventListener('click', () => { startOrCancel(true); });
installSelectionCapture((shelf, text) => vscode.postMessage({type: 'captureSelection', shelf, text}));

window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
  const message = event.data;
  switch (message.type) {
    case 'saveRequest': saveDraft.click(); break;
    case 'pickedUpload': body.picked(message.file); edited(); break;
    case 'environments':
      if (Array.isArray(message.names) && message.names.every(isRequestName)) authentication.updateNames(message.names);
      break;
    case 'credentialStatus': element('credential-status').textContent = message.text; break;
    case 'preflight': status.textContent = message.text; break;
    case 'libraryRemoved': savedLabel = ''; edited(); element('save-status').textContent = '原保存记录已删除，当前草稿仍可编辑。'; break;
    case 'libraryRename':
      if (isRequestName(message.name)) {if (requestName.value === message.previous) requestName.value = message.name; if (savedLabel === message.previous) savedLabel = message.name;}
      break;
    case 'restoreDraft': {
      const draft = parseDraft(message.draft);
      if (!draft || (message.name !== undefined && !isRequestName(message.name))) break;
      requestName.value = savedLabel = message.name ?? ''; changed = false;
      restoreFields(draft);
      break;
    }
    case 'saveStatus':
      saving = false;
      if (message.ok) {savedLabel = savingName; changed = revision !== submittingRevision;}
      element('save-status').textContent = message.ok && changed ? '提交的版本已保存，后续修改尚未保存。' : message.text;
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
      element('trust').hidden = trusted;
      break;
    case 'events': {
      element('stream').hidden = false;
      const {events, omitted} = message.snapshot;
      element('event-count').textContent = message.previewEnabled ? `已显示 ${events.length} 条，已略去 ${omitted} 条` : '事件预览已关闭。';
      const eventList = element('event-list');
      eventList.replaceChildren(...events.map(event => {
        const item = document.createElement('article');
        item.className = 'event-item';
        const heading = document.createElement('header');
        const name = document.createElement('strong');
        name.textContent = event.name;
        heading.append(name);
        if (event.id) {
          const id = document.createElement('span');
          id.className = 'event-id';
          id.textContent = `事件 ID：${event.id}`;
          heading.append(id);
        }
        const data = document.createElement('pre');
        data.textContent = event.data;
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
      element('response-code').textContent = `${r.status} ${r.statusText}`.trim();
      element('response-summary').textContent = `${r.status} ${r.statusText}`.trim();
      element('response-protocol').textContent = r.protocol;
      element('response-duration').textContent = `${r.durationMs.toLocaleString()} ms`;
      element('response-wire-bytes').textContent = `${r.wireBytes.toLocaleString()} B`;
      element('response-decoded-bytes').textContent = `${r.decodedBytes.toLocaleString()} B`;
      const ms = (value?: number) => value === undefined ? '不可用' : `${value} ms`;
      element('phase-connect').textContent = ms(r.phases.connectMs);
      element('phase-first-byte').textContent = ms(r.phases.firstByteMs);
      element('phase-download').textContent = ms(r.phases.downloadMs);
      hover.dismiss();
      renderHeaders(element('response-headers'), r.headers, hover);
      const contentType = r.headers.find(([key]) => key.toLowerCase() === 'content-type')?.[1]?.split(';', 1)[0].trim().toLowerCase() ?? '';
      let body = r.preview.kind === 'text' ? r.preview.text : r.preview.kind === 'binary' ?
        '非文本响应。可使用「发送并另存响应…」保存。' : r.preview.kind === 'events' ? '见 SSE 事件列表。' : '响应预览已关闭。';
      // Preserve exact numeric tokens and duplicate keys instead of round-tripping through JSON.parse.
      if (!r.decodedBytes) body = r.preview.kind === 'disabled' ? '空正文（0 B），响应预览已关闭。' : '空正文（0 B）。';
      else if (r.preview.kind === 'text' && !body) body = '预览内没有可显示的完整字符。';
      const json = !!r.decodedBytes && r.preview.kind === 'text' && r.preview.json && !r.truncated;
      responseBody = {text: body, sourceText: !!r.decodedBytes && r.preview.kind === 'text', json, truncated: r.truncated};
      element('response-body-summary').textContent = `${r.decodedBytes.toLocaleString()} B${r.truncated ? '，已截断' : ''}`;
      drawResponseBody();
      const notes = [r.redirects ? `跟随了 ${r.redirects} 次重定向。` : '', r.saved ? '完整正文已保存。' : '',
        r.truncated && r.preview.kind !== 'disabled' ? '预览已截断，响应读取成功。' : ''].filter(Boolean);
      notice.textContent = notes.join(' ');
      notice.hidden = !notes.length;
      if (r.decodedBytes && r.preview.kind === 'text') preview.prepare({text: r.preview.text, contentType, truncated: r.truncated});
      element('response-meta').textContent = `${r.headers.length} 个响应头`;
      element('body-title').hidden = element('response-body').hidden = r.preview.kind === 'events' && r.decodedBytes > 0;
      result.hidden = false;
      break;
    }
  }
  if (message.type !== 'events') refreshSummary();
  syncButtons();
});
vscode.postMessage({ type: 'ready' });
url.focus();
