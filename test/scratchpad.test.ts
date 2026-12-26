import assert from 'node:assert/strict';
import {test} from 'node:test';
import {NoteStore, Scratchpad} from '../src/scratchpad';
import {isEntryList, isNote, PAD_LIMIT, parseClipboardCapture, parsePadAction, parseSelectionCapture, type Shelf} from '../src/scratchpadProtocol';

const SAMPLE = {title: '测试标题', text: '  0x48656c6c6f\t\r\n第二行  \n'};
function fixture(values = new Map<string, string>()) {
  const state = new Map<string, unknown>();
  const flags = {trusted: true, writeError: false, badRead: false, indexError: false, deleteError: false,
    copyError: false, reads: 0};
  const clipboard: string[] = [];
  function open() {
    const store = new NoteStore({get: key => state.get(key), update: async (key, value) => {
      if (flags.indexError) throw new Error('index');
      state.set(key, value);
    }}, {
      get: async key => {flags.reads++; return flags.badRead ? undefined : values.get(key);},
      store: async (key, value) => {if (flags.writeError) throw new Error('write'); values.set(key, value);},
      delete: async key => {if (flags.deleteError) throw new Error('delete'); values.delete(key);},
    });
    return new Scratchpad(store, () => flags.trusted, async value => {
      if (flags.copyError) throw new Error('clipboard');
      clipboard.push(value);
    });
  }
  const pad = open();
  return {pad, open, flags, state, values, clipboard};
}
async function rows(pad: Scratchpad, shelf: Shelf) {
  const {entries} = await pad.run({type:'list', shelf});
  assert.ok(entries); return entries;
}

test('session shelf is host-local, temporary and usable when untrusted; copy always resolves host text', async () => {
  const {pad, flags, clipboard, open, state, values} = fixture();
  flags.trusted = false;
  await pad.run({type:'save', shelf:'session', note:SAMPLE});
  const [{id}] = await rows(pad, 'session');
  const copy = parsePadAction({type:'copy', shelf:'session', id, text:'forged'}); assert.ok(copy);
  await pad.run(copy);
  assert.deepEqual(clipboard, [SAMPLE.text]);
  flags.copyError = true;
  await assert.rejects(pad.run(copy), /copy/);
  await assert.rejects(pad.run({type:'promote', id}), /locked/);
  await assert.rejects(rows(pad, 'workspace'), /locked/);
  assert.equal((await rows(pad, 'session')).length, 1);
  assert.deepEqual(await rows(open(), 'session'), []);
  assert.deepEqual([state.size, values.size, flags.reads], [0,0,0]);
  await pad.run({type:'clear'});
  await assert.rejects(pad.run(copy), /missing/);
});

test('promotion survives reopening, does not cross workspaces, and deletion removes the encrypted copy', async () => {
  const {pad, flags, clipboard, state, values, open} = fixture();
  flags.trusted = false;
  await pad.run({type:'save', shelf:'session', note:SAMPLE});
  const [session] = await rows(pad,'session');
  flags.trusted = true;
  await pad.run({type:'promote', id:session.id});
  assert.deepEqual(await rows(pad, 'session'), []);
  const reads = flags.reads;
  const next = open();
  await rows(next,'session'); assert.equal(flags.reads, reads);
  const [{id, title, text}] = await rows(next,'workspace');
  assert.deepEqual({title,text}, SAMPLE);
  assert.deepEqual([...state.values()], [{version:1, ids:[id]}]);
  const other = fixture(values);
  await assert.rejects(other.pad.run({type:'copy', shelf:'workspace', id}), /missing/);
  await assert.rejects(other.pad.run({type:'remove', shelf:'workspace', id}), /missing/);
  assert.equal(other.flags.reads, 0);
  await pad.run({type:'copy', shelf:'workspace', id});
  assert.deepEqual(clipboard, [SAMPLE.text]);
  await next.run({type:'save', shelf:'workspace', id, note:{...SAMPLE,text:'改过'}});
  const [updated] = await rows(open(),'workspace');
  assert.equal(updated.text,'改过');
  assert.notEqual(updated.id, id, 'editing rotates the secret key identity');
  assert.equal(values.has('vscpost.scratchpad.v1.entry.' + id), false, 'the old secret is removed after index commit');
  await next.run({type:'remove', shelf:'workspace', id:updated.id});
  assert.deepEqual(await rows(open(),'workspace'), []);
  assert.equal(values.size,0);
});

test('write, verification or metadata failure preserves temporary data and rolls back storage', async () => {
  const {pad, flags, values, open} = fixture();
  await pad.run({type:'save', shelf:'session', note:SAMPLE});
  const [note] = await rows(pad,'session');
  for (const key of ['writeError','badRead','indexError'] as const) {
    flags[key] = true;
    await assert.rejects(pad.run({type:'promote', id:note.id}));
    flags[key] = false;
    assert.equal(values.size,0);
    assert.deepEqual(await rows(pad,'session'), [note]);
  }
  await pad.run({type:'promote', id:note.id});
  const [saved] = await rows(pad,'workspace');
  flags.indexError = true;
  await assert.rejects(pad.run({type:'remove', shelf:'workspace', id:saved.id}));
  assert.deepEqual(await rows(open(),'workspace'), [saved]);
});

test('a committed edit remains successful when cleanup of its old secret fails', async () => {
  const {pad, flags, values} = fixture();
  await pad.run({type:'save', shelf:'workspace', note:SAMPLE});
  const [original] = await rows(pad, 'workspace');
  flags.deleteError = true;
  await pad.run({type:'save', shelf:'workspace', id:original.id, note:{...SAMPLE, text:'new value'}});
  const [updated] = await rows(pad, 'workspace');
  assert.equal(updated.text, 'new value');
  assert.notEqual(updated.id, original.id);
  assert.equal(values.size, 2, 'failed cleanup leaves an encrypted but unindexed secret');
});

test('E4 captures selections in order and commits workspace batches atomically', async () => {
  const {pad, flags, values, open} = fixture();
  const selections = [' first\n', 'second  '];
  assert.equal(await pad.saveSelections('session', selections), 2);
  assert.deepEqual((await rows(pad, 'session')).map(entry => entry.text), selections);
  assert.equal(await pad.saveSelections('workspace', selections), 2);
  const saved = await rows(open(), 'workspace');
  assert.deepEqual(saved.map(entry => entry.text), selections);
  assert.equal(values.size, 2);

  flags.indexError = true;
  await assert.rejects(pad.saveSelections('workspace', ['one', 'two']));
  flags.indexError = false;
  assert.equal(values.size, 2, 'failed index commit removes every staged secret');
  assert.deepEqual((await rows(open(), 'workspace')).map(entry => entry.text), selections);
});

test('E4 capture limits and trust state are checked before changing either shelf', async () => {
  const {pad, flags} = fixture();
  await assert.rejects(pad.saveSelections('session', []), /invalid/);
  await assert.rejects(pad.saveSelections('session', Array.from({length:PAD_LIMIT + 1}, () => 'x')), /invalid/);
  flags.trusted = false;
  await assert.rejects(pad.saveSelections('workspace', ['private']), /locked/);
  assert.deepEqual(await rows(pad, 'session'), []);
  flags.trusted = true;
  await pad.saveSelections('session', Array.from({length:PAD_LIMIT}, (_, index) => String(index)));
  await assert.rejects(pad.saveSelections('session', ['overflow']), /full/);
  assert.equal((await rows(pad, 'session')).length, PAD_LIMIT);
});

test('E4 Webview capture envelope accepts only shelf and string text', () => {
  assert.deepEqual(parseSelectionCapture({type:'captureSelection', shelf:'session', text:'literal'}),
    {type:'captureSelection', shelf:'session', text:'literal'});
  for (const value of [null, {}, {type:'captureSelection', shelf:'other', text:'x'},
    {type:'captureSelection', shelf:'workspace', text:1}, {type:'captureSelection', shelf:'session', text:'x', id:'forged'}]) {
    const parsed = parseSelectionCapture(value);
    if (value && typeof value === 'object' && 'id' in value) assert.equal(parsed?.type, 'captureSelection');
    else assert.equal(parsed, undefined);
  }
});

test('clipboard capture envelope narrows shelf and strips extra fields', () => {
  assert.deepEqual(parseClipboardCapture({type: 'captureClipboard', shelf: 'session', extra: 'ignored'}),
    {type: 'captureClipboard', shelf: 'session'});
  assert.deepEqual(parseClipboardCapture({type: 'captureClipboard', shelf: 'workspace'}),
    {type: 'captureClipboard', shelf: 'workspace'});
  for (const invalid of [null, undefined, 'captureClipboard', {}, {type: 'captureClipboard'},
    {type: 'captureClipboard', shelf: 'other'}, {type: 'copy', shelf: 'session'}]) {
    assert.equal(parseClipboardCapture(invalid), undefined);
  }
});

test('both shelves serialize concurrent writes, enforce capacity and allow edits when full', async () => {
  const {pad} = fixture();
  for (const shelf of ['session','workspace'] as const) {
    await Promise.all(Array.from({length:PAD_LIMIT}, (_, i) => pad.run({type:'save', shelf, note:{title:'', text:String(i)}})));
    const items = await rows(pad,shelf);
    assert.equal(items.length, PAD_LIMIT); assert.equal(items[0].text,'49');
    await assert.rejects(pad.run({type:'save', shelf, note:SAMPLE}), /full/);
    await pad.run({type:'save', shelf, id:items[0].id, note:SAMPLE});
    assert.equal((await rows(pad,shelf))[0].text, SAMPLE.text);
  }
  const [item] = await rows(pad,'session');
  await assert.rejects(pad.run({type:'promote',id:item.id}), /full/);
  assert.equal((await rows(pad,'session')).length, PAD_LIMIT);
  await pad.run({type:'clear'});
  assert.equal((await rows(pad,'workspace')).length, PAD_LIMIT);
});

test('strict action and stored data boundaries reject malformed inputs, oversized UTF-8 and unknown indexes', async () => {
  assert.ok(isNote({title:'', text:'a'.repeat(16384)}));
  assert.ok(!isNote({title:'中', text:'a'.repeat(16382)}));
  assert.ok(!isEntryList([{id:'invalid', ...SAMPLE}]));
  for (const raw of [null, {}, {type:'list', shelf:'other'}, {type:'promote',id:'x'},
    {type:'save', shelf:'session', note:{title:'',text:''}}, {type:'save',shelf:'workspace',id:1,note:SAMPLE}]) {
    assert.equal(parsePadAction(raw), undefined);
  }
  const {state, pad, values} = fixture();
  state.set('vscpost.scratchpad.v1',{version:2, ids:[]});
  await assert.rejects(pad.run({type:'save',shelf:'workspace',note:SAMPLE}), /storage/);
  assert.equal(values.size,0);
});
