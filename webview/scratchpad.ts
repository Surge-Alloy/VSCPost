import './scratchpad.css';
import {installCollapsible} from './collapsible';
import {FieldHover} from './fieldHover';
import {isToolPreferences} from '../src/tools/hoverPolicy';
import {isEntryList, isNote, PAD_LIMIT, type Entry, type PadAction, type Shelf} from '../src/scratchpadProtocol';
import type {SelectionCaptureMessage} from '../src/scratchpadProtocol';
import {installSelectionCapture} from './selectionCapture';

declare function acquireVsCodeApi(): {postMessage(message: PadAction | SelectionCaptureMessage | 'ready' | 'dismissHint'): void};

function control<K extends keyof HTMLElementTagNameMap>(tag: K, id: string): HTMLElementTagNameMap[K] {
  const field = document.getElementsByTagName(tag).namedItem(id);
  if (!field) throw new Error(`Missing scratchpad control ${id}`);
  return field;
}

installCollapsible(document.querySelector('main')!, 'fold-controls', 'scratchpad');
const host = acquireVsCodeApi();
const hover = new FieldHover();
const editor = control('form', 'editor');
const title = control('input', 'title');
const text = control('textarea', 'text');
const clear = control('button', 'clear');
const status = control('div', 'status');
const hint = control('div', 'hint');
const cancel = control('button', 'cancel');
const save = control('button', 'save');
const sessionAdd = control('button', 'session-add');
const workspaceAdd = control('button', 'workspace-add');
const workspaceLifetime = control('span', 'workspace-lifetime');
const sections: Record<Shelf, HTMLDetailsElement> = {
  session: control('details', 'session-list'),
  workspace: control('details', 'workspace-list'),
};
const lists: Record<Shelf, HTMLDivElement> = {
  session: control('div', 'session-entries'),
  workspace: control('div', 'workspace-entries'),
};
const counts: Record<Shelf, HTMLElement> = {
  session: control('small', 'session-count'),
  workspace: control('small', 'workspace-count'),
};
hover.pair(title, text);

let editShelf: Shelf = 'session';
let reason = '正在加载…';
let pending: PadAction | undefined;
let editing: Entry | undefined;
let workspaceEntriesLoaded = false;
let entries: Record<Shelf, Entry[]> = {session: [], workspace: []};
let noticeTimer: number | undefined;
let confirmation: HTMLButtonElement | undefined;
let confirmTimer: number | undefined;

function notice(message: string, error = false): void {
  window.clearTimeout(noticeTimer);
  status.textContent = message;
  status.classList.toggle('error', error);
  if (!error && message) noticeTimer = window.setTimeout(() => {status.textContent = '';}, 2000);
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

function controls(): void {
  const busy = pending !== undefined;
  const locked = busy || !editor.hidden;
  counts.session.textContent = String(entries.session.length);
  counts.workspace.textContent = String(entries.workspace.length);
  sessionAdd.disabled = locked || entries.session.length >= PAD_LIMIT;
  workspaceAdd.disabled = locked || !!reason || entries.workspace.length >= PAD_LIMIT;
  workspaceAdd.title = reason || '加密保存在当前工作区。';
  workspaceLifetime.textContent = reason || '加密保存在当前工作区';
  clear.hidden = entries.session.length === 0;
  clear.disabled = locked;
  for (const item of [cancel, save, title, text]) item.disabled = busy;
  for (const list of Object.values(lists)) {
    list.querySelectorAll('button').forEach(button => {button.disabled = busy;});
  }
}

function send(action: PadAction): void {
  if (pending) return;
  resetConfirm(); hover.dismiss(); notice('');
  pending = action;
  controls();
  host.postMessage(action);
}

function start(shelf: Shelf, entry?: Entry): void {
  if (shelf === 'workspace' && reason) {notice(reason, true); return;}
  resetConfirm(); hover.dismiss(); notice('');
  editShelf = shelf;
  editing = entry;
  title.value = entry?.title ?? '';
  text.value = entry?.text ?? '';
  editor.hidden = false;
  controls();
  editor.scrollIntoView({block: 'nearest'});
  text.focus();
}

function close(): void {
  hover.dismiss();
  editor.hidden = true;
  editing = undefined;
  title.value = text.value = '';
  controls();
}

function button(label: string, action: (target: HTMLButtonElement) => void): HTMLButtonElement {
  const node = document.createElement('button');
  node.type = 'button'; node.textContent = label; node.onclick = () => action(node);
  return node;
}

function copyEntry(shelf: Shelf, id: string): void {
  send({type: 'copy', shelf, id});
}

function renderShelf(shelf: Shelf): void {
  const nodes = document.createDocumentFragment();
  for (const entry of entries[shelf]) {
    const {id} = entry;
    const card = document.createElement('article');
    const preview = document.createElement('div'); preview.className = 'preview';
    const label = document.createElement('input'); label.readOnly = true; label.value = entry.title;
    label.hidden = !entry.title; label.setAttribute('aria-label', '条目标题');
    const body = document.createElement('textarea'); body.rows = 1; body.readOnly = true;
    body.value = entry.text; body.setAttribute('aria-label', '条目正文'); body.spellcheck = false;
    body.dataset.entryId = id;
    body.setAttribute('aria-description', '右键或按 Shift+F10 复制整条文本；Ctrl+C 复制选中内容。');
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
    const actions = document.createElement('div'); actions.className = 'buttons';
    actions.append(button('编辑', () => start(shelf, entry)));
    if (shelf === 'session' && !reason) actions.append(button('转为长期', () => send({type: 'promote', id})));
    actions.append(button('删除', target => {if (confirmed(target)) send({type: 'remove', shelf, id});}));
    card.append(preview, actions); nodes.append(card);
  }
  if (!entries[shelf].length) {
    const empty = document.createElement('p'); empty.className = 'empty';
    empty.textContent = shelf === 'session' ? '新建临时文本。' : reason ? '信任工作区后可长期保存。' : '还没有长期保存的文本。';
    nodes.append(empty);
  }
  lists[shelf].replaceChildren(nodes);
}

function render(): void {
  hover.dismiss(); resetConfirm();
  renderShelf('session'); renderShelf('workspace'); controls();
}

function maybeLoadWorkspace(): void {
  if (!reason && !workspaceEntriesLoaded && !pending) send({type: 'list', shelf: 'workspace'});
}

sessionAdd.onclick = () => start('session');
workspaceAdd.onclick = () => start('workspace');
cancel.onclick = () => {close(); notice(''); (editShelf === 'session' ? sessionAdd : workspaceAdd).focus();};
clear.onclick = () => {if (confirmed(clear)) send({type: 'clear'});};
control('button', 'dismiss').onclick = () => {hint.hidden = true; host.postMessage('dismissHint');};
editor.onsubmit = event => {
  event.preventDefault();
  // Textareas normalize CRLF; title-only edits must preserve the stored source text.
  const original = editing?.text;
  const body = original !== undefined && original.replace(/\r\n?/g, '\n') === text.value ? original : text.value;
  const note = {title: title.value, text: body};
  if (!isNote(note)) {notice('请输入正文，标题和正文合计不超过 16 KiB。', true); return;}
  send({type: 'save', shelf: editShelf, id: editing?.id, note});
};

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
        if (editShelf === 'workspace') close();
      } else if (wasLocked) workspaceEntriesLoaded = false;
      render();
      maybeLoadWorkspace();
    }
    return;
  }
  if (!pending) return;
  if (raw.type === 'error' && 'message' in raw && typeof raw.message === 'string') {
    const failedAction = pending;
    pending = undefined;
    if (failedAction.type === 'list' && failedAction.shelf === 'workspace') workspaceEntriesLoaded = true;
    controls(); notice(raw.message, true); maybeLoadWorkspace(); return;
  }
  if (raw.type !== 'done' || !('action' in raw) || raw.action !== pending.type || !('shelf' in raw) ||
      (raw.shelf !== 'workspace' && raw.shelf !== 'session')) return;
  const action = pending;
  pending = undefined;
  if (action.type === 'copy') {controls(); notice('已复制原文'); maybeLoadWorkspace(); return;}
  if (!('entries' in raw) || !isEntryList(raw.entries) || (raw.shelf === 'workspace' && reason)) {
    controls(); notice('无法读取该区域，请重试。', true); return;
  }
  entries[raw.shelf] = raw.entries;
  if (action.type === 'list' && action.shelf === 'workspace') workspaceEntriesLoaded = true;
  if (action.type === 'save' && action.shelf === 'workspace') workspaceEntriesLoaded = true;
  if (action.type === 'promote') {
    workspaceEntriesLoaded = false;
    notice('已转为长期');
    render();
    maybeLoadWorkspace();
    return;
  }
  if (action.type === 'save') {close(); notice('已保存');}
  render();
  maybeLoadWorkspace();
});

host.postMessage('ready');
send({type: 'list', shelf: 'session'});
installSelectionCapture((shelf, selected) => host.postMessage({type: 'captureSelection', shelf, text: selected}));
