import type {RequestDraft, Pair} from './protocol';

/** Reserved literal, deliberately outside the environment variable grammar. */
export const REQUIRED_VALUE = '{{!required}}';

/** Check at dispatch too: a restored draft can be saved and reopened in another tab. */
export function missingFields(draft: RequestDraft): string[] {
  const missing = (value: string) => value.includes(REQUIRED_VALUE);
  const incomplete = ([, value]: Pair) => missing(value);
  const labels: string[] = [];
  if (missing(draft.url)) labels.push('URL');
  if (draft.headers.some(incomplete)) labels.push('Header');
  if (draft.query.some(incomplete)) labels.push('Query');
  if (draft.body && missing(draft.body)) labels.push('正文');
  const body = draft.payload;
  if (body?.kind === 'form' && (body.fields.some(incomplete) || (body.rawBody !== undefined && missing(body.rawBody)))) labels.push('表单');
  if (body?.kind === 'multipart' && body.parts.some(part => part.kind === 'text' && missing(part.value))) labels.push('Multipart');
  if ((body?.kind === 'file' && !body.file.filename) ||
      (body?.kind === 'multipart' && body.parts.some(part => part.kind === 'file' && !part.file.filename))) labels.push('文件');
  return labels;
}

/** Provide field locations without copying any user value into a diagnostic. */
export function missingNotice(draft: RequestDraft): string {
  const fields = missingFields(draft);
  if (!fields.length) return '';
  const instructions: string[] = [];
  if (fields.some(field => field !== '文件')) instructions.push(`替换 ${REQUIRED_VALUE} 或删除不需要的字段`);
  if (fields.includes('文件')) instructions.push('重新选择文件');
  return `待补全：${fields.join('、')}。请${instructions.join('，并')}。`;
}
