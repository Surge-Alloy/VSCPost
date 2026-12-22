/** The host supplies only the masked text preview, never a download path. */
export interface RenderInput {readonly text: string; readonly contentType: string; readonly truncated: boolean}

/** A successful assessment carries a bounded, inert document body ready for explicit display. */
export type RenderPlan = {readonly allowed: false; readonly reason: string} |
  {readonly allowed: true; readonly reason: string; readonly body: string};

const LOW_BYTES = 128 * 1024;
const MAX_BYTES = 256 * 1024;
const MAX_DEPTH = 64;
const SAFE_TAGS = new Set('p h1 h2 h3 h4 h5 h6 div span strong em b i blockquote pre code ul ol li table thead tbody tr td th br hr article section header footer main dl dt dd'.split(' '));
const DROP_CONTENT = new Set('script style template noscript iframe object embed svg math head title textarea'.split(' '));

function escapeText(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function blocked(reason: string): RenderPlan {return {allowed: false, reason};}

function formatJson(text: string, label: string): RenderPlan {
  // Validate syntax but format the original tokens: duplicate keys and 64-bit integers must survive.
  try {JSON.parse(text);} catch {return blocked('不是完整的 JSON。');}
  const tokens = text.match(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:"]+/gu) ?? [];
  let nodes = 0, depth = 0, maxDepth = 0;
  const parts: string[] = [];
  const newline = () => '\n' + '  '.repeat(depth);
  for (const [index, token] of tokens.entries()) {
    if (token === '{' || token === '[') {
      nodes++; depth++; maxDepth = Math.max(maxDepth, depth);
      if (depth > MAX_DEPTH) return blocked('JSON 嵌套超过 64 层。');
      parts.push(token, tokens[index + 1] === ']' || tokens[index + 1] === '}' ? '' : newline());
    } else if (token === '}' || token === ']') {
      depth--; parts.push(tokens[index - 1] === '{' || tokens[index - 1] === '[' ? '' : newline(), token);
    } else if (token === ',') parts.push(',', newline());
    else if (token === ':') parts.push(': ');
    else {if (tokens[index + 1] !== ':') nodes++; parts.push(escapeText(token));}
    if (nodes > 10000) return blocked('JSON 超过 10,000 个节点。');
  }
  return {allowed: true, reason: `${label}，${nodes} 个节点，最大深度 ${maxDepth}。`, body: `<pre>${parts.join('')}</pre>`};
}

function formatHtml(text: string, label: string): RenderPlan {
  // A template fragment is inert. Never adopt input nodes; serialize only known tag names and escaped text.
  if ((text.match(/<[a-z]/gi)?.length ?? 0) > 3000) return blocked('HTML 标签估计超过 3,000 个。');
  const template = document.createElement('template');
  template.innerHTML = text;
  const parts: string[] = [];
  let elements = 0, images = 0, styles = 0, scripts = 0, resources = 0;
  function visit(node: Node, depth: number, visible: boolean): boolean {
    if (node.nodeType === Node.TEXT_NODE) {if (visible) parts.push(escapeText(node.textContent ?? '')); return true;}
    if (!(node instanceof Element)) return true;
    if (++elements > 3000 || depth > MAX_DEPTH) return false;
    const tag = node.localName;
    if (tag === 'img') images++;
    if (tag === 'style' || node.hasAttribute('style')) styles++;
    if (tag === 'script') scripts++;
    if (node.matches('[src],[href],[srcset],[poster],[action],[data]')) resources++;
    visible &&= node.namespaceURI === 'http://www.w3.org/1999/xhtml' && !DROP_CONTENT.has(tag);
    const keep = visible && SAFE_TAGS.has(tag);
    if (keep) parts.push(`<${tag}>`);
    for (const child of Array.from(node.childNodes)) if (!visit(child, depth + 1, visible)) return false;
    if (keep && tag !== 'br' && tag !== 'hr') parts.push(`</${tag}>`);
    return true;
  }
  for (const node of Array.from(template.content.childNodes)) if (!visit(node, 1, true)) return blocked('HTML 元素超过 3,000 个或嵌套超过 64 层。');
  const omissions = [images && `图片 ${images}`, scripts && `脚本 ${scripts}`, styles && `样式 ${styles}`, resources && `资源引用 ${resources}`].filter(Boolean);
  return {allowed: true, reason: `${label}，${elements} 个元素。${omissions.length ? `已忽略：${omissions.join('、')}。` : ''}`, body: parts.join('')};
}

/** Gates parsing by UTF-8 size first. Unknown media types never fall back to executable HTML. */
export function estimateRender(input: RenderInput): RenderPlan {
  if (input.truncated) return blocked('正文已截断。');
  if (!input.text.trim()) return blocked('正文为空。');
  if (input.text.length > MAX_BYTES) return blocked('正文超过 256 KiB。');
  const bytes = new TextEncoder().encode(input.text).length;
  if (bytes > MAX_BYTES) return blocked('正文超过 256 KiB。');
  const label = `${bytes <= LOW_BYTES ? '低' : '中等'}负担（${bytes.toLocaleString()} B）`;
  const mime = input.contentType.split(';', 1)[0].trim().toLowerCase();
  if (mime === 'application/json' || mime.endsWith('+json')) return formatJson(input.text, label);
  if (mime === 'text/html') return formatHtml(input.text, label);
  return blocked('此格式只显示原文。');
}
