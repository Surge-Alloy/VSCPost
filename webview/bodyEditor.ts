import {displayText} from '../src/httpMessage';
import {parseFormBody, serializeFormBody} from '../src/formBody';
import type {FileSlot, Part, StructuredBody} from '../src/bodySpec';
import {editPairs} from './fieldViews';
import type {FieldHover} from './fieldHover';
import {lineEndingEditor} from './lineEndingEditor';

// The browser normalizes CR and CRLF. Undo may restore the original display value.
function preservedText(field: HTMLTextAreaElement, original: string | undefined): string {
  const value = field.value;
  return original !== undefined && original.replace(/\r\n?/g, '\n') === value ? original : value;
}

/** Builds the four body editors and keeps inactive inputs out of the request. */
export function bodyEditor(root: HTMLElement, raw: HTMLTextAreaElement, hover: FieldHover, pick: (slot: string) => void) {
  type Mode = 'text' | StructuredBody['kind'];
  let mode: Mode = 'text';
  let original: string | undefined;
  let originalForm: string | undefined;
  let explicitEmpty = false;
  const textValue = () => preservedText(raw, original);
  const lineEndings = lineEndingEditor(raw, textValue);
  raw.addEventListener('input', () => {explicitEmpty = false;});
  let canPick = false;
  const toolbar = document.createElement('div'); toolbar.className = 'body-actions';
  const form = document.createElement('div');
  const formFields = document.createElement('div');
  const fields = editPairs(formFields, '表单', hover);
  const formOptions = document.createElement('label'); formOptions.className = 'form-encoding';
  const autoEncode = document.createElement('input'); autoEncode.type = 'checkbox'; autoEncode.checked = true;
  autoEncode.setAttribute('aria-label', '自动进行 URL 编码');
  const encodingLabel = document.createElement('span'); encodingLabel.textContent = '自动进行 URL 编码';
  formOptions.append(autoEncode, encodingLabel);
  const formPreview = document.createElement('pre'); formPreview.className = 'form-preview'; formPreview.setAttribute('aria-label', '实际发送正文');
  const rawForm = document.createElement('textarea'); rawForm.rows = 5; rawForm.setAttribute('aria-label', '原始表单正文'); rawForm.hidden = true;
  const preview = document.createElement('details');
  const summary = document.createElement('summary'); summary.textContent = '实际发送正文';
  preview.append(summary, formPreview);
  function rawValue(): string {
    return preservedText(rawForm, originalForm);
  }
  let convertForm: HTMLButtonElement;
  convertForm = button('尝试转为字段', () => {
    if (!window.confirm('解析成功后将以字段模式编辑。无法无损还原的正文会保持原样。继续吗？')) return;
    const parsed = parseFormBody(rawValue(), autoEncode.checked);
    if (!parsed) {window.alert('当前正文不能按所选编码模式无损转换，原文保持不变。'); return;}
    fields.restore(parsed); rawForm.hidden = true; formFields.hidden = false; convertForm.hidden = true;
    autoEncode.disabled = false; encodingLabel.textContent = '自动进行 URL 编码'; refreshFormPreview();
    form.dispatchEvent(new Event('input', {bubbles: true}));
  });
  convertForm.hidden = true;
  function refreshFormPreview(): void {
    formPreview.textContent = rawForm.hidden ? serializeFormBody(fields.read(), autoEncode.checked) : rawValue();
    preview.hidden = !formPreview.textContent;
  }
  autoEncode.addEventListener('change', refreshFormPreview);
  formFields.addEventListener('input', refreshFormPreview);
  rawForm.addEventListener('input', refreshFormPreview);
  form.append(formOptions, formFields, rawForm, convertForm, preview);
  refreshFormPreview();
  const multipart = document.createElement('div');
  const rows = document.createElement('div'); multipart.append(rows);
  const binary = document.createElement('div');
  const buttons = new Map<Mode, HTMLButtonElement>();
  const selectors = new Map<string, {button: HTMLButtonElement; update: (file: FileSlot) => void}>();
  const parts = new Map<HTMLElement, () => Part>();
  function button(label: string, action: () => void): HTMLButtonElement {
    const node = document.createElement('button'); node.type = 'button'; node.className = 'secondary';
    node.textContent = label; node.onclick = action; return node;
  }
  function fileField(saved?: FileSlot) {
    // Reopen restores only a display name. Each new control needs a fresh host selection.
    let granted = false;
    let file: FileSlot = {slot: crypto.randomUUID(), filename: saved?.filename ?? ''};
    const node = button(saved?.filename ? `重新选择：${saved.filename}` : '选择文件…', () => pick(file.slot));
    node.disabled = !canPick;
    selectors.set(file.slot, {button: node, update: selected => {granted = true; file = selected; node.textContent = `更换文件：${file.filename}`;}});
    return {node, read: () => file, granted: () => granted};
  }
  let single = fileField(); binary.append(single.node);
  function show(next: Mode): void {
    mode = next; hover.dismiss();
    lineEndings.setVisible(mode === 'text');
    form.hidden = mode !== 'form'; multipart.hidden = mode !== 'multipart'; binary.hidden = mode !== 'file';
    for (const [kind, control] of buttons) control.setAttribute('aria-pressed', String(kind === mode));
  }
  function modeButton(kind: Mode, label: string): void {
    const control = button(label, () => show(kind)); control.id = `body-mode-${kind}`;
    buttons.set(kind, control); toolbar.append(control);
  }
  modeButton('text', '文本'); modeButton('form', 'URL 编码表单'); modeButton('multipart', 'Multipart'); modeButton('file', '原始文件');
  const addText = button('添加文本字段', () => addRow('text'));
  const addFile = button('添加文件字段', () => addRow('file'));
  function sizeChanged(): void {addText.disabled = addFile.disabled = parts.size >= 100;}
  function addRow(kind: Part['kind'], initial?: Part): void {
    const row = document.createElement('div'); row.className = 'pair';
    const name = document.createElement('input'); name.placeholder = '字段名'; name.setAttribute('aria-label', 'Multipart 字段名');
    name.maxLength = 256; name.value = initial?.name ?? ''; row.append(name);
    const file = kind === 'file' ? fileField(initial?.kind === 'file' ? initial.file : undefined) : undefined;
    if (file) {
      hover.pair(name);
      row.append(file.node); parts.set(row, () => ({kind: 'file', name: name.value, file: file.read()}));
    } else {
      const value = document.createElement('input'); value.placeholder = '值'; value.setAttribute('aria-label', 'Multipart 值');
      value.value = initial?.kind === 'text' ? initial.value : ''; hover.pair(name, value);
      row.append(value); parts.set(row, () => ({kind: 'text', name: name.value, value: value.value}));
    }
    const remove = button('×', () => {
      if (file) selectors.delete(file.read().slot);
      hover.dismiss(); parts.delete(row); row.remove(); sizeChanged(); addText.focus();
    });
    remove.setAttribute('aria-label', '删除 Multipart 字段'); row.append(remove); rows.append(row); sizeChanged();
    if (!initial) name.focus();
  }
  multipart.append(addText, addFile); root.prepend(toolbar); root.append(form, multipart, binary); show('text');
  return {
    summary(): string {
      if (mode === 'text') return raw.value || explicitEmpty ? '文本正文' : '';
      if (mode === 'file') return single.granted() ? '文件已选择' : '文件待选择';
      return mode === 'form' ? `表单 ${fields.read().length} 项` : `Multipart ${parts.size} 项`;
    },
    read(): {body?: string; payload?: StructuredBody} {
      switch (mode) {
        case 'text': return {body: textValue() || (explicitEmpty ? '' : undefined)};
        case 'form': return {payload: {kind: 'form', fields: fields.read(), autoEncode: autoEncode.checked,
          ...(rawForm.hidden ? {} : {rawBody: rawValue()})}};
        case 'multipart': return {payload: {kind: 'multipart', parts: Array.from(parts.values(), read => read())}};
        case 'file': return {payload: {kind: 'file', file: single.read()}};
      }
    },
    restore(text: string | undefined, payload?: StructuredBody): void {
      original = text; selectors.clear(); parts.clear(); rows.replaceChildren(); raw.value = text ?? ''; explicitEmpty = text === '';
      lineEndings.refresh();
      single = fileField(payload?.kind === 'file' ? payload.file : undefined); binary.replaceChildren(single.node);
      fields.restore(payload?.kind === 'form' ? payload.fields : []);
      autoEncode.checked = payload?.kind !== 'form' || payload.autoEncode !== false;
      originalForm = payload?.kind === 'form' ? payload.rawBody : undefined;
      rawForm.value = originalForm ?? '';
      rawForm.hidden = payload?.kind !== 'form' || payload.rawBody === undefined;
      formFields.hidden = !rawForm.hidden; convertForm.hidden = rawForm.hidden; autoEncode.disabled = !rawForm.hidden;
      encodingLabel.textContent = rawForm.hidden ? '自动进行 URL 编码' : '原始正文，编码选项不适用'; refreshFormPreview();
      if (payload?.kind === 'multipart') for (const part of payload.parts) addRow(part.kind, part);
      sizeChanged(); show(payload?.kind ?? 'text');
    },
    setEnabled(enabled: boolean): void {canPick = enabled; for (const {button} of selectors.values()) button.disabled = !enabled;},
    picked(file: FileSlot): void {selectors.get(file.slot)?.update(file);},
    setLineEndings(enabled: boolean): void {lineEndings.setEnabled(enabled);}
  };
}
