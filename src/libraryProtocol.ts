import {isSlot} from './bodySpec';
import {isRequestName} from './protocol';

/** Only IDs and explicit user choices cross from the sidebar to the host. */
export type LibraryAction = {action: 'open' | 'remove' | 'reopen' | 'forget'; id: string} |
  {action: 'rename' | 'saveRecent'; id: string; name: string} |
  {action: 'record' | 'retain'; enabled: boolean} | {action: 'clear' | 'purge'};

/** Minimal display metadata. No URLs, drafts or secret-store references. */
export interface RecentItem {
  id: string;
  method: string;
  origin: string;
  time: number;
  result: number | '失败' | '取消';
  availability: 'session' | 'encrypted' | 'summary';
}

/** Validate summaries before rendering them as plain text. */
export function isRecentItem(value: unknown): value is RecentItem {
  return !!value && typeof value === 'object' && 'id' in value && isSlot(value.id) &&
    'method' in value && typeof value.method === 'string' && 'origin' in value && typeof value.origin === 'string' &&
    'time' in value && typeof value.time === 'number' && Number.isSafeInteger(value.time) &&
    'result' in value && (value.result === '取消' || value.result === '失败' ||
      (typeof value.result === 'number' && Number.isInteger(value.result) && value.result >= 100 && value.result <= 999)) &&
    'availability' in value && (value.availability === 'session' || value.availability === 'encrypted' || value.availability === 'summary');
}

/** Reject obsolete grouping commands and malformed IDs instead of trusting view state. */
export function parseLibraryAction(value: unknown): LibraryAction | undefined {
  if (!value || typeof value !== 'object' || !('action' in value)) return;
  const action = value.action;
  if (action === 'clear' || action === 'purge') return {action};
  if ((action === 'record' || action === 'retain') && 'enabled' in value && typeof value.enabled === 'boolean') {
    return {action, enabled: value.enabled};
  }
  if (!('id' in value) || !isSlot(value.id)) return;
  const id = value.id;
  switch (action) {
    case 'open': case 'remove': case 'reopen': case 'forget': return {action, id};
    case 'rename': case 'saveRecent':
      if ('name' in value && isRequestName(value.name)) return {action, id, name: value.name};
  }
}
