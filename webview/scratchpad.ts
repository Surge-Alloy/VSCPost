import './scratchpad.css';
import {FieldHover} from './fieldHover';
import {isToolPreferences} from '../src/tools/hoverPolicy';
import {
  isEntryList,
  isNote,
  PAD_LIMIT,
  type ClipboardCaptureMessage,
  type Entry,
  type PadAction,
  type SelectionCaptureMessage,
  type Shelf,
} from '../src/scratchpadProtocol';
import {installSelectionCapture} from './selectionCapture';

type ShelfFilter = 'all' | Shelf;
type PendingAction = PadAction | ClipboardCaptureMessage;

interface InlineEditState {
  readonly shelf: Shelf;
  readonly entry: Entry;
  title: string;
  text: string;
}

const MIN_COMPOSE_ROWS = 2;
const MAX_COMPOSE_ROWS = 5;
const MAX_PREVIEW_LINES = 3;
const MAX_EXPANDED_ROWS = 16;
const MAX_EDIT_ROWS = 10;

declare function acquireVsCodeApi(): {
  postMessage(message: PadAction | ClipboardCaptureMessage | SelectionCaptureMessage | 'ready' | 'dismissHint'): void;
};

function control<K extends keyof HTMLElementTagNameMap>(tag: K, id: string): HTMLElementTagNameMap[K] {
  const field = document.getElementsByTagName(tag).namedItem(id);
  if (!field) throw new Error(`Missing scratchpad control ${id}`);
  return field;
}

const host = acquireVsCodeApi();
const hover = new FieldHover();
const root = control('main', 'scratchpad');
const hint = control('div', 'hint');
const quickComposer = control('form', 'quick-composer');
const quickTitle = control('input', 'quick-title');
const quickText = control('textarea', 'quick-text');
const quickShelfSession = control('button', 'quick-shelf-session');
const quickShelfWorkspace = control('button', 'quick-shelf-workspace');
const pasteClipboard = control('button', 'paste-clipboard');
const quickSave = control('button', 'quick-save');
const status = control('div', 'status');
const padSearch = control('input', 'pad-search');
const shelfFilterBar = control('div', 'shelf-filter');
const filterTabs: readonly HTMLButtonElement[] = [
  control('button', 'filter-all'),
  control('button', 'filter-session'),
  control('button', 'filter-workspace'),
];
const searchEmpty = control('p', 'search-empty');
const clear = control('button', 'clear');
const workspaceLifetime = control('span', 'workspace-lifetime');
const sections: Record<Shelf, HTMLElement> = {
  session: control('section', 'session-list'),
  workspace: control('section', 'workspace-list'),
};
const lists: Record<Shelf, HTMLDivElement> = {
  session: control('div', 'session-entries'),
  workspace: control('div', 'workspace-entries'),
};
const counts: Record<Shelf, HTMLElement> = {
  session: control('span', 'session-count'),
  workspace: control('span', 'workspace-count'),
};
hover.pair(quickTitle, quickText);

let composeShelf: Shelf = 'session';
let activeFilter: ShelfFilter = 'all';
let searchQuery = '';
let reason = '正在加载…';
let pending: PendingAction | undefined;
let inlineEdit: InlineEditState | undefined;
let workspaceEntriesLoaded = false;
let entries: Record<Shelf, Entry[]> = {session: [], workspace: []};
const expandedIds = new Set<string>();
let noticeTimer: number | undefined;
let confirmation: HTMLButtonElement | undefined;
let confirmTimer: number | undefined;
let copyFlashButton: HTMLButtonElement | undefined;
let copyFlashTimer: number | undefined;

function entryKey(shelf: Shelf, id: string): string {
  return `${shelf}:${id}`;
}

function lineCountOf(value: string): number {
  return value.split(/\r\n|\r|\n/).length;
}

function autoGrow(area: HTMLTextAreaElement, minRows: number, maxRows: number): void {
  const lines = lineCountOf(area.value);
  area.rows = Math.max(minRows, Math.min(maxRows, lines));
  area.style.height = 'auto';
  const style = window.getComputedStyle(area);
  const lineHeight = Number.parseFloat(style.lineHeight) || 18;
  const padY = (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
  const minHeight = Math.ceil(lineHeight * minRows + padY);
  const maxHeight = Math.ceil(lineHeight * maxRows + padY + 2);
  const target = Math.max(minHeight, Math.min(maxHeight, area.scrollHeight));
  area.style.height = `${target}px`;
  area.style.overflowY = area.scrollHeight > maxHeight ? 'auto' : 'hidden';
}

function resetAutoGrow(area: HTMLTextAreaElement, minRows: number): void {
  area.rows = minRows;
  area.style.height = '';
  area.style.overflowY = 'hidden';
}

function notice(message: string, error = false): void {
  window.clearTimeout(noticeTimer);
  status.textContent = message;
  status.classList.toggle('error', error);
  if (!error && message) noticeTimer = window.setTimeout(() => {status.textContent = '';}, 2200);
}

function clearCopyFlash(): void {
  window.clearTimeout(copyFlashTimer);
  if (!copyFlashButton) return;
  copyFlashButton.textContent = '复制';
  copyFlashButton.classList.remove('copied');
  copyFlashButton = undefined;
}

function flashCopied(shelf: Shelf, id: string): void {
  clearCopyFlash();
  const card = findCard(shelf, id);
  const copyBtn = card?.querySelector<HTMLButtonElement>('button[data-action="copy"]');
  if (!copyBtn) return;
  copyBtn.textContent = '✓ 已复制';
  copyBtn.classList.add('copied');
  copyFlashButton = copyBtn;
  copyFlashTimer = window.setTimeout(clearCopyFlash, 1600);
}

function resetConfirm(): void {
  window.clearTimeout(confirmTimer);
  if (!confirmation) return;
  confirmation.textContent = confirmation.dataset.confirm ?? '';
  delete confirmation.dataset.confirm;
  confirmation = undefined;
}

function confirmed(button: HTMLButtonElement): boolean {
  const accepted = confirmation === button;
  resetConfirm();
  if (accepted) return true;
  confirmation = button;
  button.dataset.confirm = button.textContent ?? '';
  button.textContent = '确认' + button.dataset.confirm;
  confirmTimer = window.setTimeout(resetConfirm, 4000);
  return false;
}

function findCard(shelf: Shelf, id: string): HTMLElement | undefined {
  for (const child of Array.from(lists[shelf].children)) {
    if (child instanceof HTMLElement && child.dataset.entryId === id) return child;
  }
  return undefined;
}

function filterEntries(list: readonly Entry[], needle: string): Entry[] {
  if (!needle) return [...list];
  return list.filter(item =>
    item.title.toLowerCase().includes(needle) || item.text.toLowerCase().includes(needle),
  );
}

function controls(): void {
  const busy = pending !== undefined;
  counts.session.textContent = String(entries.session.length);
  counts.workspace.textContent = String(entries.workspace.length);
  if (reason && composeShelf === 'workspace') composeShelf = 'session';

  quickShelfSession.setAttribute('aria-pressed', composeShelf === 'session' ? 'true' : 'false');
  quickShelfWorkspace.setAttribute('aria-pressed', composeShelf === 'workspace' ? 'true' : 'false');
  quickShelfSession.disabled = busy;
  quickShelfWorkspace.disabled = busy || !!reason;
  quickShelfWorkspace.title = reason || '加密保存在当前工作区。';
  workspaceLifetime.textContent = reason || '工作区加密保存';

  const targetLocked = composeShelf === 'workspace' && !!reason;
  const targetFull = entries[composeShelf].length >= PAD_LIMIT;
  quickSave.disabled = busy || targetLocked || targetFull;
  pasteClipboard.disabled = busy || targetLocked || targetFull;
  pasteClipboard.title = composeShelf === 'session'
    ? '将剪贴板内容保存到临时区'
    : (reason || '将剪贴板内容保存到长期区');
  quickTitle.disabled = busy;
  quickText.disabled = busy;

  clear.hidden = entries.session.length === 0;
  clear.disabled = busy;

  for (const tab of filterTabs) {
    const selected = tab.dataset.shelfFilter === activeFilter;
    tab.setAttribute('aria-selected', selected ? 'true' : 'false');
    tab.tabIndex = selected ? 0 : -1;
  }
  sections.session.hidden = activeFilter === 'workspace';
  sections.workspace.hidden = activeFilter === 'session';

  for (const list of Object.values(lists)) {
    list.querySelectorAll<HTMLButtonElement>('button').forEach(button => {button.disabled = busy;});
    list.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('.inline-editor input, .inline-editor textarea')
      .forEach(field => {field.disabled = busy;});
  }
}

function send(action: PendingAction): void {
  if (pending) return;
  resetConfirm(); hover.dismiss(); notice('');
  pending = action;
  controls();
  host.postMessage(action);
}

function submitQuickNote(): void {
  if (pending) return;
  if (composeShelf === 'workspace' && reason) {notice(reason, true); return;}
  const note = {title: quickTitle.value, text: quickText.value};
  if (!isNote(note)) {
    notice('请输入正文，标题和正文合计不超过 16 KiB。', true);
    quickText.focus();
    return;
  }
  send({type: 'save', shelf: composeShelf, note});
}

function startInlineEdit(shelf: Shelf, entry: Entry): void {
  if (shelf === 'workspace' && reason) {notice(reason, true); return;}
  resetConfirm(); hover.dismiss(); notice('');
  inlineEdit = {shelf, entry, title: entry.title, text: entry.text};
  render();
  const card = findCard(shelf, entry.id);
  const editText = card?.querySelector<HTMLTextAreaElement>('textarea.inline-text');
  if (card) card.scrollIntoView({block: 'nearest'});
  if (editText) {
    autoGrow(editText, 2, MAX_EDIT_ROWS);
    editText.focus();
    editText.setSelectionRange(editText.value.length, editText.value.length);
  }
}

function cancelInlineEdit(restoreFocus = true): void {
  const prevShelf = inlineEdit?.shelf;
  const prevId = inlineEdit?.entry.id;
  hover.dismiss();
  inlineEdit = undefined;
  notice('');
  render();
  if (restoreFocus && prevShelf && prevId) {
    findCard(prevShelf, prevId)?.querySelector<HTMLButtonElement>('button[data-action="edit"]')?.focus();
  }
}

function submitInlineEdit(editTitle: HTMLInputElement, editText: HTMLTextAreaElement): void {
  if (!inlineEdit || pending) return;
  // Textareas normalize CRLF; title-only edits must preserve the stored source text.
  const original = inlineEdit.entry.text;
  const body = original.replace(/\r\n?/g, '\n') === editText.value ? original : editText.value;
  const note = {title: editTitle.value, text: body};
  if (!isNote(note)) {
    notice('请输入正文，标题和正文合计不超过 16 KiB。', true);
    editText.focus();
    return;
  }
  send({type: 'save', shelf: inlineEdit.shelf, id: inlineEdit.entry.id, note});
}

function actionButton(
  label: string,
  actionName: string,
  onClick: (target: HTMLButtonElement) => void,
  extraClass?: string,
  tooltip?: string,
): HTMLButtonElement {
  const node = document.createElement('button');
  node.type = 'button';
  node.textContent = label;
  node.dataset.action = actionName;
  if (extraClass) node.className = extraClass;
  if (tooltip) node.title = tooltip;
  node.onclick = () => onClick(node);
  return node;
}

function copyEntry(shelf: Shelf, id: string): void {
  send({type: 'copy', shelf, id});
}

function applyPreviewExpansion(
  body: HTMLTextAreaElement,
  toggle: HTMLButtonElement,
  lineCount: number,
  expanded: boolean,
): void {
  body.classList.toggle('is-expanded', expanded);
  toggle.textContent = expanded ? '收起' : '展开';
  toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  if (expanded) {
    body.rows = Math.min(Math.max(lineCount, MAX_PREVIEW_LINES + 1), MAX_EXPANDED_ROWS);
    autoGrow(body, Math.min(lineCount, MAX_EXPANDED_ROWS), MAX_EXPANDED_ROWS);
  } else {
    body.style.height = '';
    body.style.overflowY = '';
    body.rows = Math.min(lineCount, MAX_PREVIEW_LINES);
  }
}

function refreshCardLayouts(): void {
  for (const card of Array.from(root.querySelectorAll<HTMLElement>('article.pad-card'))) {
    const editText = card.querySelector<HTMLTextAreaElement>('textarea.inline-text');
    if (editText) {
      autoGrow(editText, 2, MAX_EDIT_ROWS);
      continue;
    }
    const body = card.querySelector<HTMLTextAreaElement>('textarea.card-body');
    const toggle = card.querySelector<HTMLButtonElement>('button.expand-toggle');
    if (!body || !toggle) continue;
    const expanded = body.classList.contains('is-expanded');
    const lines = lineCountOf(body.value);
    if (expanded) {
      autoGrow(body, Math.min(lines, MAX_EXPANDED_ROWS), MAX_EXPANDED_ROWS);
      toggle.hidden = false;
    } else {
      const overflows = lines > MAX_PREVIEW_LINES ||
        body.scrollWidth > body.clientWidth + 1 ||
        body.scrollHeight > body.clientHeight + 1;
      toggle.hidden = !overflows;
    }
  }
}

function buildInlineEditCard(edit: InlineEditState): HTMLElement {
  const card = document.createElement('article');
  card.className = 'pad-card is-editing';
  card.dataset.shelf = edit.shelf;
  card.dataset.entryId = edit.entry.id;

  const form = document.createElement('form');
  form.className = 'inline-editor';
  form.noValidate = true;

  const editTitle = document.createElement('input');
  editTitle.className = 'inline-title';
  editTitle.placeholder = '标题（可选）';
  editTitle.setAttribute('aria-label', '条目标题');
  editTitle.maxLength = 80;
  editTitle.autocomplete = 'off';
  editTitle.spellcheck = false;
  editTitle.value = edit.title;

  const editText = document.createElement('textarea');
  editText.className = 'inline-text';
  editText.placeholder = '输入或粘贴正文';
  editText.setAttribute('aria-label', '条目正文');
  editText.rows = Math.max(2, Math.min(MAX_EDIT_ROWS, lineCountOf(edit.text)));
  editText.spellcheck = false;
  editText.required = true;
  editText.value = edit.text;
  editText.dataset.entryId = edit.entry.id;

  hover.pair(editTitle, editText);

  editTitle.addEventListener('input', () => {
    if (inlineEdit && inlineEdit.entry.id === edit.entry.id) inlineEdit.title = editTitle.value;
  });
  editText.addEventListener('input', () => {
    if (inlineEdit && inlineEdit.entry.id === edit.entry.id) inlineEdit.text = editText.value;
    autoGrow(editText, 2, MAX_EDIT_ROWS);
  });

  const onEditKey = (event: KeyboardEvent) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      submitInlineEdit(editTitle, editText);
      return;
    }
    if (event.key === 'Escape') {
      const tip = document.getElementById('decode-tip');
      if (tip && !tip.hidden) {
        hover.dismiss();
        return;
      }
      event.preventDefault();
      cancelInlineEdit(true);
    }
  };
  editTitle.addEventListener('keydown', onEditKey);
  editText.addEventListener('keydown', onEditKey);

  const actions = document.createElement('div');
  actions.className = 'buttons';
  const saveBtn = document.createElement('button');
  saveBtn.type = 'submit';
  saveBtn.className = 'primary compact-btn inline-save';
  saveBtn.textContent = '保存';
  const cancelBtn = actionButton('取消', 'cancel', () => cancelInlineEdit(true), 'compact-btn inline-cancel');
  actions.append(saveBtn, cancelBtn);

  form.onsubmit = event => {
    event.preventDefault();
    submitInlineEdit(editTitle, editText);
  };
  form.append(editTitle, editText, actions);
  card.append(form);
  return card;
}

function buildViewCard(shelf: Shelf, entry: Entry): HTMLElement {
  const {id} = entry;
  const key = entryKey(shelf, id);
  const lineCount = lineCountOf(entry.text);
  const expanded = expandedIds.has(key);

  const card = document.createElement('article');
  card.className = 'pad-card';
  card.dataset.shelf = shelf;
  card.dataset.entryId = id;

  const preview = document.createElement('div');
  preview.className = 'preview';

  const label = document.createElement('input');
  label.className = 'card-title';
  label.readOnly = true;
  label.value = entry.title;
  label.hidden = !entry.title;
  label.setAttribute('aria-label', '条目标题');

  const body = document.createElement('textarea');
  body.className = 'card-body';
  body.readOnly = true;
  body.value = entry.text;
  body.rows = expanded
    ? Math.min(Math.max(lineCount, MAX_PREVIEW_LINES + 1), MAX_EXPANDED_ROWS)
    : Math.min(lineCount, MAX_PREVIEW_LINES);
  body.classList.toggle('is-expanded', expanded);
  body.setAttribute('aria-label', '条目正文');
  body.spellcheck = false;
  body.dataset.entryId = id;
  body.setAttribute('aria-description', '点击复制按钮、右键或按 Shift+F10 复制整条原文；Ctrl+C 复制选中内容。');
  body.addEventListener('contextmenu', event => {
    event.preventDefault();
    copyEntry(shelf, id);
  });
  body.addEventListener('keydown', event => {
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault();
      copyEntry(shelf, id);
    }
  });

  hover.pair(label, body);
  preview.append(label, body);

  const footer = document.createElement('div');
  footer.className = 'card-footer';

  const expandBtn = document.createElement('button');
  expandBtn.type = 'button';
  expandBtn.className = 'link-btn expand-toggle';
  expandBtn.textContent = expanded ? '收起' : '展开';
  expandBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  expandBtn.hidden = !expanded && lineCount <= MAX_PREVIEW_LINES;
  expandBtn.onclick = () => {
    const next = !expandedIds.has(key);
    if (next) expandedIds.add(key);
    else expandedIds.delete(key);
    applyPreviewExpansion(body, expandBtn, lineCount, next);
    if (!next) refreshCardLayouts();
  };

  const actions = document.createElement('div');
  actions.className = 'buttons';
  actions.append(
    actionButton('复制', 'copy', () => copyEntry(shelf, id), 'copy-btn', '复制完整原文'),
    actionButton('编辑', 'edit', () => startInlineEdit(shelf, entry)),
  );
  if (shelf === 'session' && !reason) {
    actions.append(actionButton('转长期', 'promote', () => {
      if (inlineEdit?.shelf === 'session' && inlineEdit.entry.id === id) inlineEdit = undefined;
      send({type: 'promote', id});
    }, undefined, '转为长期保存'));
  }
  actions.append(actionButton('删除', 'remove', target => {
    if (confirmed(target)) send({type: 'remove', shelf, id});
  }, 'danger-btn'));

  footer.append(expandBtn, actions);
  card.append(preview, footer);
  return card;
}

function renderShelf(shelf: Shelf, filtered: readonly Entry[], needle: string, totalVisibleMatches: number): void {
  const nodes = document.createDocumentFragment();
  for (const entry of filtered) {
    if (inlineEdit && inlineEdit.shelf === shelf && inlineEdit.entry.id === entry.id) {
      nodes.append(buildInlineEditCard(inlineEdit));
    } else {
      nodes.append(buildViewCard(shelf, entry));
    }
  }
  if (!filtered.length) {
    if (needle) {
      if (totalVisibleMatches > 0) {
        const empty = document.createElement('p');
        empty.className = 'empty';
        empty.textContent = '该区无匹配条目。';
        nodes.append(empty);
      }
    } else {
      const empty = document.createElement('p');
      empty.className = 'empty';
      empty.textContent = shelf === 'session'
        ? '输入或粘贴内容按 Ctrl+Enter 秒存，或在编辑器/抓包页按 Ctrl+K Ctrl+G 速收选区。'
        : reason || '还没有长期保存的文本。';
      nodes.append(empty);
    }
  }
  lists[shelf].replaceChildren(nodes);
}

function pruneExpanded(): void {
  const valid = new Set<string>();
  for (const entry of entries.session) valid.add(entryKey('session', entry.id));
  for (const entry of entries.workspace) valid.add(entryKey('workspace', entry.id));
  for (const key of expandedIds) {
    if (!valid.has(key)) expandedIds.delete(key);
  }
}

function render(): void {
  hover.dismiss();
  resetConfirm();
  clearCopyFlash();
  pruneExpanded();

  const needle = searchQuery.trim().toLowerCase();
  const filteredSession = filterEntries(entries.session, needle);
  const filteredWorkspace = filterEntries(entries.workspace, needle);
  const totalVisibleMatches =
    (activeFilter === 'workspace' ? 0 : filteredSession.length) +
    (activeFilter === 'session' ? 0 : filteredWorkspace.length);

  searchEmpty.hidden = !needle || totalVisibleMatches > 0;
  renderShelf('session', filteredSession, needle, totalVisibleMatches);
  renderShelf('workspace', filteredWorkspace, needle, totalVisibleMatches);
  controls();
  window.requestAnimationFrame(refreshCardLayouts);
}

function maybeLoadWorkspace(): void {
  if (!reason && !workspaceEntriesLoaded && !pending) send({type: 'list', shelf: 'workspace'});
}

function setFilter(next: ShelfFilter, moveFocus = false): void {
  if (activeFilter === next) return;
  activeFilter = next;
  render();
  if (moveFocus) {
    filterTabs.find(tab => tab.dataset.shelfFilter === next)?.focus();
  }
}

quickShelfSession.onclick = () => {
  composeShelf = 'session';
  controls();
};
quickShelfWorkspace.onclick = () => {
  if (reason) {notice(reason, true); return;}
  composeShelf = 'workspace';
  controls();
};
pasteClipboard.onclick = () => {
  if (composeShelf === 'workspace' && reason) {notice(reason, true); return;}
  send({type: 'captureClipboard', shelf: composeShelf});
};
quickText.addEventListener('input', () => {
  if (!quickText.value) resetAutoGrow(quickText, MIN_COMPOSE_ROWS);
  else autoGrow(quickText, MIN_COMPOSE_ROWS, MAX_COMPOSE_ROWS);
});
const onQuickKey = (event: KeyboardEvent) => {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault();
    submitQuickNote();
  }
};
quickTitle.addEventListener('keydown', onQuickKey);
quickText.addEventListener('keydown', onQuickKey);
quickComposer.onsubmit = event => {
  event.preventDefault();
  submitQuickNote();
};

padSearch.addEventListener('input', () => {
  searchQuery = padSearch.value;
  render();
});

for (const tab of filterTabs) {
  tab.onclick = () => {
    const key = tab.dataset.shelfFilter;
    if (key === 'all' || key === 'session' || key === 'workspace') setFilter(key);
  };
}
shelfFilterBar.addEventListener('keydown', event => {
  const target = event.target;
  if (!(target instanceof HTMLButtonElement)) return;
  const idx = filterTabs.indexOf(target);
  if (idx < 0) return;
  let nextIdx: number | undefined;
  switch (event.key) {
    case 'ArrowRight': nextIdx = (idx + 1) % filterTabs.length; break;
    case 'ArrowLeft': nextIdx = (idx - 1 + filterTabs.length) % filterTabs.length; break;
    case 'Home': nextIdx = 0; break;
    case 'End': nextIdx = filterTabs.length - 1; break;
    default: return;
  }
  event.preventDefault();
  const nextKey = filterTabs[nextIdx].dataset.shelfFilter;
  if (nextKey === 'all' || nextKey === 'session' || nextKey === 'workspace') setFilter(nextKey, true);
});

clear.onclick = () => {
  if (confirmed(clear)) {
    if (inlineEdit?.shelf === 'session') inlineEdit = undefined;
    send({type: 'clear'});
  }
};
control('button', 'dismiss').onclick = () => {hint.hidden = true; host.postMessage('dismissHint');};

if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(() => refreshCardLayouts()).observe(root);
}

window.addEventListener('message', (event: MessageEvent<unknown>) => {
  const raw = event.data;
  if (!raw || typeof raw !== 'object' || !('type' in raw)) return;

  if (raw.type === 'settings' && 'preferences' in raw && isToolPreferences(raw.preferences) &&
      'reason' in raw && typeof raw.reason === 'string' && 'hint' in raw && typeof raw.hint === 'boolean') {
    hover.configure(raw.preferences);
    hint.hidden = !raw.hint;
    if (reason !== raw.reason) {
      const wasLocked = !!reason;
      reason = raw.reason;
      if (reason) {
        workspaceEntriesLoaded = false;
        entries.workspace = [];
        if (composeShelf === 'workspace') composeShelf = 'session';
        if (inlineEdit?.shelf === 'workspace') inlineEdit = undefined;
      } else if (wasLocked) {
        workspaceEntriesLoaded = false;
      }
      render();
      maybeLoadWorkspace();
    }
    return;
  }

  if (raw.type === 'sync' && 'shelf' in raw && (raw.shelf === 'session' || raw.shelf === 'workspace') &&
      'entries' in raw && isEntryList(raw.entries)) {
    if (raw.shelf === 'workspace' && reason) return;
    entries[raw.shelf] = raw.entries;
    if (raw.shelf === 'workspace') workspaceEntriesLoaded = true;
    if (inlineEdit && inlineEdit.shelf === raw.shelf &&
        !raw.entries.some(item => item.id === inlineEdit?.entry.id)) {
      inlineEdit = undefined;
    }
    render();
    return;
  }

  if (!pending) return;

  if (raw.type === 'error' && 'message' in raw && typeof raw.message === 'string') {
    const failedAction = pending;
    pending = undefined;
    if (failedAction.type === 'list' && failedAction.shelf === 'workspace') workspaceEntriesLoaded = true;
    controls();
    notice(raw.message, true);
    maybeLoadWorkspace();
    return;
  }

  if (raw.type !== 'done' || !('action' in raw) || raw.action !== pending.type || !('shelf' in raw) ||
      (raw.shelf !== 'workspace' && raw.shelf !== 'session')) return;
  const action = pending;
  pending = undefined;

  if (action.type === 'copy') {
    controls();
    flashCopied(action.shelf, action.id);
    notice('已复制原文');
    maybeLoadWorkspace();
    return;
  }

  if (!('entries' in raw) || !isEntryList(raw.entries) || (raw.shelf === 'workspace' && reason)) {
    controls();
    notice('无法读取该区域，请重试。', true);
    return;
  }

  entries[raw.shelf] = raw.entries;
  if ((action.type === 'list' || action.type === 'save' || action.type === 'captureClipboard') &&
      action.shelf === 'workspace') {
    workspaceEntriesLoaded = true;
  }
  if (action.type === 'promote') {
    workspaceEntriesLoaded = false;
    notice('已转为长期');
    render();
    maybeLoadWorkspace();
    return;
  }
  if (action.type === 'save') {
    if (action.id !== undefined) {
      inlineEdit = undefined;
    } else {
      quickTitle.value = '';
      quickText.value = '';
      resetAutoGrow(quickText, MIN_COMPOSE_ROWS);
      if (activeFilter !== 'all' && activeFilter !== raw.shelf) activeFilter = 'all';
    }
    notice('已保存');
  } else if (action.type === 'captureClipboard') {
    if (activeFilter !== 'all' && activeFilter !== raw.shelf) activeFilter = 'all';
    notice('已从剪贴板保存');
  } else if (action.type === 'remove' && inlineEdit?.shelf === action.shelf && inlineEdit.entry.id === action.id) {
    inlineEdit = undefined;
  }
  render();
  maybeLoadWorkspace();
});

host.postMessage('ready');
send({type: 'list', shelf: 'session'});
installSelectionCapture((shelf, selected) => host.postMessage({type: 'captureSelection', shelf, text: selected}));
