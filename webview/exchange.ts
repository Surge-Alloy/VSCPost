import {exportSnippet, presetHeaders, type Client} from '../src/clientSnippets';
import {importCurl} from '../src/curlImport';
import type {Pair, RequestDraft} from '../src/protocol';

/** Wires local exchange actions without access to sending, storage or file grants. */
export function bindExchange(read: () => RequestDraft | undefined, apply: (draft: RequestDraft) => void,
    headerFields: {read(): Pair[]; restore(values: Pair[]): void}): void {
  const input = document.getElementsByTagName('textarea').namedItem('curl-input');
  const output = document.getElementsByTagName('textarea').namedItem('snippet-output');
  const status = document.getElementById('exchange-status');
  if (!input || !output || !status) throw new Error('Missing exchange controls');
  function action(id: string, run: () => void): void {
    const button = document.getElementById(id);
    if (!button || !status || !output) throw new Error('Missing exchange action');
    button.onclick = () => {
      output.value = ''; output.hidden = true; status.textContent = '';
      try {run();} catch (error) {status.textContent = error instanceof Error ? error.message : '转换失败。';}
    };
  }
  for (const client of ['python', 'fetch'] as const) action(`preset-${client}`, () => {
    const fields = presetHeaders(client, headerFields.read());
    if (fields.length > 100) throw new Error('请求头数量超过上限。');
    headerFields.restore(fields); status.textContent = '预设已添加到请求头。';
  });
  const clients: Client[] = ['fetch', 'python', 'curl'];
  for (const client of clients) action(`export-${client}`, () => {
    const draft = read(); if (!draft) throw new Error('请先检查草稿中的地址、参数与鉴权字段。');
    const {code, notes} = exportSnippet(draft, client);
    output.hidden = false; output.value = code; output.focus(); output.select();
    status.textContent = notes.join(' ') || '已选中代码，可直接复制。';
  });
  action('import-curl', () => {
    const draft = importCurl(input.value);
    apply(draft); input.value = ''; status.textContent = '已导入当前草稿。检查后可点击发送。';
  });
}
