import {randomUUID} from 'node:crypto';
import type {SecretStorage} from 'vscode';
import {isRequestName, parseDraft, type RequestDraft} from './protocol';

import {WriteQueue, type WorkspaceIndex} from './workspaceStore';

/** Named request collection, stored without request contents. */
export interface RequestCollection {readonly id: string; readonly name: string}
/** Public request metadata. The draft is always stored in SecretStorage. */
export interface SavedEntry {readonly id: string; readonly name: string; readonly collectionId: string}
/** Validated snapshot for opening a request tab. */
export interface SavedRequest extends SavedEntry {readonly draft: RequestDraft}
const INDEX_KEY = 'vscpost.savedRequests.v1';
const DEFAULT_COLLECTION_ID = '00000000-0000-4000-8000-000000000001';
const DEFAULT_COLLECTION: RequestCollection = {id: DEFAULT_COLLECTION_ID, name: '默认集合'};
function secretKey(id: string, version = 1): string {
  return version === 2 ? `vscpost.request.v2.${id}` : `vscpost.request.${id}`;
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}
function isCollection(value: unknown): value is RequestCollection {
  return typeof value === 'object' && value !== null && 'id' in value && isUuid(value.id) &&
    'name' in value && isRequestName(value.name);
}
function isEntry(value: unknown): value is SavedEntry {
  return typeof value === 'object' && value !== null && 'id' in value && isUuid(value.id) &&
    'name' in value && isRequestName(value.name) && 'collectionId' in value && isUuid(value.collectionId);
}
/** Workspace request library. Request contents are encrypted separately; metadata writes are serialized. */
export class RequestLibrary {
  private readonly writes = new WriteQueue();

  constructor(private readonly state: WorkspaceIndex,
    private readonly secrets: Pick<SecretStorage, 'get' | 'store' | 'delete'>) {}

  /** Returns collections in display order and includes the default collection. */
  listCollections(): RequestCollection[] {
    const index = this.readIndex();
    return index.collections.map(item => ({...item}));
  }

  /** Returns metadata, optionally scoped to one collection. */
  list(collectionId?: string): SavedEntry[] {
    const entries = this.readIndex().entries;
    return entries.filter(item => collectionId === undefined || item.collectionId === collectionId).map(item => ({...item}));
  }

  /** Resolves an ID only if it belongs to this workspace's index. */
  async open(id: string): Promise<SavedRequest> {
    const entry = this.readIndex().entries.find(item => item.id === id);
    if (!entry) throw new Error('missing');
    const latest = await this.secrets.get(secretKey(id, 2));
    const raw = latest ?? await this.secrets.get(secretKey(id));
    if (raw === undefined) throw new Error('record');
    let value: unknown;
    try {value = JSON.parse(raw);} catch {throw new Error('record');}
    if (!value || typeof value !== 'object' || !('schemaVersion' in value) || value.schemaVersion !== (latest === undefined ? 1 : 2) || !('draft' in value)) throw new Error('record');
    const draft = parseDraft(value.draft);
    if (!draft || (latest !== undefined && draft.version !== 2) || (latest === undefined && draft.version !== undefined)) throw new Error('record');
    return {...entry, draft};
  }

  /** Saves a request to a collection; omitting the target retains its current collection or uses default. */
  save(name: string, draft: RequestDraft, originalId?: string, targetCollectionId?: string): Promise<SavedEntry> {
    return this.writes.run(async () => {
      const checked = parseDraft(draft);
      if (!isRequestName(name) || !checked) throw new Error('invalid');
      const index = this.readIndex();
      const original = index.entries.find(item => item.id === originalId);
      const collectionId = targetCollectionId ?? original?.collectionId ?? DEFAULT_COLLECTION_ID;
      if (!index.collections.some(item => item.id === collectionId)) throw new Error('collection');
      const duplicate = index.entries.find(item => item.name === name && item.collectionId === collectionId);
      if (duplicate && duplicate.id !== originalId) throw new Error('duplicate');
      const entry = duplicate ?? {id: randomUUID(), name, collectionId};
      const version = checked.version === 2 ? 2 : 1;
      const key = secretKey(entry.id, version);
      if (duplicate && version === 1 && await this.secrets.get(secretKey(entry.id, 2)) !== undefined) throw new Error('version');
      const previous = await this.secrets.get(key);
      const text = JSON.stringify({schemaVersion: version, draft: checked});
      try {
        await this.secrets.store(key, text);
        if (await this.secrets.get(key) !== text) throw new Error('verify');
        if (!duplicate) await this.writeIndex({...index, entries: [...index.entries, entry]});
      } catch (error) {
        if (previous === undefined) await this.secrets.delete(key);
        else await this.secrets.store(key, previous);
        throw error;
      }
      return entry;
    });
  }

  /** Creates an empty collection with a unique name. */
  createCollection(name: string): Promise<RequestCollection> {
    return this.writes.run(async () => {
      if (!isRequestName(name)) throw new Error('invalid');
      const index = this.readIndex();
      if (index.collections.some(item => item.name === name)) throw new Error('duplicate');
      const collection = {id: randomUUID(), name};
      await this.writeIndex({...index, collections: [...index.collections, collection]});
      return collection;
    });
  }

  /** Renames a collection without changing its request IDs. */
  renameCollection(id: string, name: string): Promise<RequestCollection> {
    return this.writes.run(async () => {
      if (!isRequestName(name) || id === DEFAULT_COLLECTION_ID) throw new Error('invalid');
      const index = this.readIndex();
      if (index.collections.some(item => item.id !== id && item.name === name)) throw new Error('duplicate');
      const collection = index.collections.find(item => item.id === id);
      if (!collection) throw new Error('missing');
      const updated = {...collection, name};
      await this.writeIndex({...index, collections: index.collections.map(item => item.id === id ? updated : item)});
      return updated;
    });
  }

  /** Deletes an empty user collection. Members must be moved or explicitly removed first. */
  deleteCollection(id: string): Promise<void> {
    return this.writes.run(async () => {
      if (id === DEFAULT_COLLECTION_ID) throw new Error('invalid');
      const index = this.readIndex();
      if (!index.collections.some(item => item.id === id)) throw new Error('missing');
      if (index.entries.some(entry => entry.collectionId === id)) throw new Error('nonempty');
      await this.writeIndex({...index, collections: index.collections.filter(item => item.id !== id)});
    });
  }

  /** Changes only the requested metadata, preserving ID and encrypted content. */
  editEntry(id: string, change: {name: string} | {collectionId: string}): Promise<void> {
    return this.writes.run(async () => {
      const index = this.readIndex();
      const entry = index.entries.find(item => item.id === id);
      if (!entry) throw new Error('missing');
      const updated = {...entry, ...change};
      if (!isRequestName(updated.name) || !index.collections.some(item => item.id === updated.collectionId)) throw new Error('invalid');
      if (index.entries.some(item => item.id !== id && item.name === updated.name && item.collectionId === updated.collectionId)) throw new Error('duplicate');
      await this.writeIndex({...index, entries: index.entries.map(item => item.id === id ? updated : item)});
    });
  }

  /** Removes a saved request and its encrypted snapshot. */
  deleteRequest(id: string): Promise<void> {
    return this.writes.run(async () => {
      const index = this.readIndex();
      if (!index.entries.some(item => item.id === id)) throw new Error('missing');
      const backups = new Map<string, string>();
      try {
        for (const key of [secretKey(id), secretKey(id, 2)]) {
          const previous = await this.secrets.get(key);
          if (previous === undefined) continue;
          backups.set(key, previous);
          await this.secrets.delete(key);
        }
        await this.writeIndex({...index, entries: index.entries.filter(item => item.id !== id)});
      } catch (error) {
        for (const [key, text] of backups) await this.secrets.store(key, text);
        throw error;
      }

    });
  }

  private readIndex(): {collections: RequestCollection[]; entries: SavedEntry[]} {
    const raw = this.state.get(INDEX_KEY);
    if (raw === undefined) return {collections: [{...DEFAULT_COLLECTION}], entries: []};
    if (!raw || typeof raw !== 'object' || !('schemaVersion' in raw) || !('entries' in raw) || !Array.isArray(raw.entries)) throw new Error('index');
    const rows: unknown[] = raw.entries;
    if (raw.schemaVersion === 1 && rows.every(isCollection)) {
      return {collections: [{...DEFAULT_COLLECTION}], entries: rows.map(({id, name}) => ({id, name, collectionId: DEFAULT_COLLECTION_ID}))};
    }
    if (raw.schemaVersion !== 2 || !('collections' in raw) || !Array.isArray(raw.collections)) throw new Error('index');
    const groups: unknown[] = raw.collections;
    if (!groups.every(isCollection) || !groups.some(group => group.id === DEFAULT_COLLECTION_ID) || !rows.every(isEntry)) throw new Error('index');
    const ids = new Set(groups.map(group => group.id));
    if (ids.size !== groups.length || new Set(rows.map(row => row.id)).size !== rows.length || rows.some(row => !ids.has(row.collectionId))) throw new Error('index');
    return {collections: groups.map(({id, name}) => ({id, name})), entries: rows.map(({id, name, collectionId}) => ({id, name, collectionId}))};
  }

  private writeIndex(index: {collections: RequestCollection[]; entries: SavedEntry[]}): PromiseLike<void> {
    return this.state.update(INDEX_KEY, {schemaVersion: 2, ...index});
  }
}
