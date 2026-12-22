import {randomUUID} from 'node:crypto';
import type {SecretStorage} from 'vscode';
import {isNote, isNoteId, PAD_LIMIT, type Entry, type Note, type PadAction, type Shelf} from './scratchpadProtocol';
import {WriteQueue, type WorkspaceIndex} from './workspaceStore';

const INDEX = 'vscpost.scratchpad.v1';
const PREFIX = `${INDEX}.entry.`;

/** A safe classification for the view. Storage and clipboard exceptions stay private. */
export class PadError extends Error {
  constructor(readonly code: 'full' | 'missing' | 'invalid' | 'locked' | 'copy' | 'storage') {super(code);}
}

/** Long-term notes are reachable only through IDs in this workspace's own index. */
export class NoteStore {
  constructor(private readonly index: WorkspaceIndex,
    private readonly secrets: Pick<SecretStorage, 'get' | 'store' | 'delete'>) {}

  private ids(): string[] {
    const raw = this.index.get(INDEX);
    if (raw === undefined) return [];
    if (!raw || typeof raw !== 'object' || !('version' in raw) || raw.version !== 1 || !('ids' in raw) ||
        !Array.isArray(raw.ids) || raw.ids.length > PAD_LIMIT) throw new PadError('storage');
    const ids: unknown[] = raw.ids;
    if (!ids.every(isNoteId) || new Set(ids).size !== ids.length) throw new PadError('storage');
    return ids;
  }

  private async read(id: string): Promise<Entry> {
    const raw = await this.secrets.get(PREFIX + id);
    if (!raw) throw new PadError('storage');
    const item: unknown = JSON.parse(raw);
    if (!isNote(item)) throw new PadError('storage');
    return {id, title: item.title, text: item.text};
  }

  /** Load only when the workspace shelf is explicitly selected. */
  async list(): Promise<Entry[]> {return Promise.all(this.ids().map(id => this.read(id)));}

  /** Read just the requested item, checking ownership first. */
  async get(id: string): Promise<Entry> {
    if (!this.ids().includes(id)) throw new PadError('missing');
    return this.read(id);
  }

  /** Commit a new encrypted value before publishing its ID; edits rotate secret keys. */
  async save(note: Note, id?: string): Promise<void> {
    if (!isNote(note)) throw new PadError('invalid');
    const ids = this.ids();
    if (!id && ids.length >= PAD_LIMIT) throw new PadError('full');
    if (id) await this.get(id);
    const next = randomUUID();
    const key = PREFIX + next;
    const payload = JSON.stringify({title: note.title, text: note.text});
    await this.secrets.store(key, payload);
    try {
      if (await this.secrets.get(key) !== payload) throw new PadError('storage');
      const nextIds = id ? ids.map(item => item === id ? next : item) : [next, ...ids];
      await this.index.update(INDEX, {version: 1, ids: nextIds});
    } catch (error) {
      await this.secrets.delete(key);
      throw error;
    }
    if (id) {
      // The index already commits the replacement; cleanup failure must not report a failed save.
      try {await this.secrets.delete(PREFIX + id);} catch { /* The stale key is no longer reachable from the index. */ }
    }
  }

  /** Save a set of new entries and publish their IDs with one index update. */
  async saveMany(notes: readonly Note[]): Promise<void> {
    if (!notes.length || notes.some(note => !isNote(note))) throw new PadError('invalid');
    const ids = this.ids();
    if (ids.length + notes.length > PAD_LIMIT) throw new PadError('full');
    const entries = notes.map(note => ({id: randomUUID(), note}));
    const written: string[] = [];
    try {
      for (const {id, note} of entries) {
        const key = PREFIX + id;
        const payload = JSON.stringify({title: note.title, text: note.text});
        written.push(key);
        await this.secrets.store(key, payload);
        if (await this.secrets.get(key) !== payload) throw new PadError('storage');
      }
      await this.index.update(INDEX, {version: 1, ids: [...entries.map(entry => entry.id), ...ids]});
    } catch (error) {
      for (const key of written) {
        try {await this.secrets.delete(key);} catch { /* Preserve the original write or commit error. */ }
      }
      throw error;
    }
  }

  /** Remove the encrypted copy as well as its metadata, restoring it on index failure. */
  async remove(id: string): Promise<void> {
    const previous = await this.get(id);
    const ids = this.ids().filter(item => item !== id);
    await this.secrets.delete(PREFIX + id);
    try {await this.index.update(INDEX, {version: 1, ids});}
    catch (error) {
      await this.secrets.store(PREFIX + id, JSON.stringify({title: previous.title, text: previous.text}));
      throw error;
    }
  }
}

/** Lives in the extension host, independently of Webview disposal and request tabs. */
export class Scratchpad {
  private session: Entry[] = [];
  private readonly queue = new WriteQueue();

  constructor(private readonly store: NoteStore, private readonly allowed: () => boolean,
    private readonly copy: (text: string) => PromiseLike<void>) {}

  /** Atomically adds bounded selections to a shelf without changing editor focus. */
  saveSelections(shelf: Shelf, texts: readonly string[]): Promise<number> {
    return this.queue.run(async () => {
      if (shelf === 'workspace' && !this.allowed()) throw new PadError('locked');
      if (!texts.length || texts.length > PAD_LIMIT) throw new PadError('invalid');
      const notes = texts.map(text => ({title: '', text}));
      if (notes.some(note => !isNote(note))) throw new PadError('invalid');
      if (shelf === 'workspace') await this.store.saveMany(notes);
      else {
        if (this.session.length + notes.length > PAD_LIMIT) throw new PadError('full');
        this.session = [...notes.map(note => ({id: randomUUID(), ...note})), ...this.session];
      }
      return notes.length;
    });
  }

  private temporary(id: string): Entry {
    const entry = this.session.find(item => item.id === id);
    if (!entry) throw new PadError('missing');
    return entry;
  }

  /** Serialize reads with writes so that a delayed promotion cannot remove a newer edit. */
  run(action: PadAction): Promise<{shelf: Shelf; entries?: Entry[]}> {
    return this.queue.run(async () => {
      const shelf = 'shelf' in action ? action.shelf : 'session';
      if ((shelf === 'workspace' || action.type === 'promote') && !this.allowed()) throw new PadError('locked');
      switch (action.type) {
        case 'list': break;
        case 'copy': {
          const item = shelf === 'session' ? this.temporary(action.id) : await this.store.get(action.id);
          try {await this.copy(item.text);} catch {throw new PadError('copy');}
          return {shelf};
        }
        case 'save': {
          const {id, note} = action;
          if (!isNote(note)) throw new PadError('invalid');
          if (shelf === 'workspace') await this.store.save(note, id);
          else if (id) {
            this.temporary(id);
            this.session = this.session.map(item => item.id === id ? {id, ...note} : item);
          } else {
            if (this.session.length >= PAD_LIMIT) throw new PadError('full');
            this.session.unshift({id: randomUUID(), ...note});
          }
          break;
        }
        case 'promote':
          await this.store.save(this.temporary(action.id));
          this.session = this.session.filter(item => item.id !== action.id);
          break;
        case 'remove':
          if (shelf === 'workspace') await this.store.remove(action.id);
          else {
            this.temporary(action.id);
            this.session = this.session.filter(item => item.id !== action.id);
          }
          break;
        case 'clear': this.session = []; break;
      }
      return {shelf, entries: shelf === 'workspace' ? await this.store.list() : [...this.session]};
    });
  }
}
