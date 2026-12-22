import {parseDraft, type Pair, type RequestDraft} from './protocol';

const MAX_COMMAND_LENGTH = 4 * 1024 * 1024;
const UNSUPPORTED = '仅支持单条 POSIX cURL 命令。请移除命令拼接、变量展开或重定向。';

/** Tokenizes literal POSIX words. No shell, expansion, file or process APIs are involved. */
function words(source: string): string[] {
  if (source.length > MAX_COMMAND_LENGTH || source.includes('\0')) throw new Error('命令过长或含有空字节。');
  const input = source.trim();
  const result: string[] = [];
  let quote = '', value = '', started = false;
  function finish(): void {
    if (started) result.push(value);
    if (result.length > 1024) throw new Error('参数数量超过上限。');
    value = ''; started = false;
  }
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (quote && char === quote) {quote = ''; continue;}
    if (!quote && (char === '"' || char === "'")) {quote = char; started = true; continue;}
    if (quote !== "'" && char === '\\') {
      let next = input[++i];
      if (next === '\r' && input[i + 1] === '\n') next = input[++i];
      if (next === '\n') continue;
      if (next === undefined) throw new Error('命令结尾缺少续行内容。');
      if (quote && !['"', '$', '`', '\\'].includes(next)) value += '\\';
      value += next; started = true; continue;
    }
    if (quote !== "'" && /[$`]/.test(char)) throw new Error(UNSUPPORTED);
    if (!quote && char === '|') {finish(); result.push('\0'); continue;}
    if (!quote && /[\r\n;&|<>()[\]*]/.test(char)) throw new Error('请用单引号包裹 URL 和特殊字符，仅粘贴一条命令。');
    if (!quote && /[ \t]/.test(char)) {finish(); continue;}
    value += char; started = true;
  }
  if (quote) throw new Error('引号未闭合。');
  finish(); return result;
}

/** Reads a bounded subset of cURL as data and validates the complete draft before returning it. */
export function importCurl(source: string): RequestDraft {
  let tokens = words(source);
  let stdin: string | undefined;
  // Recognize only the literal UTF-8 carrier emitted by the exporter. Never evaluate a pipeline.
  if (tokens[0] === 'printf' && tokens[1] === '%s' && tokens[3] === '\0') {
    stdin = tokens[2]; tokens = tokens.slice(4);
  }
  if (tokens.includes('\0')) throw new Error(UNSUPPORTED);
  const [program, ...args] = tokens;
  if (program !== 'curl' && program !== 'curl.exe') throw new Error('请输入以 curl 或 curl.exe 开头的命令。');
  const headers: Pair[] = [], data: string[] = [], parts: {kind: 'text'; name: string; value: string}[] = [];
  let url = '', method = '', queryMode = false, suppressType = false, globOff = false;
  function setUrl(value: string): void {
    if (url || !/^https?:\/\//i.test(value) || /[\x00-\x20\x7f]/.test(value)) throw new Error('请输入单个完整的 HTTP(S) 地址。');
    let parsed: URL;
    try {parsed = new URL(value);} catch {throw new Error('URL 格式无效。');}
    if (parsed.username || parsed.password) throw new Error('请将 URL 内的凭据移到鉴权设置。');
    url = value;
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('-')) {setUrl(arg); continue;}
    if (arg === '--globoff' || arg === '-g') {globOff = true; continue;}
    if (arg === '--get' || arg === '-G') {queryMode = true; continue;}
    if (arg === '--compressed') continue; // Transport already negotiates response compression.
    const short = /^(-[XHd])(.+)$/.exec(arg);
    const long = /^(--[a-z-]+)=([\s\S]*)$/.exec(arg);
    const option = short?.[1] ?? long?.[1] ?? arg;
    const supported = ['--url', '-X', '--request', '-H', '--header', '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--form-string'];
    if (!supported.includes(option)) throw new Error(`暂不支持此 cURL 参数${/^--?[a-zA-Z-]{1,40}$/.test(option) ? ` ${option}` : ''}。`);
    const value = short?.[2] ?? long?.[2] ?? args[++i];
    if (value === undefined) throw new Error('cURL 参数缺少值。');
    if (option === '--url') setUrl(value);
    else if (option === '-X' || option === '--request') {
      if (!value) throw new Error('请求方法不能为空。');
      method = value;
    } else if (option === '-H' || option === '--header') {
      if (value.startsWith('@')) throw new Error('请直接填写请求头。');
      const match = /^([^:;]+)(?::[ \t]*(.*)|;)$/.exec(value);
      if (!match) throw new Error('请求头格式无效。');
      if (!match[2] && !value.endsWith(';')) {
        if (match[1].toLowerCase() !== 'content-type') throw new Error('暂不支持移除客户端默认请求头。');
        suppressType = true;
      } else headers.push([match[1], match[2] ?? '']);
    } else if (option === '--form-string') {
      const at = value.indexOf('=');
      if (at < 1) throw new Error('表单项需要名称和值。');
      parts.push({kind: 'text', name: value.slice(0, at), value: value.slice(at + 1)});
    } else if (option === '--data-binary' && value === '@-' && stdin !== undefined) {
      data.push(stdin); stdin = undefined;
    } else if (option === '--data-urlencode') {
      const separator = value.indexOf('=');
      if (separator < 0 && value.includes('@')) throw new Error('请直接填写要编码的数据。');
      const name = separator > 0 ? value.slice(0, separator) + '=' : '';
      const content = value.slice(separator + 1);
      data.push(name + encodeURIComponent(content).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase()));
    } else {
      if (option !== '--data-raw' && value.startsWith('@')) throw new Error('请在请求标签页重新选择本机文件。');
      data.push(value);
    }
  }
  if (stdin !== undefined) throw new Error(UNSUPPORTED);
  if (!url || (!globOff && /[{}]|\[[^\]]*[-,][^\]]*\]/.test(url))) throw new Error('请填写单一 URL，字面量花括号请使用 --globoff。');
  if (parts.length && (data.length || queryMode || suppressType || headers.some(([key]) => key.toLowerCase() === 'content-type'))) throw new Error('Multipart 与当前数据或请求头选项冲突。');
  let body = data.length ? data.join('&') : undefined;
  if (queryMode && body !== undefined) {
    if (/[\s#]/.test(body)) throw new Error('请先编码追加到 URL 的查询参数。');
    const [address] = url.split('#'); url = address + (address.includes('?') ? '&' : '?') + body; body = undefined;
  }
  if (body !== undefined && !suppressType && !headers.some(([key]) => key.toLowerCase() === 'content-type')) headers.push(['Content-Type', 'application/x-www-form-urlencoded']);
  const draft = parseDraft({version: 2, method: method || (body !== undefined || parts.length ? 'POST' : 'GET'), url, query: [], headers, body,
    ...(parts.length ? {payload: {kind: 'multipart', parts}} : {})});
  if (!draft) throw new Error('方法、请求头或正文超出工作台支持范围。');
  return draft;
}
