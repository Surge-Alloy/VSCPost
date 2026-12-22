/** The host grants file access to one tab after an explicit file-picker selection. */
export interface FileSlot {slot: string; filename: string}
/** An ordered multipart entry. File entries store display metadata in the draft. */
export type Part = {kind: 'text'; name: string; value: string} | {kind: 'file'; name: string; file: FileSlot};
/** Additional body formats supported alongside legacy UTF-8 drafts. */
export type StructuredBody = {kind: 'form'; fields: [string, string][]; autoEncode?: boolean; rawBody?: string} | {kind: 'multipart'; parts: Part[]} | {kind: 'file'; file: FileSlot};

/** Validates an opaque UI control identifier. */
export function isSlot(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}
function fileSlot(raw: unknown): FileSlot | undefined {
  if (!raw || typeof raw !== 'object' || !('slot' in raw) || !isSlot(raw.slot) || !('filename' in raw) ||
    typeof raw.filename !== 'string' || raw.filename.length > 255 || /[\/\\\x00-\x1f\x7f]/.test(raw.filename)) return;
  return {slot: raw.slot, filename: raw.filename};
}
function fieldName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}
/** Projects untrusted structured body data into bounded, ordered fields. */
export function parseStructuredBody(raw: unknown): StructuredBody | undefined {
  if (!isRecord(raw) || !('kind' in raw)) return;
  if (raw.kind === 'file' && 'file' in raw) {
    const file = fileSlot(raw.file);
    return file ? {kind: 'file', file} : undefined;
  }
  let size = 0;
  if (raw.kind === 'form' && 'fields' in raw && Array.isArray(raw.fields) && raw.fields.length <= 100) {
    const fields: [string, string][] = [];
    const entries: unknown[] = raw.fields;
    for (const field of entries) {
      if (!Array.isArray(field) || field.length !== 2 || !fieldName(field[0]) || typeof field[1] !== 'string') return;
      size += field[0].length + field[1].length;
      if (size > 4 * 1024 * 1024) return;
      fields.push([field[0], field[1]]);
    }
    if ('autoEncode' in raw && typeof raw.autoEncode !== 'boolean') return;
    if ('rawBody' in raw && (typeof raw.rawBody !== 'string' || raw.rawBody.length > 4 * 1024 * 1024)) return;
    return {kind: 'form', fields, autoEncode: raw.autoEncode !== false,
      ...('rawBody' in raw && typeof raw.rawBody === 'string' ? {rawBody: raw.rawBody} : {})};
  }
  if (raw.kind !== 'multipart' || !('parts' in raw) || !Array.isArray(raw.parts) || raw.parts.length > 100) return;
  const parts: Part[] = [];
  const items: unknown[] = raw.parts;
  for (const item of items) {
    if (!item || typeof item !== 'object' || !('kind' in item) || !('name' in item) || !fieldName(item.name)) return;
    if (item.kind === 'text' && 'value' in item && typeof item.value === 'string') {
      size += item.name.length + item.value.length;
      if (size > 4 * 1024 * 1024) return;
      parts.push({kind: 'text', name: item.name, value: item.value});
    } else if (item.kind === 'file' && 'file' in item) {
      const file = fileSlot(item.file);
      if (!file) return;
      parts.push({kind: 'file', name: item.name, file});
    } else return;
  }
  return {kind: 'multipart', parts};
}
