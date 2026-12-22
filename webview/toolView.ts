import {preview, strictText, toHex, type PreviewMode} from '../src/tools/byteView';
import type {CodecOperation, DecodeIssue, ManualResult, RegisteredCodec} from '../src/tools/contract';
import type {ToolPreferences} from '../src/tools/hoverPolicy';
import {MANUAL_LIMIT, type CodecRegistry} from '../src/tools/registry';
import {DEFAULT_HIGHLIGHT_PREFERENCES, type HighlightPreferences} from '../src/highlight';
import {renderHighlightedText} from './highlightView';

const LABELS: Record<CodecOperation, string> = {encode: '编码', decode: '解码', digest: '计算摘要'};
const MODES = {readable: '可读', hex: 'Hex', utf8: 'UTF-8'};
const ISSUES: Record<DecodeIssue['code'], string> = {
  hex: '无效的十六进制字符或空白', odd: '缺少半个字节', percent: '需要 % 和两位十六进制数',
  alphabet: '无效字符或混用字母表', padding: '填充位置或数量错误', tail: '末组长度或填充位无效',
};
const ERRORS = {unsupported: '不支持此操作。', 'invalid-input': '输入无效。', 'too-large': '输入超过 256 KiB。', 'output-limit': '输出超过 768 KiB。'};
const ENCODER = new TextEncoder();

function control<Key extends keyof HTMLElementTagNameMap>(tag: Key, id: string): HTMLElementTagNameMap[Key] {
  const element = document.getElementsByTagName(tag).namedItem(id);
  if (!element) throw new Error('Missing tool control');
  return element;
}

function button(label: string, action: () => void): HTMLButtonElement {
  const item = document.createElement('button');
  item.type = 'button'; item.textContent = label; item.onclick = action;
  return item;
}

function privateReport(plugin: RegisteredCodec | undefined): boolean {
  return plugin?.apiVersion === 2 && plugin.privateReport === true;
}

function catalog(plugin: RegisteredCodec, settings: ToolPreferences): HTMLLIElement {
  const item = document.createElement('li');
  const title = document.createElement('strong'); title.textContent = plugin.label;
  const disabled = settings.disabledTools.includes(plugin.id);
  const info = document.createElement('p');
  const detection = !plugin.detect ? '仅手动' : disabled || !settings.enabled ? '悬浮识别已关闭' : '支持悬浮识别';
  const repair = plugin.apiVersion === 2 ? plugin.repairs.map(key => key === 'padding' ? '补齐填充' : '忽略空白') : [];
  info.textContent = `${plugin.id}（API v${plugin.apiVersion}），${disabled ? '已禁用' : '已启用'}。${plugin.operations.map(op => LABELS[op]).join('、')}，${detection}。` +
    (repair.length ? `兼容解码可${repair.join('、')}。` : '');
  item.append(title, info);
  return item;
}

/** All conversions and clipboard actions stay in this Webview. Only settings enter from the host. */
export function bindTools(registry: CodecRegistry): (settings: ToolPreferences, highlights?: HighlightPreferences) => void {
  const codecs = control('div', 'codec');
  const editorPanel = control('details', 'tool-editor-panel');
  const toolSummary = control('small', 'tool-summary');
  const resultSummary = control('small', 'tool-result-summary');
  const operations = control('div', 'operation');
  const source = control('textarea', 'input');
  const output = control('pre', 'output');
  const status = control('p', 'status');
  const compatible = control('input', 'compatible');
  const resultBox = control('div', 'tool-result');
  const modes = control('div', 'modes');
  const remaining = control('textarea', 'remainder');
  const targets = control('div', 'targets');
  const chain = control('button', 'chain');
  const copyHex = control('button', 'copy-hex');
  const note = control('p', 'copy-note');
  let selected: RegisteredCodec | undefined;
  let available: readonly RegisteredCodec[] = [];
  let revision = 0;
  let highlightPreferences: HighlightPreferences = DEFAULT_HIGHLIGHT_PREFERENCES;
  let resultStatus = '';

  function clearResult(): void {
    revision++;
    output.textContent = remaining.value = status.textContent = note.textContent = resultStatus = '';
    status.removeAttribute('data-warning');
    resultBox.hidden = targets.hidden = true;
    resultSummary.textContent = '尚无结果';
    chain.setAttribute('aria-expanded', 'false');
    targets.replaceChildren(); modes.replaceChildren();
    copyHex.onclick = null;
  }
  async function copy(text: string): Promise<void> {
    const current = ++revision;
    try {
      await navigator.clipboard.writeText(text);
      if (current === revision) note.textContent = '已复制。';
    } catch {
      if (current === revision) note.textContent = '复制失败，请检查剪贴板权限。';
    }
  }
  control('button', 'copy-preview').onclick = () => void copy(output.textContent ?? '');
  chain.onclick = () => {
    targets.hidden = !targets.hidden;
    chain.setAttribute('aria-expanded', String(!targets.hidden));
  };

  function addTargets(value: string | Uint8Array): void {
    for (const plugin of available) {
      if (privateReport(plugin)) continue;
      for (const op of plugin.operations) {
        // A binary source is never re-encoded from a lossy or clipped display string.
        const input = typeof value === 'string' || (plugin.apiVersion === 2 && plugin.binaryOperations.includes(op))
          ? value : strictText(value);
        if (input === undefined) continue;
        const item = button(`${plugin.label}${op === 'digest' ? '' : ' ' + LABELS[op]}`, () => {
          show(registry.run(plugin.id, op, input), op, input, plugin.label);
        });
        item.dataset.next = `${plugin.id}-${op}`;
        targets.append(item);
      }
    }
  }

  function show(result: ManualResult, op: CodecOperation, input: string | Uint8Array, label: string): void {
    clearResult();
    if (result.kind === 'error') {status.textContent = ERRORS[result.error]; return;}
    const partial = result.kind === 'partial';
    const value = result.kind === 'text' ? result.text : result.bytes;
    const bytes = typeof value === 'string' ? ENCODER.encode(value) : value;
    const info: string[] = [];
    if (partial && typeof input === 'string') {
      const issue = result.issue;
      info.push(`不完整，UTF-16 偏移 ${issue.offset}（从 0 开始），${ISSUES[issue.code]}。`);
      const tail = input.slice(issue.remainderStart);
      remaining.value = tail.slice(0, 4096);
      if (tail.length > remaining.value.length) info.push('未解码部分已截断。');
    }
    if (result.kind !== 'text') {
      for (const warning of result.warnings) info.push(warning === 'padding' ? '已补齐填充。' : '已忽略空白。');
    }
    resultBox.hidden = false;
    resultSummary.textContent = partial ? '部分结果' : '已生成';
    control('label', 'remaining').hidden = !partial;
    control('span', 'result-title').textContent = `${label} ${partial ? '已确认片段' : '结果'} (${bytes.length} B)`;
    copyHex.hidden = partial || privateReport(selected);
    if (!copyHex.hidden) copyHex.onclick = () => void copy(toHex(bytes));
    if (!partial && !privateReport(selected)) {
      if (bytes.length <= MANUAL_LIMIT) addTargets(value);
      else info.push('完整结果超过 256 KiB，无法继续转换。');
    }
    chain.hidden = !targets.childElementCount;
    function render(mode: PreviewMode): void {
      revision++;
      note.textContent = '';
      const view = preview(value, mode);
      const highlightNotice = renderHighlightedText(output, view.text, highlightPreferences);
      for (const item of Array.from(modes.children)) item.setAttribute('aria-pressed', String(item.textContent === MODES[mode]));
      resultStatus = info.join('') + (view.lossy ? 'UTF-8 预览有损，原始字节已保留。' : '') +
        (view.truncated ? '预览已截断，仅展示前 4 KiB 以内的内容。' : '');
      status.textContent = resultStatus + highlightNotice;
      status.toggleAttribute('data-warning', partial || view.lossy);
    }
    modes.hidden = typeof value === 'string' || privateReport(selected);
    if (!modes.hidden) {
      for (const mode of ['readable', 'hex', 'utf8'] as const) {
        const item = button(MODES[mode], () => render(mode));
        item.dataset.mode = mode; modes.append(item);
      }
    }
    render(typeof value === 'string' ? 'utf8' : op === 'digest' ? 'hex' : 'readable');
  }

  function select(plugin: RegisteredCodec | undefined): void {
    if (privateReport(selected) || privateReport(plugin) || !plugin) source.value = '';
    selected = plugin;
    const editor = control('div', 'tool-editor');
    editor.hidden = !plugin;
    editorPanel.hidden = !plugin;
    editorPanel.open = !!plugin;
    toolSummary.textContent = plugin?.label ?? '选择工具';
    editor.toggleAttribute('data-private', privateReport(plugin));
    control('p', 'report-note').hidden = !privateReport(plugin);
    control('label', 'repair-option').hidden = plugin?.apiVersion !== 2 || !plugin.repairs.length;
    compatible.checked = false;
    clearResult(); operations.replaceChildren();
    for (const item of Array.from(codecs.querySelectorAll('button'))) item.setAttribute('aria-pressed', String(item.dataset.codec === plugin?.id));
    if (!plugin) return;
    for (const op of plugin.operations) {
      const item = button(LABELS[op], () => show(registry.run(plugin.id, op, source.value, compatible.checked), op, source.value, plugin.label));
      item.dataset.operation = op; operations.append(item);
    }
  }
  source.oninput = compatible.onchange = clearResult;
  return (settings, highlights = highlightPreferences) => {
    highlightPreferences = highlights;
    if (!resultBox.hidden) {
      const notice = renderHighlightedText(output, output.textContent ?? '', highlightPreferences);
      status.textContent = resultStatus + notice;
    }
    const plugins = registry.list();
    control('ul', 'plugin-list').replaceChildren(...plugins.map(plugin => catalog(plugin, settings)));
    const next = plugins.filter(plugin => !settings.disabledTools.includes(plugin.id));
    if (available.length !== next.length || available.some((item, index) => item !== next[index])) clearResult();
    available = next;
    if (selected && !available.includes(selected)) select(undefined);
    codecs.replaceChildren(...available.map(plugin => {
      const item = button(plugin.label, () => {if (selected !== plugin) select(plugin); source.focus();});
      item.setAttribute('aria-controls', 'tool-editor'); item.dataset.codec = plugin.id;
      item.setAttribute('aria-pressed', String(selected === plugin));
      return item;
    }));
    if (!available.length) status.textContent = '所有工具已禁用。';
  };
}
