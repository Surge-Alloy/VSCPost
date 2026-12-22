import assert from 'node:assert/strict';
import {test} from 'node:test';
import {CredentialVault} from '../src/credentialVault';
import {parseLibraryAction} from '../src/libraryProtocol';
import {missingFields, REQUIRED_VALUE} from '../src/requiredFields';
import {historySnapshot} from '../src/historySnapshot';
import {RequestHistory} from '../src/requestHistory';
import {RequestLibrary} from '../src/requestLibrary';
import {parseClientMessage, type RequestDraft} from '../src/protocol';

function fixture() {
  const state = new Map<string, unknown>();
  const secrets = new Map<string, string>();
  const library = new RequestLibrary({get: key => state.get(key),
    update: async (key: string, value: unknown) => {state.set(key, value);}},
  {get: async key => secrets.get(key), store: async (key, value) => {secrets.set(key, value);}, delete: async key => {secrets.delete(key);}});
  return {library, state, secrets};
}
const draft: RequestDraft = {method: 'PATCH', url: 'http://127.0.0.1:1234/items?a=raw', query: [['tag', 'one'], ['tag', 'two']],
  headers: [['X-Item', 'first'], ['X-Item', 'second'], ['Authorization', 'private-demo-value']], body: '{"ok":true}'};

test('saved request reopens without sending and retains repeated field order', async () => {
  const {library, state} = fixture();
  const saved = await library.save('Update item', draft);
  assert.equal(library.list().length, 1);
  assert.deepEqual(await library.open(saved.id), {...saved, draft});
  assert.deepEqual([...state.values()], [{schemaVersion: 2, collections: library.listCollections(), entries: [saved]}]);
  assert.deepEqual(parseClientMessage({type: 'send', save: false, draft})?.type, 'send');
});

test('saved form draft reopens with literal encoding mode and raw-body state intact', async () => {
  const {library} = fixture();
  const formDraft: RequestDraft = {...draft, body: undefined, payload: {
    kind: 'form', fields: [['q', 'a%20b+c']], autoEncode: false, rawBody: 'q=a&b=%GG'}};
  const saved = await library.save('Literal form', formDraft);
  assert.deepEqual((await library.open(saved.id)).draft, formDraft);
});

test('version 2 secrets take precedence, reject damaged records without fallback and delete both versions', async () => {
  const {library, secrets} = fixture();
  const legacy = await library.save('Versioned', draft);
  const current: RequestDraft = {...draft, version: 2, url: `${draft.url}&next=3`, query: []};
  await library.save('Versioned', current, legacy.id);
  assert.ok(secrets.has(`vscpost.request.${legacy.id}`));
  assert.ok(secrets.has(`vscpost.request.v2.${legacy.id}`));
  assert.deepEqual((await library.open(legacy.id)).draft, current);
  secrets.set(`vscpost.request.v2.${legacy.id}`, JSON.stringify({schemaVersion: 1, draft}));
  await assert.rejects(library.open(legacy.id), /record/);
  await library.deleteRequest(legacy.id);
  assert.ok(!secrets.has(`vscpost.request.${legacy.id}`));
  assert.ok(!secrets.has(`vscpost.request.v2.${legacy.id}`));
});

test('serialized saves preserve entries and reject duplicates and invalid records', async () => {
  const {library} = fixture();
  const entries = await Promise.all([library.save('One', draft), library.save('Two', draft)]);
  assert.equal(library.list().length, 2);
  await assert.rejects(library.save('One', draft), /duplicate/);
  assert.equal(await library.open(entries[1].id).then(value => value.draft.method), 'PATCH');
});

test('updates the originating request, saves a copy under a new name and rejects a damaged index', async () => {
  const {library, state} = fixture();
  const origin = await library.save('Original', draft);
  await library.save('Original', {...draft, method: 'REPORT'}, origin.id);
  assert.equal((await library.open(origin.id)).draft.method, 'REPORT');
  const copy = await library.save('Copy', draft, origin.id);
  assert.notEqual(copy.id, origin.id);
  state.set('vscpost.savedRequests.v1', {schemaVersion: 2, entries: []});
  await assert.rejects(library.save('Other', draft), /index/);
});


test('v0.4 records reuse the encrypted snapshot when moved or renamed in v0.5', async () => {
  const {library, state, secrets} = fixture();
  const id = 'abcdef01-0000-4000-8000-000000000001';
  state.set('vscpost.savedRequests.v1', {schemaVersion: 1, entries: [{id, name: 'health'}]});
  const secret = JSON.stringify({schemaVersion: 1, draft});
  secrets.set(`vscpost.request.${id}`, secret);
  const left = await library.createCollection('Billing');
  const right = await library.createCollection('Users');
  await library.editEntry(id, {collectionId: left.id});
  const second = await library.save('health', draft, undefined, right.id);
  await assert.rejects(library.editEntry(id, {collectionId: right.id}), /duplicate/);
  await library.renameCollection(left.id, 'Payments');
  await library.editEntry(id, {name: 'ping'});
  assert.deepEqual(library.list(left.id).map(item => item.name), ['ping']);
  assert.deepEqual(library.list(right.id).map(item => item.name), ['health']);
  assert.equal(secrets.get(`vscpost.request.${id}`), secret);
  await assert.rejects(library.deleteCollection(left.id), /nonempty/);
  await library.deleteRequest(id);
  assert.ok(!secrets.has(`vscpost.request.${id}`));
  await library.deleteCollection(left.id);
  assert.deepEqual((await library.open(second.id)).draft, draft);
});

function historyFixture() {
  const state = new Map<string, unknown>();
  const store = {get: (key: string) => state.get(key), update: async (key: string, value: unknown) => {state.set(key, value);}};
  let now = 2_000_000_000_000;
  const reload = () => new RequestHistory(store, () => now);
  return {history: reload(), state, reload, advance: (ms: number) => {now += ms;}};
}

test('history stores a minimal origin, bounded result, and known method only', async () => {
  const {history, state} = historyFixture();
  await history.begin('private-custom-verb', 'https://u:secret@example.test:8080/private/key?q=secret#token')(200);
  const raw = JSON.stringify([...state.values()]);
  for (const marker of ['secret', 'private', 'token', '/key', 'u:']) assert.ok(!raw.includes(marker));
  const {id, availability, ...row} = history.read().entries[0];
  assert.equal(availability, 'summary'); assert.equal(id.length, 36);
  assert.deepEqual(row, {time: 2_000_000_000_000, origin: 'https://example.test:8080', method: 'CUSTOM', result: 200});
});

test('history enforces count and seven-day expiry on disk and on reload', async () => {
  const {history, reload, state, advance} = historyFixture();
  for (let i = 0; i < 205; i++) {advance(1); await history.begin('POST', 'http://example.test')(201);}
  assert.equal(reload().read().entries.length, 200);
  advance(7 * 24 * 60 * 60 * 1000);
  assert.equal(reload().read().entries.length, 0);
  assert.equal(await history.prune(), true);
  assert.ok(!JSON.stringify([...state.values()]).includes('example.test'));
});

test('pause and clear persist and invalidate active attempts, even after recording resumes', async () => {
  const {history, reload} = historyFixture();
  const send = () => history.begin('GET', 'http://example.test');
  await send()(200);
  const pending = send();
  await history.setEnabled(false);
  const duringPause = send();
  assert.equal(reload().read().enabled, false);
  await history.setEnabled(true);
  await Promise.all([pending(200), duringPause(200)]);
  assert.equal(history.read().entries.length, 1);
  const beforeClear = send();
  await history.clear();
  await beforeClear(200);
  assert.deepEqual(reload().read(), {enabled: true, retain: false, entries: [], warning: ''});
});


test('saved templates retain the reference and per-tab environment; vault partitions origins, profiles and workspaces', async () => {
  const {library, state, secrets} = fixture();
  const auth = {kind: 'bearer', ref: 'shared'} as const;
  const template = {...draft, url: '{{root}}/items', environment: 'dev', auth};
  const saved = await library.save('Template', template);
  assert.deepEqual((await library.open(saved.id)).draft, template);
  const store = {get: async (key: string) => secrets.get(key), store: async (key: string, value: string) => {secrets.set(key,value);}, delete: async (key: string) => {secrets.delete(key);}};
  const make = (data: Map<string, unknown>) => new CredentialVault({get: key => data.get(key), update: async (key, value) => {data.set(key,value);}}, store);
  const vault = make(state);
  const origin = 'https://example.test';
  const key = await vault.key(origin, 'dev', auth);
  await vault.update(key, 'demo-only-value');
  assert.equal(await vault.get(await make(state).key(origin, 'dev', auth)), 'demo-only-value');
  for (const other of [await vault.key(origin, 'qa', auth), await vault.key('https://second.test','dev',auth), await make(new Map()).key(origin,'dev',auth)]) assert.equal(await vault.get(other), undefined);
  assert.ok(!JSON.stringify([...state.values()]).includes('demo-only-value'));
  await vault.update(key);
  assert.equal(await vault.get(key), undefined);
});

const V1 = 'vscpost.history.v1';
const V2 = 'vscpost.history.v2';
function recentFixture(budget?: number) {
  const state = new Map<string, unknown>();
  const secrets = new Map<string, string>();
  const failures = {store: false, remove: false, verify: false, migrate: false};
  let now = 2_000_000_000_000;
  const store = {get: (key: string) => state.get(key), update: async (key: string, value: unknown) => {
    if (value === undefined) state.delete(key);
    else state.set(key, failures.migrate && key === V2 ? {} : structuredClone(value));
  }};
  const vault = {
    get: async (key: string) => failures.verify ? undefined : secrets.get(key),
    store: async (key: string, value: string) => {if (failures.store) throw new Error('disk'); secrets.set(key, value);},
    delete: async (key: string) => {if (failures.remove) throw new Error('busy'); secrets.delete(key);}
  };
  const reload = () => new RequestHistory(store, () => now, vault, budget);
  return {history: reload(), state, secrets, failures, reload, advance: (ms: number) => {now += ms;},
    library: new RequestLibrary(store, vault)};
}

test('B1 isolates pre-expansion copies by dispatch and never exposes the draft via sidebar or index', async () => {
  const {history, state, secrets, reload} = recentFixture();
  const source: RequestDraft = {...draft, url: '{{root}}/PRIVATE_PATH?api%5Fkey=PRIVATE_KEY&x=a%20b#PRIVATE_FRAGMENT',
    auth: {kind: 'bearer', ref: 'reference'}, environment: 'dev', body: 'FIRST_BODY'};
  const finish = history.begin('PATCH', 'https://example.test/expanded?secret=PRIVATE', source);
  source.body = 'SECOND_BODY';
  await history.begin('PATCH', 'https://example.test/expanded', source)(201);
  await finish(200);
  const [first, second] = history.read().entries;
  assert.notEqual(first.id, second.id);
  const copy = await history.open(first.id);
  assert.equal(copy.body, 'FIRST_BODY');
  assert.equal((await history.open(second.id)).body, 'SECOND_BODY');
  assert.deepEqual(copy.auth, source.auth);
  assert.equal(copy.url, `{{root}}/PRIVATE_PATH?api%5Fkey=${REQUIRED_VALUE}&x=a%20b`);
  assert.deepEqual(missingFields(copy), ['URL', 'Header']);
  assert.ok(!JSON.stringify(copy).includes('private-demo-value'));
  assert.equal(secrets.size, 0);
  assert.doesNotMatch(JSON.stringify([history.read(), ...state.values()]), /PRIVATE|BODY|expanded|reference|private-demo-value/);
  assert.equal(reload().read().entries[0].availability, 'summary');
  await assert.rejects(reload().open(first.id));
  await assert.rejects(recentFixture().history.open(first.id), /missing/);
});

test('B1 redacts structured fields and raw sensitive bodies, strips file grants, preserves templates', () => {
  const slot = 'aaaa0000-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const clean = historySnapshot({...draft, body: undefined, query: [['password', 'PRIVATE'], ['token', '{{ref}}']],
    payload: {kind: 'multipart', parts: [{kind: 'text', name: 'secret', value: 'PRIVATE'},
      {kind: 'file', name: 'item', file: {slot, filename: 'PRIVATE.txt'}}]}});
  assert.deepEqual(missingFields(clean), ['Header', 'Query', 'Multipart', '文件']);
  assert.ok(!JSON.stringify(clean).includes(slot));
  assert.doesNotMatch(JSON.stringify(clean), /PRIVATE|private-demo-value/);
  assert.equal(clean.query[1][1], '{{ref}}');
  assert.equal(historySnapshot({...draft, body: '{"token":"PRIVATE"}'}).body, REQUIRED_VALUE);
  assert.equal(historySnapshot({...draft, body: '{"api key":"PRIVATE"}'}).body, REQUIRED_VALUE);
  assert.equal(historySnapshot({...draft, body: '{"to\\u006ben":"PRIVATE"}'}).body, REQUIRED_VALUE);
  const form = historySnapshot({...draft, body: undefined, payload: {kind: 'form', fields: [['api_key', 'PRIVATE']]}});
  assert.deepEqual(missingFields(form), ['Header', '表单']);
  const rawForm = historySnapshot({...draft, body: undefined, payload: {kind: 'form', fields: [['note', 'ok']],
    autoEncode: false, rawBody: 'password=PRIVATE&note=ok'}});
  assert.equal(rawForm.payload?.kind === 'form' ? rawForm.payload.rawBody : undefined, REQUIRED_VALUE);
  assert.deepEqual(missingFields(rawForm), ['Header', '表单']);
});

test('B1 evicts oldest session bytes without discarding summaries', async () => {
  const {history} = recentFixture(Buffer.byteLength(JSON.stringify(historySnapshot(draft))));
  for (let i = 0; i < 2; i++) await history.begin('PATCH', draft.url, draft)(200);
  assert.deepEqual(history.read().entries.map(entry => entry.availability), ['session', 'summary']);
  await assert.rejects(history.open(history.read().entries[1].id));
});

test('B1 accounts for simultaneous requests, ignores duplicate completion and keeps inaccessible secrets', async () => {
  const {history, failures, secrets} = recentFixture(Buffer.byteLength(JSON.stringify(historySnapshot(draft))));
  const first = history.begin('PATCH', draft.url, draft);
  const second = history.begin('PATCH', draft.url, draft);
  await first(200); await second(201); await second(202);
  assert.deepEqual(history.read().entries.map(entry => entry.availability), ['session', 'summary']);
  await history.setRetention(true);
  await history.begin('PATCH', draft.url, draft)(201);
  failures.verify = true;
  await assert.rejects(history.open(history.read().entries[0].id), /unavailable/);
  assert.equal(secrets.size, 1);
});

test('B1 encrypted copies survive reload, expire at seven days and are removed on overflow or clear', async () => {
  const {history, reload, secrets, advance, state} = recentFixture();
  await history.setRetention(true);
  await history.begin('PATCH', draft.url, draft)(200);
  const first = history.read().entries[0].id;
  assert.deepEqual(await reload().open(first), historySnapshot(draft));
  for (let i = 0; i < 200; i++) await history.begin('PATCH', draft.url, draft)(200);
  assert.equal(secrets.size, 200);
  assert.ok(![...secrets.keys()].some(key => key.endsWith(first)));
  assert.doesNotMatch(JSON.stringify([...state.values()]), /items|private-demo-value|X-Item/);
  assert.ok([...secrets.values()].every(value => !value.includes('private-demo-value')));
  advance(7 * 86400000); await history.prune(); assert.equal(secrets.size, 0);
  await history.begin('PATCH', draft.url, draft)(200);
  const late = history.begin('GET', draft.url, draft);
  await history.clear(); await late(200); assert.equal(secrets.size, 0);
  assert.equal(reload().read().entries.length, 0);
});

test('B1 failed secret writes fall back to summaries; cleanup retries after reload', async () => {
  const {history, failures, secrets, reload} = recentFixture();
  await history.setRetention(true);
  failures.store = true;
  await history.begin('PATCH', draft.url, draft)(200);
  assert.equal(history.read().entries[0].availability, 'summary'); assert.match(history.read().warning, /失败/);
  failures.store = false; failures.verify = true;
  await history.begin('PATCH', draft.url, draft)(200);
  assert.equal(secrets.size, 0);
  failures.verify = false;
  await history.begin('PATCH', draft.url, draft)(200);
  failures.remove = true;
  await history.remove(history.read().entries[0].id);
  assert.equal(secrets.size, 1); assert.match(history.read().warning, /待清理/);
  failures.remove = false; await reload().prune(); assert.equal(secrets.size, 0);
});

test('B1 verifies migration, refuses unknown versions, and downgrades only current summaries', async () => {
  const {history, state, failures, reload, secrets} = recentFixture();
  const old = {version: 1, enabled: false, entries: [{method: 'GET', time: 2_000_000_000_000, origin: 'https://old.test', result: 200}]};
  state.set(V1, old); failures.migrate = true;
  await assert.rejects(history.prune()); assert.deepEqual(state.get(V1), old); assert.ok(!state.has(V2));
  failures.migrate = false; await history.prune(); assert.ok(!state.has(V1));
  assert.equal(history.read().enabled, false); assert.equal(history.read().entries[0].availability, 'summary');
  await history.clear(); await history.setEnabled(true); await history.setRetention(true);
  await history.begin('PATCH', draft.url, draft)(201);
  await history.downgrade(); assert.equal(secrets.size, 0);
  assert.ok(!state.has(V2)); assert.doesNotMatch(JSON.stringify(state.get(V1)), /old.test|encrypted|id/);
  assert.equal(reload().read().entries[0].result, 201);
  state.set(V2, {version: 7}); await assert.rejects(reload().clear()); assert.deepEqual(state.get(V2), {version: 7});
});

test('B1 keeps legacy same-name requests and named copies independent of clear and purge', async () => {
  const {history, library, secrets} = recentFixture();
  const left = await library.createCollection('L'); const right = await library.createCollection('R');
  const first = await library.save('same', draft, undefined, left.id);
  const second = await library.save('same', {...draft, body: 'second'}, undefined, right.id);
  await history.setRetention(true); await history.begin('PATCH', draft.url, draft)(200);
  const copy = await library.save('copy', await history.open(history.read().entries[0].id));
  await history.setRetention(false); await history.purge();
  assert.equal(history.read().entries[0].availability, 'summary');
  await history.clear(); assert.equal(secrets.size, 3);
  assert.deepEqual((await library.open(first.id)).draft, draft);
  assert.equal((await library.open(second.id)).draft.body, 'second');
  assert.deepEqual((await library.open(copy.id)).draft, historySnapshot(draft));
  assert.equal(parseLibraryAction({action:'move',id:first.id,group:right.id}), undefined);
  assert.equal(parseLibraryAction({action:'reopen',id:'not-an-id'}), undefined);
  assert.deepEqual(parseLibraryAction({action:'reopen',id:first.id,draft}), {action:'reopen',id:first.id});
});
