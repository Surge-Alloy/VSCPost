import {parseDraft, validHeader, type Pair, type RequestDraft} from './protocol';
import {splitAddress} from './query';
import {parseFormBody, serializeFormBody} from './formBody';

function invalid(line: number, column: number, detail: string): never {
  throw new Error(`第 ${line} 行，第 ${column} 列。${detail}`);
}

function checkTarget(target: string, column: number): void {
  const bad = target.replace(/\{\{ *[A-Za-z_][\w.-]{0,63} *\}\}/g, token => '_'.repeat(token.length)).search(/[\\\x00-\x20\x7f#]/);
  if (!target.startsWith('/') || target.startsWith('//') || bad >= 0) {
    invalid(1, column + Math.max(0, bad), '请填写相对路径，主机和片段由 URL 栏管理。');
  }
}

/** Preserve untouched body bytes across the browser's newline normalization. */
export function displayText(text: string): string {return text.replace(/\r\n?/g, '\n');}

/** Render the editable template without credentials or transport-generated headers. */
export function serializeHttpMessage(draft: RequestDraft): string {
  const {origin, target} = splitAddress(draft.url);
  if (!origin || draft.version !== 2 || draft.query.length) invalid(1, 1, '请先填写 HTTP(S) 地址或环境变量地址。');
  checkTarget(target, draft.method.length + 2);
  const head = [`${draft.method} ${target} HTTP/1.1`, ...draft.headers.map(([name, value]) => `${name}: ${value}`)];
  const payload = draft.payload;
  let body = draft.body ?? '';
  if (payload?.kind === 'file') body = '文件正文（只读，请在参数页修改）';
  if (payload?.kind === 'multipart') body = `Multipart 共 ${payload.parts.length} 项（只读，请在参数页修改）`;
  if (payload?.kind === 'form') body = payload.rawBody ?? serializeFormBody(payload.fields, payload.autoEncode !== false);
  return head.join('\r\n') + '\r\n\r\n' + body;
}

/** Parse one HTTP/1.1 template atomically. The active body mode stays authoritative. */
export function parseHttpMessage(text: string, previous: RequestDraft): RequestDraft {
  const {origin, fragment} = splitAddress(previous.url);
  if (!origin || previous.version !== 2) invalid(1, 1, '请先填写 URL。');
  if (previous.payload && previous.payload.kind !== 'form') invalid(1, 1, '请在参数页修改上传正文。');
  const separator = /\r?\n\r?\n/.exec(text);
  if (!separator) invalid(1, 1, '请求头与正文之间需要一个空行。');
  if (separator.index > 34_000) invalid(1, 1, '请求行或请求头超过上限。');
  const lines = text.slice(0, separator.index).split(/\r?\n/, 102);
  const match = /^(\S+) (.+) HTTP\/1\.1$/.exec(lines[0]);
  if (!match) invalid(1, 1, '请求行格式为“方法 /路径 HTTP/1.1”。');
  const [, method, target] = match;
  checkTarget(target, method.length + 2);
  const headers: Pair[] = [];
  let remaining = 16_384;
  for (const line of lines.slice(1)) {
    const at = line.indexOf(':');
    const name = line.slice(0, at);
    const value = line.slice(at + 1).replace(/^ /, '');
    remaining -= name.length + value.length;
    if (at < 1 || !validHeader(name, value)) invalid(headers.length + 2, 1, '请求头格式无效或由传输层管理。');
    if (headers.length === 100 || remaining < 0) invalid(headers.length + 2, 1, '请求头超过上限。');
    headers.push([name, value]);
  }
  const body = text.slice(separator.index + separator[0].length);
  const previousBody = previous.payload?.kind === 'form' ?
    previous.payload.rawBody ?? serializeFormBody(previous.payload.fields, previous.payload.autoEncode !== false) : undefined;
  const unchangedForm = previous.payload?.kind === 'form' && body === previousBody;
  const parsedForm = previous.payload?.kind === 'form' && !unchangedForm && previous.payload.autoEncode !== false ?
    parseFormBody(body, true) : undefined;
  const content = previous.payload?.kind === 'form' ?
    {payload: {kind: 'form', fields: parsedForm ?? previous.payload.fields, autoEncode: previous.payload.autoEncode !== false,
      ...(unchangedForm ? previous.payload.rawBody === undefined ? {} : {rawBody: previous.payload.rawBody} :
        parsedForm ? {} : {rawBody: body})}} :
    {body: body === displayText(previous.body ?? '') ? previous.body : body};
  const draft = parseDraft({version: 2, method, url: origin + target + fragment, query: [], headers,
    environment: previous.environment, auth: previous.auth, ...content});
  if (!draft) invalid(1, 1, '方法、地址或正文字段无效或超出限制。');
  return draft;
}
