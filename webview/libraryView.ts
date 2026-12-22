import {isRequestName} from '../src/protocol';
import {isRecentItem, type RecentItem, type LibraryAction} from '../src/libraryProtocol';

/** Saved metadata without a draft. */
interface Item {id: string; name: string}
/** Legacy group ID is used only for search and disambiguation. */
interface Entry extends Item {collectionId: string}
function isItem(value: unknown): value is Item {
  return !!value && typeof value === 'object' && 'id' in value && typeof value.id === 'string' && 'name' in value && isRequestName(value.name);
}
function isEntry(value: unknown): value is Entry {return isItem(value) && 'collectionId' in value && typeof value.collectionId === 'string';}
function button(label: string, action: () => void): HTMLButtonElement {
  const node = document.createElement('button');
  node.type = 'button'; node.textContent = label; node.onclick = action;
  return node;
}
function confirmButton(label: string, action: () => void): HTMLButtonElement {
  const node = button(label, () => {
    if (node.textContent === label) node.textContent = `确认${label}`;
    else {node.textContent = label; action();}
  });
  node.onblur = () => {node.textContent = label;};
  return node;
}

function node(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error('Missing history control');
  return element;
}

function replaceButton(id: string, control: HTMLButtonElement): HTMLButtonElement {
  node(id).replaceWith(control); control.id = id;
  return control;
}

/** Bind two flat lists. The Webview never receives the contents of a recent request. */
export function bindLibrary(post: (message: LibraryAction) => void): (message: unknown) => void {
  const feedback = node('library-status');
  const filter = node('filter');
  if (!(filter instanceof HTMLInputElement)) throw new Error('Missing search field');
  const search = filter;
  const saved = node('saved-requests');
  const recent = node('history');
  const toggle = node('record-history');
  const settings = node('preferences');
  const clear = replaceButton('clear-history', confirmButton('清空最近', () => post({action: 'clear'})));
  const purge = replaceButton('purge', confirmButton('清除跨会话副本', () => post({action: 'purge'})));
  const groups = new Map<string, string>();
  let entries: Entry[] = [];
  let savedSnapshot = '';
  let recentSnapshot = '';
  let currentEditor: HTMLElement | undefined;

  function selectSaved(show: boolean): void {
    node('recent-tab').setAttribute('aria-pressed', String(!show));
    node('saved-tab').setAttribute('aria-pressed', String(show));
    node('saved-pane').hidden = !show;
    node('recent-pane').hidden = show;
    feedback.textContent = '';
  }
  node('recent-tab').onclick = () => selectSaved(false);
  node('saved-tab').onclick = () => selectSaved(true);
  settings.onclick = () => {
    const panel = node('retention'); panel.hidden = !panel.hidden;
    settings.setAttribute('aria-expanded', String(!panel.hidden));
  };

  function edit(parent: HTMLElement, id: string, initial?: string): void {
    currentEditor?.remove();
    const editor = document.createElement('div'); editor.className = 'manage';
    const input = document.createElement('input');
    input.maxLength = 80; input.value = initial ?? ''; input.placeholder = '请求名称';
    input.setAttribute('aria-label', '请求名称');
    const submit = () => {
      const name = input.value.trim();
      if (!isRequestName(name)) {feedback.textContent = '请填写 1 至 80 字的名称。'; return;}
      post({action: initial ? 'rename' : 'saveRecent', id, name});
    };
    input.onkeydown = event => {
      if (event.isComposing) return;
      if (event.key === 'Enter') submit();
      if (event.key === 'Escape') editor.remove();
    };
    editor.append(input);
    if (!initial) {
      const hint = document.createElement('small'); hint.textContent = '加密保存草稿，路径和正文可能含隐私。'; editor.append(hint);
    }
    editor.append(button('保存名称', submit), button('取消', () => editor.remove()));
    if (initial) editor.append(confirmButton('删除请求', () => post({action: 'remove', id})));
    currentEditor = editor; parent.append(editor); input.focus();
    editor.scrollIntoView({block: 'nearest'});
  }

  function renderSaved(): void {
    const query = search.value.trim().toLowerCase();
    const names = new Set<string>();
    const duplicate = new Set<string>();
    for (const {name} of entries) {if (names.has(name)) duplicate.add(name); names.add(name);}
    saved.replaceChildren();
    for (const entry of entries) {
      const group = groups.get(entry.collectionId) ?? '';
      if (!`${entry.name} ${group}`.toLowerCase().includes(query)) continue;
      const row = document.createElement('div'); row.className = 'library-row';
      const title = duplicate.has(entry.name) ? `${entry.name}（${group}）` : entry.name;
      const open = button(title, () => post({action: 'open', id: entry.id})); open.dataset.open = entry.id;
      const manage = button('编辑', () => edit(row, entry.id, entry.name));
      manage.setAttribute('aria-label', `编辑 ${title}`);
      row.append(open, manage); saved.append(row);
    }
    if (!saved.childElementCount) saved.textContent = query ? '没有匹配的请求。' : '暂无已保存请求。';
  }
  search.oninput = renderSaved;

  function row(item: RecentItem): HTMLElement {
    const li = document.createElement('li'); li.dataset.recent = item.id;
    const title = document.createElement('strong'); title.textContent = `${item.method} ${item.origin}`;
    const meta = document.createElement('small');
    const kind = {session: '本次会话', encrypted: '跨会话', summary: '仅摘要'}[item.availability];
    meta.textContent = `${item.result}，${new Date(item.time).toLocaleString()}，${kind}`;
    const actions = document.createElement('div'); actions.className = 'history-actions';
    if (item.availability !== 'summary') {
      const reopen = button('重开', () => post({action: 'reopen', id: item.id})); reopen.dataset.reopen = item.id;
      const save = button('保存', () => edit(li, item.id)); save.dataset.save = item.id;
      actions.append(reopen, save);
    }
    actions.append(confirmButton('删除', () => post({action: 'forget', id: item.id})));
    li.append(title, meta, actions); return li;
  }

  return message => {
    if (!message || typeof message !== 'object' || !('type' in message)) return;
    if (message.type === 'libraryError' && 'text' in message && typeof message.text === 'string') {
      feedback.textContent = message.text; return;
    }
    if (message.type === 'recentSaved') {
      currentEditor?.remove(); feedback.textContent = '已保存，可在「已保存」中重开。'; return;
    }
    if (!('trusted' in message) || typeof message.trusted !== 'boolean') return;
    const trusted = message.trusted;
    if (message.type === 'library' && 'groups' in message && Array.isArray(message.groups) && 'entries' in message && Array.isArray(message.entries)) {
      const groupRows: unknown[] = message.groups;
      const requestRows: unknown[] = message.entries;
      if (!groupRows.every(isItem) || !requestRows.every(isEntry)) return;
      const next = JSON.stringify([trusted, groupRows, requestRows]);
      if (next === savedSnapshot) return;
      savedSnapshot = next; search.disabled = !trusted;
      groups.clear(); for (const group of groupRows) groups.set(group.id, group.name);
      entries = requestRows;
      node('saved-tab').textContent = `已保存 (${entries.length})`;
      if (trusted) renderSaved(); else saved.textContent = '请先信任工作区。';
    } else if (message.type === 'history' && 'rows' in message && Array.isArray(message.rows) &&
        'enabled' in message && typeof message.enabled === 'boolean' && 'retain' in message && typeof message.retain === 'boolean' &&
        'workspace' in message && typeof message.workspace === 'boolean' && 'warning' in message && typeof message.warning === 'string') {
      const items: unknown[] = message.rows;
      if (!items.every(isRecentItem)) return;
      const {enabled, retain, workspace} = message;
      const next = JSON.stringify([trusted, enabled, retain, workspace, message.warning, items]);
      if (next === recentSnapshot) return;
      recentSnapshot = next;
      node('history-warning').textContent = message.warning;
      node('history-summary').textContent = trusted ? `${enabled ? '记录中' : '已暂停'} (${items.length})` : '不可用';
      toggle.textContent = enabled ? '暂停记录' : '开启记录';
      toggle.onclick = () => post({action: 'record', enabled: !enabled});
      toggle.hidden = settings.hidden = clear.hidden = !trusted;
      if (!trusted) node('retention').hidden = true;
      clear.disabled = !items.length;
      settings.textContent = retain ? '跨会话保留中' : '保留设置';
      node('retention-note').textContent = !workspace ? '打开工作区后可跨会话保留。' : retain ?
        '关闭后仅停止新增，已有加密副本可单独清除。' : '仅对新请求生效。加密保存 7 天，路径和正文可能含隐私。';
      const retainButton = replaceButton('retain', retain ? button('关闭跨会话保留', () => post({action: 'retain', enabled: false})) :
        confirmButton('跨会话保留请求', () => post({action: 'retain', enabled: true})));
      retainButton.hidden = !trusted || (!workspace && !retain);
      purge.hidden = !trusted || retain || !items.some(item => item.availability === 'encrypted');
      // Preserve the name being edited when a second request completes in another tab.
      const editing = currentEditor?.closest('li')?.dataset.recent;
      const rows = items.map(item => editing === item.id && item.availability !== 'summary' && currentEditor?.parentElement ?
        currentEditor.parentElement : row(item));
      recent.replaceChildren(...rows);
      if (!rows.length) recent.textContent = trusted ? '暂无历史记录。' : message.warning ? '' : '请先信任工作区。';
    }
  };
}
