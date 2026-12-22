import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {METHODS} from 'node:http';
import type {SecretStorage} from 'vscode';
import {isSlot} from './bodySpec';
import {historySnapshot} from './historySnapshot';
import type {RecentItem} from './libraryProtocol';
import {parseDraft, type RequestDraft} from './protocol';
import {WriteQueue, type WorkspaceIndex} from './workspaceStore';

const LEGACY = 'vscpost.history.v1';
const KEY = 'vscpost.history.v2';
const PREFIX = `${KEY}.draft.`;
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const MAX_COUNT = 200;
const MEMORY_LIMIT = 8 * 1024 * 1024;
const SAFE_METHODS = new Set([...METHODS, 'CUSTOM']);

type Summary = Omit<RecentItem, 'id' | 'availability'>;
type Entry = Summary & {id: string; encrypted: boolean};
type Secrets = Pick<SecretStorage, 'get' | 'store' | 'delete'>;
/** Cleanup IDs are committed with the index before encrypted records are removed. */
interface Index {version: 2; enabled: boolean; retain: boolean; entries: Entry[]; pending: string[]}

function safeOrigin(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin;
  } catch { /* Never store an invalid input as a site name. */ }
  return '';
}

function summary(value: unknown): Summary {
  if (value && typeof value === 'object' && 'time' in value && typeof value.time === 'number' && Number.isSafeInteger(value.time) &&
      'method' in value && typeof value.method === 'string' && SAFE_METHODS.has(value.method) &&
      'origin' in value && typeof value.origin === 'string' && safeOrigin(value.origin) === value.origin &&
      'result' in value && (value.result === '失败' || value.result === '取消' ||
        (typeof value.result === 'number' && Number.isInteger(value.result) && value.result >= 100 && value.result <= 999))) {
    return {time: value.time, method: value.method, origin: value.origin, result: value.result};
  }
  throw new Error('history');
}

function rows(raw: unknown, version: number): {enabled: boolean; entries: unknown[]} {
  if (!raw || typeof raw !== 'object' || !('version' in raw) || raw.version !== version || !('enabled' in raw) ||
      typeof raw.enabled !== 'boolean' || !('entries' in raw) || !Array.isArray(raw.entries) || raw.entries.length > MAX_COUNT) {
    throw new Error('history');
  }
  return {enabled: raw.enabled, entries: raw.entries};
}

function parseIndex(raw: unknown): Index {
  const {enabled, entries} = rows(raw, 2);
  if (!raw || typeof raw !== 'object' || !('retain' in raw) || typeof raw.retain !== 'boolean' ||
      !('pending' in raw) || !Array.isArray(raw.pending)) throw new Error('history');
  const pending: unknown[] = raw.pending;
  if (!pending.every(isSlot)) throw new Error('history');
  const seen = new Set(pending);
  return {version: 2, enabled, retain: raw.retain, entries: entries.map(item => {
    if (!item || typeof item !== 'object' || !('id' in item) || !isSlot(item.id) || seen.has(item.id) ||
        !('encrypted' in item) || typeof item.encrypted !== 'boolean') throw new Error('history');
    seen.add(item.id);
    return {...summary(item), id: item.id, encrypted: item.encrypted};
  }), pending: [...pending]};
}

/** Serializes workspace history changes; a recent copy is never part of the public sidebar model. */
export class RequestHistory {
  private readonly writes = new WriteQueue();
  private readonly memory = new Map<string, Buffer>();
  private readonly legacyIds: string[] = [];
  private readonly inFlight = new Map<string, Buffer>();
  private generation = 0;
  private warning = '';
  private downgraded = false;

  constructor(private readonly state: WorkspaceIndex, private readonly now = Date.now,
    private readonly secrets?: Secrets, private readonly budget = MEMORY_LIMIT,
    private readonly onEviction?: () => void) {}

  private index(): Index {
    if (this.downgraded) throw new Error('downgraded');
    const raw = this.state.get(KEY);
    if (raw !== undefined) return parseIndex(raw);
    const legacy = this.state.get(LEGACY);
    const old = legacy === undefined ? {enabled: true, entries: []} : rows(legacy, 1);
    return {version: 2, enabled: old.enabled, retain: false, pending: [], entries: old.entries.map((item, i) =>
      ({...summary(item), id: this.legacyIds[i] ??= randomUUID(), encrypted: false}))};
  }

  private live(index: Index): Entry[] {
    const now = this.now();
    return index.entries.filter(row => row.time > now - MAX_AGE && row.time <= now).slice(0, MAX_COUNT);
  }

  /** Public projection: never expose cleanup keys, credentials or complete drafts to the sidebar. */
  read(): {enabled: boolean; retain: boolean; entries: RecentItem[]; warning: string} {
    const state = this.index();
    return {enabled: state.enabled, retain: state.retain, warning: state.pending.length ? '加密副本待清理，将自动重试。' : this.warning,
      entries: this.live(state).map(({encrypted, ...item}) => ({...item,
        availability: encrypted ? 'encrypted' : this.memory.has(item.id) ? 'session' : 'summary'}))};
  }

  private async write(index: Index): Promise<void> {
    await this.state.update(KEY, index);
    if (!isDeepStrictEqual(parseIndex(this.state.get(KEY)), index)) throw new Error('verify');
  }

  private async prepare(): Promise<Index> {
    const index = this.index();
    const legacy = this.state.get(LEGACY);
    if (legacy !== undefined) {
      rows(legacy, 1).entries.forEach(summary);
      if (this.state.get(KEY) === undefined) {
        try {await this.write(index);} catch (error) {await this.state.update(KEY, undefined); throw error;}
      }
      await this.state.update(LEGACY, undefined);
    }
    return index;
  }

  private async collect(index: Index): Promise<void> {
    if (!this.secrets || !index.pending.length) return;
    const pending: string[] = [];
    for (const id of index.pending) {
      try {await this.secrets.delete(PREFIX + id);} catch {pending.push(id);}
    }
    if (pending.length !== index.pending.length) await this.write({...index, pending});
  }

  private trimMemory(): void {
    // Completed copies are inserted in completion order. Account for outstanding
    // sends too: a slow event stream must not retain an extra unbounded snapshot.
    let used = 0;
    for (const cache of [this.memory, this.inFlight]) for (const data of cache.values()) used += data.length;
    for (const cache of [this.memory, this.inFlight]) for (const [key, data] of cache) {
      if (used <= this.budget) return;
      cache.delete(key); used -= data.length;
    }
  }

  private invalidate(): void {
    this.generation++;
    this.inFlight.clear();
  }

  private async commit(previous: Index, next: Index, fresh?: {id: string; data: Buffer}): Promise<void> {
    const entries = this.live(next);
    const kept = new Set(entries.map(item => item.id));
    const pending = previous.pending.filter(id => !kept.has(id));
    for (const old of previous.entries) if (old.encrypted && !kept.has(old.id)) pending.push(old.id);
    const index = {...next, entries, pending};
    await this.write(index);
    if (fresh && kept.has(fresh.id)) this.memory.set(fresh.id, fresh.data);
    for (const id of this.memory.keys()) if (!kept.has(id)) this.memory.delete(id);
    this.trimMemory();
    await this.collect(index);
  }

  /** Migrate validated legacy summaries, expire old rows and retry interrupted cleanup. */
  prune(): Promise<boolean> {
    return this.writes.run(async () => {
      if (this.downgraded) return false;
      const migrated = this.state.get(LEGACY) !== undefined;
      const index = await this.prepare();
      if (!index.pending.length && index.entries.length === this.live(index).length) return migrated;
      await this.commit(index, index);
      return true;
    });
  }

  /** Capture the unexpanded template once, at the first transport dispatch, never on completion. */
  begin(method: string, url: string, draft?: RequestDraft): (result: Summary['result']) => Promise<void> {
    if (this.downgraded) return async () => {};
    const generation = this.generation;
    const {enabled, retain} = this.index();
    const origin = safeOrigin(url);
    const verb = SAFE_METHODS.has(method.toUpperCase()) ? method.toUpperCase() : 'CUSTOM';
    const id = randomUUID();
    if (enabled && draft) {
      try {
        const data = Buffer.from(JSON.stringify(historySnapshot(draft)));
        if (data.length <= this.budget) {
          const before = this.memory.size;
          this.inFlight.set(id, data); this.trimMemory();
          if (before !== this.memory.size) this.onEviction?.();
        }
        else this.warning = '草稿超出会话预算，仅记录摘要。';
      } catch {this.warning = '草稿无法安全保留，仅记录摘要。';}
    }
    let finished = false;
    return result => this.writes.run(async () => {
      if (finished || !enabled || generation !== this.generation) return;
      finished = true;
      let data = this.inFlight.get(id);
      this.inFlight.delete(id);
      let state = await this.prepare();
      if (!state.enabled || generation !== this.generation) return;
      const item = {time: this.now(), method: verb, origin, result, id, encrypted: false};
      if (retain && state.retain && data) {
        // Journal a fresh ID before writing the secret. If publication fails or the host
        // exits here, the next sweep can still remove the unreferenced copy.
        state = {...state, pending: [...state.pending, id]};
        await this.write(state);
        try {
          if (!this.secrets) throw new Error('storage');
          const text = data.toString();
          await this.secrets.store(PREFIX + id, text);
          if (await this.secrets.get(PREFIX + id) !== text) throw new Error('verify');
          item.encrypted = true;
          this.warning = '';
        } catch {
          this.warning = '加密保存失败，仅保留摘要。';
          item.id = randomUUID();
          data = undefined;
        }
      }
      if (generation !== this.generation) {await this.collect(state); return;}
      const fresh = data && !item.encrypted ? {id, data} : undefined;
      await this.commit(state, {...state, entries: [item, ...state.entries]}, fresh);
    });
  }

  /** Resolve a single owned ID, including a second validation after decrypting. */
  open(id: string): Promise<RequestDraft> {
    return this.writes.run(async () => {
      const state = await this.prepare();
      const row = this.live(state).find(entry => entry.id === id);
      if (!row) throw new Error('missing');
      try {
        const raw = row.encrypted ? await this.secrets?.get(PREFIX + id) : this.memory.get(id)?.toString();
        if (raw) {
          const value: unknown = JSON.parse(raw);
          const draft = parseDraft(value);
          if (draft) return draft;
        }
      } catch { /* A locked vault can become readable later; never delete on read failure. */ }
      throw new Error('unavailable');
    });
  }

  private update(change: (state: Index) => Index): Promise<void> {
    return this.writes.run(async () => {
      const state = await this.prepare();
      await this.commit(state, change(state));
    });
  }

  /** Stop in-flight completions as well as future recording when paused. */
  setEnabled(enabled: boolean): Promise<void> {
    this.invalidate();
    return this.update(state => ({...state, enabled}));
  }

  /** Opt-in affects future sends only. Disabling it does not silently delete existing copies. */
  setRetention(retain: boolean): Promise<void> {
    this.invalidate();
    return this.update(state => ({...state, retain}));
  }

  /** Remove encrypted copies without touching named requests or session-only drafts. */
  purge(): Promise<void> {
    this.invalidate();
    return this.update(state => ({...state, retain: false, entries: state.entries.map(entry =>
      entry.encrypted ? {...entry, id: randomUUID(), encrypted: false} : entry)}));
  }

  /** Delete just the selected recent entry. */
  remove(id: string): Promise<void> {
    return this.update(state => {
      if (!this.live(state).some(entry => entry.id === id)) throw new Error('missing');
      return {...state, entries: state.entries.filter(entry => entry.id !== id)};
    });
  }

  /** Invalidate outstanding requests and remove all recent copies, retaining the preferences. */
  clear(): Promise<void> {
    this.invalidate();
    this.warning = '';
    return this.update(state => ({...state, entries: []}));
  }

  /** Prepare for an older extension without restoring stale legacy data or saved secrets. */
  downgrade(): Promise<void> {
    this.invalidate();
    return this.writes.run(async () => {
      const state = await this.prepare();
      const entries = this.live(state).map(summary);
      // Keep all valid summaries available even if exporting or deleting secrets fails.
      await this.commit(state, {...state, retain: false, entries: this.live(state).map(row =>
        row.encrypted ? {...row, id: randomUUID(), encrypted: false} : row)});
      if (this.index().pending.length) throw new Error('cleanup');
      const legacy = {version: 1, enabled: state.enabled, entries};
      await this.state.update(LEGACY, legacy);
      if (!isDeepStrictEqual(this.state.get(LEGACY), legacy)) throw new Error('verify');
      await this.state.update(KEY, undefined);
      this.memory.clear();
      this.downgraded = true;
    });
  }
}
