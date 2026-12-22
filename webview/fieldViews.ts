import {canInspect, jsonFields} from '../src/tools/hoverPolicy';
import {projectLineEndings} from '../src/lineEndings';
import type {Pair} from '../src/protocol';
import type {FieldHover} from './fieldHover';
import {DEFAULT_HIGHLIGHT_PREFERENCES, findHighlightRanges, highlightLimitNotice, type HighlightPreferences, type HighlightRange} from '../src/highlight';

/** Creates ordered editable fields without using the clipboard, storage or host messages. */
export function editPairs(root: HTMLElement, label: string, hover: FieldHover) {
  const rows = document.createElement('div');
  const add = document.createElement('button');
  add.type = 'button'; add.className = 'secondary'; add.textContent = `添加 ${label}`;
  const entries = new Map<HTMLElement, () => Pair>();
  function addRow(initial?: Pair): HTMLInputElement {
    const row = document.createElement('div'); row.className = 'pair';
    const key = document.createElement('input'); const value = document.createElement('input');
    if (initial) [key.value, value.value] = initial;
    key.placeholder = '名称'; value.placeholder = '值';
    for (const field of [key, value]) {field.spellcheck = false; field.autocomplete = 'off'; field.setAttribute('aria-label', `${label} ${field.placeholder}`);}
    const read = (): Pair => [label === 'Query' ? key.value : key.value.trim(), value.value];
    hover.pair(key, value);
    const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '×'; remove.setAttribute('aria-label', `删除 ${label} 字段`);
    remove.onclick = () => {hover.dismiss(); entries.delete(row); row.remove(); add.disabled = false; add.focus(); root.dispatchEvent(new Event('input', {bubbles: true}));};
    row.append(key, value, remove); rows.append(row); entries.set(row, read);
    add.disabled = entries.size >= 100;
    return key;
  }
  add.onclick = () => addRow().focus();
  root.append(rows, add); addRow();
  return {
    read: () => Array.from(entries.values(), read => read()).filter(([key, value]) => key !== '' || value !== ''),
    restore(values: readonly Pair[]): void {
      hover.dismiss(); entries.clear(); rows.replaceChildren();
      values.forEach(pair => addRow(pair));
      if (!values.length) addRow();
    }
  };
}

function token(raw: string, key: string, value: string, hover: FieldHover): Node {
  if (!canInspect(key, value)) return document.createTextNode(raw);
  const field = document.createElement('span'); field.className = 'inspectable'; field.tabIndex = 0;
  field.textContent = raw; hover.bind(field, () => [key, value]); return field;
}

function appendHighlighted(content: DocumentFragment, text: string, offset: number, ranges: readonly HighlightRange[]): void {
  let cursor = 0;
  for (const range of ranges) {
    const start = Math.max(offset, range.start);
    const end = Math.min(offset + text.length, range.end);
    if (start >= end) continue;
    const localStart = start - offset;
    const localEnd = end - offset;
    content.append(text.slice(cursor, localStart));
    const mark = document.createElement('mark');
    mark.className = `vscpost-highlight vscpost-highlight-${range.category}`;
    if (range.strong) mark.classList.add('vscpost-highlight-strong');
    mark.textContent = text.slice(localStart, localEnd);
    content.append(mark); cursor = localEnd;
  }
  content.append(text.slice(cursor));
}

function appendSource(content: DocumentFragment, source: string, start: number, end: number, ranges: readonly HighlightRange[], showLineEndings: boolean): void {
  const text = source.slice(start, end);
  if (!showLineEndings) {appendHighlighted(content, text, start, ranges); return;}
  for (const segment of projectLineEndings(text).segments) {
    if (segment.kind === 'text') {appendHighlighted(content, segment.text, start + segment.sourceStart, ranges); continue;}
    const marker = document.createElement('span');
    marker.className = 'line-ending-marker'; marker.setAttribute('aria-hidden', 'true');
    marker.dataset.label = segment.ending === 'crlf' ? '\\r\\n' : segment.ending === 'cr' ? '\\r' : '\\n';
    content.append(marker, text.slice(segment.sourceStart, segment.sourceEnd));
  }
}

/** Keeps original JSON text while adding safe, offset-based decorations and hover targets. */
export function renderJson(root: HTMLElement, text: string, hover: FieldHover, showLineEndings = false,
  preferences: HighlightPreferences = DEFAULT_HIGHLIGHT_PREFERENCES): void {
  const ranges = findHighlightRanges(text, preferences, true);
  root.dataset.highlightNotice = highlightLimitNotice(text, ranges.length, preferences);
  const content = document.createDocumentFragment(); let cursor = 0;
  for (const field of jsonFields(text)) {
    appendSource(content, text, cursor, field.start, ranges, showLineEndings);
    const raw = text.slice(field.start, field.end);
    const element = document.createElement('span'); element.className = 'inspectable'; element.tabIndex = 0;
    element.setAttribute('aria-label', raw); appendHighlightedTo(element, raw, field.start, ranges);
    hover.bind(element, () => [field.key, field.value]); content.append(element);
    cursor = field.end;
  }
  appendSource(content, text, cursor, text.length, ranges, showLineEndings);
  root.replaceChildren(content);
}

function appendHighlightedTo(root: HTMLElement, text: string, offset: number, ranges: readonly HighlightRange[]): void {
  const content = document.createDocumentFragment(); appendHighlighted(content, text, offset, ranges); root.append(content);
}

/** Draws line-ending labels outside the source text used by selection and search. */
export function renderText(root: HTMLElement, text: string, showLineEndings: boolean, truncated: boolean,
  preferences: HighlightPreferences = DEFAULT_HIGHLIGHT_PREFERENCES): boolean {
  const ranges = findHighlightRanges(text, preferences);
  root.dataset.highlightNotice = highlightLimitNotice(text, ranges.length, preferences);
  if (!showLineEndings) {const content = document.createDocumentFragment(); appendHighlighted(content, text, 0, ranges); root.replaceChildren(content); return false;}
  const view = projectLineEndings(text, truncated);
  const content = document.createDocumentFragment();
  for (const segment of view.segments) {
    if (segment.kind === 'text') {
      appendHighlighted(content, segment.text, segment.sourceStart, ranges);
      continue;
    }
    const marker = document.createElement('span');
    marker.className = 'line-ending-marker';
    marker.setAttribute('aria-hidden', 'true');
    marker.dataset.label = segment.ending === 'crlf' ? '\\r\\n' : segment.ending === 'cr' ? '\\r' : '\\n';
    content.append(marker, text.slice(segment.sourceStart, segment.sourceEnd));
  }
  root.replaceChildren(content);
  return view.boundaryUnknown;
}

/** Preserves duplicate response headers and leaves sensitive values as plain text. */
export function renderHeaders(root: HTMLElement, pairs: readonly Pair[], hover: FieldHover): void {
  const content = document.createDocumentFragment();
  pairs.forEach(([key, value], index) => content.append(`${index ? '\n' : ''}${key}: `, token(value, key, value, hover)));
  root.replaceChildren(content);
}
