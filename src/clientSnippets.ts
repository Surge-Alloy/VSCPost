import {requestUrl} from './query';
import {serializeFormBody} from './formBody';
import {canInspect} from './tools/hoverPolicy';
import type {Pair, RequestDraft} from './protocol';

/** Supported snippet clients. cURL targets POSIX shell quoting. */
export type Client = 'curl' | 'fetch' | 'python';
/** Generated text and any manual steps required to use it. */
export interface Snippet {code: string; notes: string[]}
const REDACTED = '<redacted>';
const literal = (text: string) => JSON.stringify(text);
const shellWord = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;

/** Adds conventional starting headers without replacing user-entered values. */
export function presetHeaders(client: 'fetch' | 'python', headers: Pair[]): Pair[] {
  const defaults: Pair[] = client === 'fetch' ? [['Accept', '*/*'], ['Accept-Language', 'zh-CN,zh;q=0.9']] : [['Accept', '*/*'], ['User-Agent', 'python-requests']];
  return [...headers, ...defaults.filter(([name]) => !headers.some(([key]) => key.toLowerCase() === name.toLowerCase()))];
}

/** Renders a draft without resolving environments, retrieving credentials or reading files. */
export function exportSnippet(draft: RequestDraft, client: Client): Snippet {
  const notes = new Set<string>();
  const auth = draft.auth;
  function mask(key: string, value: string): string {
    if (canInspect(key, '') && !(auth?.kind === 'apiKey' && key.toLowerCase() === auth.key.toLowerCase())) return value;
    notes.add('已遮盖鉴权或敏感字段，使用前请填写实际值。'); return REDACTED;
  }
  const maskPairs = (items: Pair[]): Pair[] => items.map(([key, value]) => [key, mask(key, value)]);
  const headers = maskPairs(draft.headers), query = maskPairs(draft.query);
  if (auth) {
    notes.add('已遮盖鉴权或敏感字段，使用前请填写实际值。');
    if (auth.kind === 'apiKey') (auth.placement === 'header' ? headers : query).push([auth.key, REDACTED]);
    else headers.push(['Authorization', `${auth.kind === 'bearer' ? 'Bearer' : 'Basic'} ${REDACTED}`]);
  }
  // Preserve existing percent escapes, separators and duplicate keys when masking embedded query values.
  const address = draft.url.trim().split('#')[0];
  const probe = address.replace(/^\{\{[\w.-]+\}\}(?=\/|\?|$)/, 'https://example.invalid');
  let parsed: URL;
  try {parsed = new URL(probe);} catch {throw new Error('请先填写 HTTP(S) URL 或 {{baseUrl}}/路径。');}
  if (!/^https?:\/\//i.test(probe) || parsed.username || parsed.password || /[\\\x00-\x20\x7f]/.test(address)) throw new Error('请输入不含内嵌凭据的 HTTP(S) 地址。');
  const q = address.indexOf('?');
  let url = q < 0 ? address : address.slice(0, q + 1) + address.slice(q + 1).split('&').map(part => {
    if (!part) return part;
    const rawKey = part.split('=', 1)[0];
    let key = '';
    new URLSearchParams(`${rawKey}=x`).forEach((_value, name) => {key = name;});
    return mask(key, '') === REDACTED ? `${rawKey}=${encodeURIComponent(REDACTED)}` : part;
  }).join('&');
  url = requestUrl({url, query});
  let body = draft.body;
  let parts: Pair[] | undefined;
  const payload = draft.payload;
  const contentTypes = headers.filter(([name]) => name.toLowerCase() === 'content-type');
  if (payload?.kind === 'file' || (payload?.kind === 'multipart' && payload.parts.some(part => part.kind === 'file'))) throw new Error('草稿包含本机文件。请在目标客户端重新选择文件并构建上传请求。');
  if (payload?.kind === 'form') {
    if (contentTypes.length && (contentTypes.length !== 1 || contentTypes[0][1].toLowerCase().trim() !== 'application/x-www-form-urlencoded')) throw new Error('请移除冲突的表单 Content-Type。');
    if (payload.rawBody !== undefined) throw new Error('原始表单正文无法按字段安全脱敏，请在参数页转为字段后再导出代码。');
    body = serializeFormBody(maskPairs(payload.fields), payload.autoEncode !== false);
    if (!contentTypes.length) headers.push(['Content-Type', 'application/x-www-form-urlencoded']);
  } else if (payload?.kind === 'multipart') {
    if (contentTypes.length || !payload.parts.length) throw new Error('Multipart 需要至少一项，并由客户端生成 Content-Type。');
    parts = payload.parts.flatMap(part => part.kind === 'text' ? [[part.name, mask(part.name, part.value)]] : []);
  }
  if (draft.body) notes.add('原始文本正文按原文导出，分享前请检查其中的敏感内容。');
  if (draft.environment || /\{\{/.test(JSON.stringify(draft))) notes.add('请将环境变量替换为实际值后运行。');
  const method = draft.method.toUpperCase();
  const names = headers.map(([name]) => name.toLowerCase());
  const repeated = names.length !== new Set(names).size;
  let code: string;
  if (client === 'curl') {
    if ([url, body ?? '', ...(parts ?? []).flat()].some(value => value.includes('\0'))) throw new Error('POSIX 命令参数无法表示空字节。');
    const args = ['curl --globoff', `--request ${shellWord(method)}`, `--url ${shellWord(url)}`];
    for (const [key, value] of headers) args.push(`--header ${shellWord(value ? `${key}: ${value}` : `${key};`)}`);
    const sendViaStdin = body !== undefined && /[^\x00-\x7f]/.test(body);
    if (body !== undefined) {
      if (!names.includes('content-type')) args.push("--header 'Content-Type:'");
      args.push(sendViaStdin ? "--data-binary '@-'" : `--data-raw ${shellWord(body)}`);
    }
    for (const [name, value] of parts ?? []) {
      if (name.includes('=')) throw new Error('cURL 表单参数无法保留含等号的字段名。');
      args.push(`--form-string ${shellWord(`${name}=${value}`)}`);
    }
    // Windows cURL may recode non-ASCII argv. The POSIX builtin writes literal UTF-8 to stdin.
    const prefix = sendViaStdin && body !== undefined ? `printf '%s' ${shellWord(body)} | ` : '';
    code = prefix + args.join(' \\\n  ');
  } else if (client === 'python') {
    if (repeated) throw new Error('Python requests 无法保留同名请求头，请使用 cURL。');
    const args = [literal(method), literal(url), `headers=dict(${JSON.stringify(headers)})`, 'allow_redirects=False'];
    if (body !== undefined) args.push(`data=${literal(body)}.encode("utf-8")`);
    if (parts) args.push(`files=[(k, (None, v)) for k, v in ${JSON.stringify(parts)}]`);
    code = `import requests\n\nresponse = requests.request(\n    ${args.join(',\n    ')}\n)\nprint(response.status_code)`;
  } else {
    if (['TRACE', 'TRACK', 'CONNECT'].includes(method) || (['GET', 'HEAD'].includes(method) && (body !== undefined || parts))) throw new Error('浏览器 Fetch 无法表示此方法或正文组合，请使用 cURL。');
    if (repeated) notes.add('浏览器会合并同名请求头，需要独立请求头行时请使用 cURL。');
    if (names.some(name => /^(sec-|proxy-|access-control-request-)|^(cookie2?|referer|origin|date|via|dnt|user-agent|accept-encoding|accept-charset|permissions-policy)$/i.test(name))) throw new Error('请求包含浏览器控制的请求头，请移除该字段或使用 cURL。');
    const opts = [`method: ${literal(method)}`, `headers: ${JSON.stringify(headers)}`, 'credentials: "omit"', 'redirect: "manual"'];
    if (body !== undefined) opts.push(`body: new TextEncoder().encode(${literal(body)})`);
    if (parts) opts.push('body: form');
    const preamble = parts ? `const form = new FormData();\nfor (const [key, value] of ${JSON.stringify(parts)}) form.append(key, value);\n` : '';
    code = `${preamble}const response = await fetch(${literal(url)}, {\n  ${opts.join(',\n  ')}\n});\nconsole.log(response.status);`;
  }
  return {code, notes: [...notes]};
}
