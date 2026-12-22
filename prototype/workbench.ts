import {preview} from '../src/tools/byteView';
import {CODEC_REGISTRY} from '../src/tools/registry';
import type {CodecOperation} from '../src/tools/contract';

type RequestSection = 'query' | 'headers' | 'body' | 'auth';
type ResponseSection = 'body' | 'headers' | 'raw';
interface Field {name: string; value: string; enabled: boolean}
interface Draft {
  id: string; name: string; method: string; address: string; query: Field[];
  headers: Field[]; body: string; auth: string;
}
interface SampleResponse {status: string; timing: number; data: Readonly<Record<string, string | boolean>>}
type LogEvent = 'started' | 'completed' | 'cancelled' | 'invalid-url';

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const URL_HOSTS = ['api.example.test', 'staging.example.test'];
const HOVER_DELAY_MS = 400;
const RESPONSE_HEADERS = {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
  'x-client-message': 'SGVsbG8sIFZTQ1Bvc3Qh'};
const DEMO_RESPONSES: Readonly<Record<string, SampleResponse>> = {
  info: {status: '200 OK', timing: 124, data: {service: 'vscpost-demo', version: '1.4.2',
    message_b64: 'SGVsbG8sIFZTQ1Bvc3Qh', message_url: '%E4%BD%A0%E5%A5%BD', tag_hex: '0x48656c6c6f', healthy: true}},
  echo: {status: '201 Created', timing: 163, data: {service: 'vscpost-demo', mode: 'echo',
    message_b64: 'SGVsbG8sIFZTQ1Bvc3Qh', accepted: true}},
  health: {status: '200 OK', timing: 42, data: {service: 'vscpost-demo', status: 'ready', healthy: true}},
};
const DRAFTS: Draft[] = [
  {id: 'info', name: '获取服务信息', method: 'GET', address: 'https://api.example.test/v1/info',
    query: [{name: 'include', value: 'metadata', enabled: true}, {name: 'lang', value: 'zh-CN', enabled: true}],
    headers: [{name: 'Accept', value: 'application/json', enabled: true}], body: '', auth: ''},
  {id: 'echo', name: '提交示例数据', method: 'POST', address: 'https://api.example.test/v1/echo', query: [],
    headers: [{name: 'Content-Type', value: 'application/json', enabled: true}], body: '{"message":"Hello"}', auth: ''},
  {id: 'health', name: '健康检查', method: 'GET', address: 'https://api.example.test/health', query: [],
    headers: [], body: '', auth: ''},
];
const ENCODER = new TextEncoder();
const OPERATION_LABELS = {encode: '编码', decode: '解码', digest: '生成摘要'} satisfies Record<CodecOperation, string>;
const SECRET_FIELD = /authorization|auth|cookie|token|secret|password|passwd|credential|api[-_\s]?key|session|signature|private[-_\s]?key/i;

function element<T extends Element>(selector: string, type: {new(): T}): T {
  const value = document.querySelector(selector);
  if (!(value instanceof type)) throw new Error(`Missing ${selector}`);
  return value;
}
function html(id: string): HTMLElement { return element(`#${id}`, HTMLElement); }
function button(id: string): HTMLButtonElement { return element(`#${id}`, HTMLButtonElement); }
function input(id: string): HTMLInputElement { return element(`#${id}`, HTMLInputElement); }
function select(id: string): HTMLSelectElement { return element(`#${id}`, HTMLSelectElement); }
function make<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}
function action(className: string, text: string, run: () => void): HTMLButtonElement {
  const node = make('button', className, text);
  node.type = 'button';
  node.addEventListener('click', run);
  return node;
}
function icon(name: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NAMESPACE, 'svg');
  const use = document.createElementNS(SVG_NAMESPACE, 'use');
  svg.classList.add('icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}
function isRequestSection(value: string | undefined): value is RequestSection {
  return value === 'query' || value === 'headers' || value === 'body' || value === 'auth';
}
function isResponseSection(value: string | undefined): value is ResponseSection {
  return value === 'body' || value === 'headers' || value === 'raw';
}

let draft = DRAFTS[0];
let activeResponse: SampleResponse | undefined = DEMO_RESPONSES.info;
let requestSection: RequestSection = 'query';
let responseSection: ResponseSection = 'body';
let selectedTool = 'base64';
let operation: CodecOperation = 'decode';
let hoverEnabled = true;
let pendingSend: number | undefined;
let nextRequest = 1;
let toastTimer: number | undefined;
let hoverTimer: number | undefined;
let hoveredElement: HTMLElement | undefined;
let resultValue: string | undefined;
const disabledTools = new Set<string>();
// TODO: Product state belongs to the workbench session service; prototype state intentionally resets on reload.
const history = [{id: 'info', time: '10:42'}, {id: 'health', time: '10:39'}];
const logs: {id: string; event: LogEvent}[] = [{id: 'DEMO-00', event: 'completed'}];
const source = element('#tool-input', HTMLTextAreaElement);
const tip = html('decode-tip');
const modal = element('#modal', HTMLDialogElement);

function refreshNavigation(): void {
  const collection = html('collection');
  collection.replaceChildren();
  for (const entry of DRAFTS) {
    const item = action('nav-item', '', () => switchDraft(entry));
    item.setAttribute('aria-current', String(draft.id === entry.id));
    item.append(make('span', `nav-method${entry.method === 'GET' ? '' : ' write'}`, entry.method),
      make('span', 'item-title', entry.name));
    collection.append(item);
  }
  const list = html('history');
  list.replaceChildren();
  for (const record of history) {
    const entry = DRAFTS.find((candidate) => candidate.id === record.id);
    if (!entry) continue;
    const item = action('nav-item history-item', '', () => switchDraft(entry));
    item.append(make('span', `nav-method history-method${entry.method === 'GET' ? '' : ' write'}`, entry.method),
      make('span', 'item-title', entry.name), make('time', '', record.time));
    list.append(item);
  }
}
function refreshDraftHeader(): void {
  html('request-name').textContent = draft.name;
  html('doc-name').textContent = draft.name;
  html('doc-method').textContent = draft.method;
  html('doc-method').classList.toggle('write', draft.method !== 'GET');
}
function switchDraft(entry: Draft): void {
  finishPending(true);
  dismissTip();
  draft = entry;
  requestSection = 'query';
  responseSection = 'body';
  activeResponse = DEMO_RESPONSES[draft.id];
  select('method').value = draft.method;
  input('address').value = draft.address;
  refreshDraftHeader();
  refreshNavigation();
  renderRequest();
  renderResponse();
}
function newDraft(): void {
  switchDraft({id: `draft-${nextRequest++}`, name: '未命名请求', method: 'GET', address: '',
    query: [], headers: [], body: '', auth: ''});
  input('address').focus();
}
function saveDraft(): void {
  if (!DRAFTS.includes(draft)) {
    draft.name = `请求 ${draft.id.split('-').at(-1) ?? ''}`;
    DRAFTS.push(draft);
  }
  refreshDraftHeader();
  refreshNavigation();
  toast('已保存到本次演示的集合');
}
function markSection(group: string, selected: string): void {
  for (const tab of html(group).querySelectorAll<HTMLButtonElement>('button[data-section]')) {
    tab.setAttribute('aria-pressed', String(tab.dataset.section === selected));
  }
}
function syncQueryCount(): void {
  html('query-count').textContent = String(draft.query.filter((field) => field.enabled && field.name.trim()).length);
}
function makeFields(fields: Field[]): HTMLElement {
  const frame = make('div');
  const table = make('table', 'field-table');
  const head = table.createTHead().insertRow();
  for (const text of ['', '键', '值']) {
    const th = make('th', '', text);
    th.scope = 'col';
    if (!text) th.setAttribute('aria-label', '启用');
    head.append(th);
  }
  const rows = table.createTBody();
  for (const [index, field] of fields.entries()) {
    const row = rows.insertRow();
    const enabled = make('input');
    enabled.type = 'checkbox';
    enabled.checked = field.enabled;
    enabled.setAttribute('aria-label', `启用第 ${index + 1} 行`);
    enabled.addEventListener('change', () => {field.enabled = enabled.checked; syncQueryCount();});
    const name = make('input', 'cell');
    name.value = field.name;
    name.spellcheck = false;
    name.setAttribute('aria-label', `第 ${index + 1} 行：键`);
    const value = make('input', 'cell');
    value.value = field.value;
    value.spellcheck = false;
    value.setAttribute('aria-label', `第 ${index + 1} 行：值`);
    function refreshCell(): void {
      dismissTip();
      value.classList.toggle('encoded-cell', candidates(field.name, field.value).length > 0);
      syncQueryCount();
    }
    name.addEventListener('input', () => {field.name = name.value; refreshCell();});
    value.addEventListener('input', () => {field.value = value.value; refreshCell();});
    row.insertCell().append(enabled);
    row.insertCell().append(name);
    row.insertCell().append(value);
    attachTip(value, () => field.name, () => field.value);
    value.classList.toggle('encoded-cell', candidates(field.name, field.value).length > 0);
  }
  frame.append(table, action('plain', '+ 添加字段', () => {
    fields.push({name: '', value: '', enabled: true});
    renderRequest();
    html('request-content').querySelectorAll<HTMLInputElement>('.cell').item(fields.length * 2 - 2)?.focus();
  }));
  return frame;
}
function renderRequest(): void {
  markSection('request-tabs', requestSection);
  syncQueryCount();
  const panel = html('request-content');
  if (requestSection === 'query' || requestSection === 'headers') {
    panel.replaceChildren(makeFields(draft[requestSection]));
    return;
  }
  if (requestSection === 'body') {
    const body = make('textarea', 'editor-input');
    body.setAttribute('aria-label', '请求正文');
    body.placeholder = '输入请求正文…';
    body.value = draft.body;
    body.addEventListener('input', () => {draft.body = body.value;});
    panel.replaceChildren(body);
    return;
  }
  const credential = make('input', 'editor-input');
  credential.type = 'password';
  credential.style.minHeight = '34px';
  credential.setAttribute('aria-label', '演示令牌');
  credential.placeholder = 'Bearer Token（演示，不会发送）';
  credential.value = draft.auth;
  credential.addEventListener('input', () => {draft.auth = credential.value;});
  panel.replaceChildren(credential);
}
function statusText(status: string, pending: boolean): void {
  const badge = html('status');
  badge.textContent = status;
  badge.classList.toggle('pending', pending);
}
function renderResponse(): void {
  dismissTip();
  markSection('response-tabs', responseSection);
  const panel = html('response-content');
  const response = activeResponse;
  const isPending = pendingSend !== undefined;
  statusText(isPending ? '发送中' : response?.status ?? '未发送', isPending || !response);
  const json = response ? JSON.stringify(response.data, null, 2) : '';
  html('timing').textContent = response ? `${response.timing} ms` : '— ms';
  html('size').textContent = response ? `${ENCODER.encode(json).length} B` : '— B';
  html('version').textContent = response ? 'HTTP/1.1' : '—';
  button('copy-response').disabled = !response;
  if (!response) {panel.replaceChildren(make('div', 'code plain-data empty', '发送后在此查看响应。')); return;}
  if (responseSection === 'raw') {panel.replaceChildren(make('pre', 'code plain-data', json)); return;}
  if (responseSection === 'headers') {
    const view = make('div', 'code');
    for (const [index, [key, value]] of Object.entries(RESPONSE_HEADERS).entries()) {
      const line = make('div', 'code-line');
      const text = make('span', 'token-line');
      text.append(make('span', 'json-key', `${key}: `), responseValue(key, value, false));
      line.append(make('span', 'line-number', String(index + 1)), text);
      view.append(line);
    }
    panel.replaceChildren(view);
    return;
  }
  const toolbar = make('div', 'code-tools');
  const kind = make('span', 'code-kind');
  kind.append(icon('code'), 'JSON 格式化');
  const hint = make('span', 'tip-line');
  hint.append(icon('spark'), hoverEnabled ? '悬停或聚焦虚线值，查看解码' : '悬浮解码已关闭');
  toolbar.append(kind, hint);
  const code = make('div', 'code');
  const map = Object.entries(response.data);
  const addLine = (lineNumber: number, content: Node | string) => {
    const line = make('div', 'code-line');
    const text = make('span', 'token-line');
    text.append(content);
    line.append(make('span', 'line-number', String(lineNumber)), text);
    code.append(line);
  };
  addLine(1, '{');
  map.forEach(([key, value], index) => {
    const nodes = document.createDocumentFragment();
    nodes.append('  ', make('span', 'json-key', JSON.stringify(key)), ': ',
      typeof value === 'string' ? responseValue(key, value, true) : make('span', 'json-other', String(value)));
    if (index + 1 < map.length) nodes.append(',');
    addLine(index + 2, nodes);
  });
  addLine(map.length + 2, '}');
  panel.replaceChildren(toolbar, code);
}
function responseValue(key: string, value: string, quote: boolean): HTMLElement {
  const rendered = quote ? JSON.stringify(value) : value;
  if (!candidates(key, value).length) return make('span', 'json-string', rendered);
  const node = action('code-value', rendered, () => queueTip(node, key, value, 0));
  node.setAttribute('aria-label', `${key}：${value}，查看可能的解码`);
  attachTip(node, () => key, () => value);
  return node;
}
function candidates(key: string, value: string) {
  if (!hoverEnabled || SECRET_FIELD.test(key.replace(/[^a-z0-9]/gi, ''))) return [];
  return CODEC_REGISTRY.detect(value, disabledTools);
}
function attachTip(target: HTMLElement, key: () => string, value: () => string): void {
  const schedule = () => queueTip(target, key(), value(), HOVER_DELAY_MS);
  target.addEventListener('pointerenter', schedule);
  target.addEventListener('pointerleave', () => {if (hoveredElement === target) dismissTip();});
  target.addEventListener('focus', schedule);
  target.addEventListener('blur', () => {if (hoveredElement === target) dismissTip();});
}
function queueTip(target: HTMLElement, key: string, value: string, delay: number): void {
  dismissTip();
  if (!hoverEnabled) return;
  hoveredElement = target;
  hoverTimer = window.setTimeout(() => {
    if (!target.isConnected) {dismissTip(); return;}
    const matches = candidates(key, value);
    if (!matches.length) {dismissTip(); return;}
    tip.replaceChildren();
    for (const match of matches) {
      tip.append(make('h3', '', `可能是 ${match.label}`), make('pre', '', match.preview));
      if (match.truncated) tip.append(make('small', '', '预览已截断'));
    }
    tip.hidden = false;
    target.setAttribute('aria-describedby', tip.id);
    const bounds = target.getBoundingClientRect();
    tip.style.left = `${Math.max(12, Math.min(bounds.left, window.innerWidth - tip.offsetWidth - 12))}px`;
    tip.style.top = `${Math.max(8, bounds.bottom + tip.offsetHeight + 12 > window.innerHeight
      ? bounds.top - tip.offsetHeight - 7 : bounds.bottom + 7)}px`;
  }, delay);
}
function dismissTip(): void {
  window.clearTimeout(hoverTimer);
  hoverTimer = undefined;
  hoveredElement?.removeAttribute('aria-describedby');
  hoveredElement = undefined;
  tip.hidden = true;
  tip.replaceChildren();
}
function toast(message: string): void {
  const node = html('toast');
  window.clearTimeout(toastTimer);
  node.textContent = message;
  node.hidden = false;
  toastTimer = window.setTimeout(() => {node.hidden = true;}, 2400);
}
async function copy(text: string | undefined): Promise<void> {
  if (text === undefined) return;
  try {
    if (!navigator.clipboard) throw new Error('Clipboard unavailable');
    await navigator.clipboard.writeText(text);
    toast('已复制');
  } catch {
    const area = make('textarea', 'editor-input');
    area.readOnly = true;
    area.setAttribute('aria-label', '待复制内容');
    area.value = text;
    showModal('复制内容', area);
    area.focus();
    area.select();
  }
}
function record(id: string, event: LogEvent): void {
  logs.unshift({id, event});
  if (logs.length > 30) logs.pop();
}
function setSendButton(pending: boolean): void {
  html('send-label').textContent = pending ? '取消' : '发送';
  document.querySelector('#send-icon')?.setAttribute('href', pending ? '#i-stop' : '#i-send');
}
let pendingId = '';
function finishPending(cancel: boolean): void {
  if (pendingSend === undefined) return;
  window.clearTimeout(pendingSend);
  pendingSend = undefined;
  if (cancel) record(pendingId, 'cancelled');
  setSendButton(false);
}
function simulateSend(event: Event): void {
  event.preventDefault();
  dismissTip();
  if (pendingSend !== undefined) {
    finishPending(true);
    renderResponse();
    toast('已取消演示请求');
    return;
  }
  const id = `DEMO-${String(nextRequest++).padStart(2, '0')}`;
  try {
    const url = new URL(draft.address);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid scheme or credentials');
  } catch {
    record(id, 'invalid-url');
    toast('请输入有效且不含凭据的 HTTP(S) 地址');
    input('address').focus();
    return;
  }
  pendingId = id;
  const target = draft;
  record(id, 'started');
  pendingSend = window.setTimeout(() => {
    finishPending(false);
    activeResponse = DEMO_RESPONSES[target.id] ?? DEMO_RESPONSES.info;
    if (DRAFTS.includes(target)) {
      history.unshift({id: target.id, time: new Intl.DateTimeFormat('zh-CN', {hour: '2-digit', minute: '2-digit', hour12: false}).format(new Date())});
      if (history.length > 4) history.pop();
      refreshNavigation();
    }
    record(id, 'completed');
    renderResponse();
  }, 650);
  setSendButton(true);
  renderResponse();
}
function toggleTools(open: boolean): void {
  html('tools').hidden = !open;
  html('layout').classList.toggle('tools-closed', !open);
  button('tools-toggle').setAttribute('aria-expanded', String(open));
  if (!open) button('tools-toggle').focus();
}
function setResult(value: string | undefined, error = ''): void {
  resultValue = value;
  const result = html('tool-result');
  result.textContent = value ?? (error || '—');
  result.classList.toggle('error', Boolean(error));
  button('copy-result').disabled = value === undefined;
}
function convert(): void {
  const plugin = CODEC_REGISTRY.get(selectedTool);
  if (!plugin || disabledTools.has(selectedTool)) return;
  const result = CODEC_REGISTRY.run(plugin.id, operation, source.value);
  if (result.kind === 'error' || result.kind === 'partial') {
    setResult(undefined, result.kind === 'error' && result.error === 'too-large' ? '输入超过 256 KiB。' : '转换失败，请检查输入。');
    return;
  }
  const view = result.kind === 'text' ? preview(result.text, 'utf8') : preview(result.bytes, operation === 'digest' ? 'hex' : 'readable');
  setResult(view.text + (view.truncated ? '（预览已截断）' : ''));
}
function renderTools(): void {
  const tools = CODEC_REGISTRY.list().filter(item => !item.privateReport);
  const plugin = tools.find((candidate) => candidate.id === selectedTool && !disabledTools.has(candidate.id)) ??
    tools.find((candidate) => !disabledTools.has(candidate.id));
  const list = html('tool-list');
  list.replaceChildren();
  for (const item of tools) {
    const tab = action('tool-tab', item.label, () => {
      selectedTool = item.id;
      operation = item.operations[0];
      renderTools();
      list.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
    });
    tab.disabled = disabledTools.has(item.id);
    tab.setAttribute('aria-pressed', String(item.id === plugin?.id));
    list.append(tab);
  }
  const operations = html('operations');
  operations.replaceChildren();
  operations.hidden = !plugin;
  source.disabled = !plugin;
  button('convert').disabled = !plugin;
  button('clear').disabled = !plugin;
  setResult(undefined);
  if (!plugin) {html('tool-note').textContent = '所有内置工具均已关闭，可在设置重新启用。'; return;}
  selectedTool = plugin.id;
  if (!plugin.operations.includes(operation)) operation = plugin.operations[0];
  for (const option of plugin.operations) {
    const control = action('', OPERATION_LABELS[option], () => {
      operation = option;
      for (const sibling of operations.querySelectorAll('button')) sibling.setAttribute('aria-pressed', String(sibling === control));
      setResult(undefined);
    });
    control.setAttribute('aria-pressed', String(option === operation));
    operations.append(control);
  }
  html('tool-note').textContent = plugin.operations.includes('digest')
    ? '摘要不可逆，仅用于兼容和校验。' : '仅在本机转换，不记录输入与结果。';
}
function updateInputSize(): void { html('input-size').textContent = `${ENCODER.encode(source.value).length} B`; }
function showModal(title: string, content: HTMLElement): void {
  dismissTip();
  html('modal-title').textContent = title;
  html('modal-body').replaceChildren(content);
  if (!modal.open) modal.showModal();
}
function check(label: string, checked: boolean, update: (value: boolean) => void): HTMLLabelElement {
  const row = make('label');
  const toggle = make('input');
  toggle.type = 'checkbox';
  toggle.checked = checked;
  toggle.addEventListener('change', () => update(toggle.checked));
  row.append(toggle, label);
  return row;
}
function showSettings(): void {
  const panel = make('div', 'preferences');
  function refreshSurfaces(): void {dismissTip(); renderRequest(); renderResponse();}
  panel.append(check('悬浮解码（400 ms）', hoverEnabled, (value) => {hoverEnabled = value; refreshSurfaces();}));
  panel.append(make('p', 'registration', '启用的内置工具 注册表 v1'));
  for (const plugin of CODEC_REGISTRY.list()) {
    if (plugin.privateReport) continue;
    panel.append(check(plugin.label, !disabledTools.has(plugin.id), (value) => {
      if (value) disabledTools.delete(plugin.id); else disabledTools.add(plugin.id);
      if (value === false && plugin.id === selectedTool) source.value = '';
      renderTools();
      updateInputSize();
      refreshSurfaces();
    }));
  }
  showModal('工作台设置', panel);
}
function showLogs(): void {
  const panel = make('div');
  panel.append(make('p', 'aside-description', '只显示演示请求编号与事件，不保留 URL、正文或转换记录。'));
  const list = make('ol', 'log-list');
  for (const log of logs) list.append(make('li', '', `${log.id}  ${log.event}`));
  panel.append(list);
  showModal('诊断日志', panel);
}
function showTemplates(): void {
  const panel = make('div', 'templates');
  const buttons = make('div', 'template-list');
  const example = make('textarea', 'editor-input');
  example.readOnly = true;
  example.setAttribute('aria-label', '客户端模板示例');
  const target = 'https://api.example.test/v1/info';
  const examples = {'Chrome Fetch': `fetch(${JSON.stringify(target)}, {\n  headers: { Accept: 'application/json' }\n});`,
    'Python Requests': `import requests\n\nresponse = requests.get(${JSON.stringify(target)}, timeout=30)`,
    cURL: `curl -H 'Accept: application/json' ${JSON.stringify(target)}`};
  for (const [label, snippet] of Object.entries(examples)) {
    buttons.append(action('tool-tab', label, () => {example.value = snippet;}));
  }
  example.value = examples['Chrome Fetch'];
  panel.append(make('p', '', '固定示例代码，不导出当前草稿或凭据。'), buttons, example,
    action('plain', '复制示例', () => {void copy(example.value);}));
  showModal('报文与代码模板', panel);
}

for (const id of ['new-side', 'new-tab']) button(id).addEventListener('click', newDraft);
button('tools-toggle').addEventListener('click', () => toggleTools(html('tools').hidden));
button('tools-close').addEventListener('click', () => toggleTools(false));
button('save').addEventListener('click', saveDraft);
button('settings').addEventListener('click', showSettings);
button('templates').addEventListener('click', showTemplates);
button('show-logs').addEventListener('click', showLogs);
button('modal-close').addEventListener('click', () => modal.close());
modal.addEventListener('close', () => html('modal-body').replaceChildren());
button('convert').addEventListener('click', convert);
button('clear').addEventListener('click', () => {source.value = ''; updateInputSize(); setResult(undefined); source.focus();});
button('copy-result').addEventListener('click', () => {void copy(resultValue);});
button('copy-response').addEventListener('click', () => {
  if (activeResponse) void copy(JSON.stringify(activeResponse.data, null, 2));
});
source.addEventListener('input', () => {updateInputSize(); setResult(undefined);});
select('method').addEventListener('change', () => {draft.method = select('method').value; refreshDraftHeader(); refreshNavigation();});
input('address').addEventListener('input', () => {draft.address = input('address').value;});
select('environment').addEventListener('change', () => {
  try {
    const address = new URL(draft.address);
    if (!URL_HOSTS.includes(address.hostname)) return;
    address.hostname = URL_HOSTS[select('environment').selectedIndex] ?? URL_HOSTS[0];
    draft.address = address.href;
    input('address').value = draft.address;
  } catch {
    // A draft can intentionally be empty or incomplete while editing.
  }
});
html('request-form').addEventListener('submit', simulateSend);
for (const tab of html('request-tabs').querySelectorAll<HTMLButtonElement>('button[data-section]')) {
  const section = tab.dataset.section;
  if (isRequestSection(section)) tab.addEventListener('click', () => {dismissTip(); requestSection = section; renderRequest();});
}
for (const tab of html('response-tabs').querySelectorAll<HTMLButtonElement>('button[data-section]')) {
  const section = tab.dataset.section;
  if (isResponseSection(section)) tab.addEventListener('click', () => {dismissTip(); responseSection = section; renderResponse();});
}
document.addEventListener('keydown', (event) => {if (event.key === 'Escape') dismissTip();});
window.addEventListener('scroll', dismissTip, {capture: true, passive: true});
window.addEventListener('resize', dismissTip);

switchDraft(draft);
renderTools();
source.value = 'SGVsbG8sIFZTQ1Bvc3Qh';
updateInputSize();
convert();
