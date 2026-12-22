import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {link, mkdir, mkdtemp, readFile, readdir, rm, truncate, writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {renameSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {test} from 'node:test';
import {FileToolFailure, FileToolSession, FILE_TOOL_CHUNK_BYTES, FILE_TOOL_MAX_BYTES} from '../src/fileToolHost';
import {parseFileToolMessage} from '../src/fileToolProtocol';

test('file task streams empty, boundary and larger inputs into MD5', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'vscpost-file-tool-'));
  try {
    const cases = [
      ['empty', Buffer.alloc(0)],
      ['one', Buffer.from([0])],
      ['two', Buffer.from([0, 1])],
      ['three', Buffer.from([0, 1, 2])],
      ['before', Buffer.alloc(FILE_TOOL_CHUNK_BYTES - 1, 0x42)],
      ['boundary', Buffer.alloc(FILE_TOOL_CHUNK_BYTES, 0x41)],
      ['larger', Buffer.alloc(FILE_TOOL_CHUNK_BYTES + 1, 0x5a)],
    ] as const;
    for (const [name, contents] of cases) {
      const path = join(directory, name);
      await writeFile(path, contents);
      const session = new FileToolSession(() => true);
      const selected = await session.select(path);
      assert.equal(selected.filename, name);
      assert.equal(selected.size, contents.length);
      const progress: number[] = [];
      const task = session.startMd5(selected.id, value => progress.push(value.bytesRead));
      const result = await task.result;
      assert.equal(result.bytesRead, contents.length);
      assert.equal(result.md5, createHash('md5').update(contents).digest('hex'));
      assert.equal(progress.at(-1), contents.length);
      await session.clear();
    }
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});

test('file task rejects trust loss, stale files and cancellation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'vscpost-file-tool-'));
  try {
    const path = join(directory, 'sample');
    await writeFile(path, Buffer.alloc(FILE_TOOL_CHUNK_BYTES * 32, 0x33));
    let trusted = true;
    const session = new FileToolSession(() => trusted);
    const selected = await session.select(path);
    await truncate(path, 1);
    const stale = session.startMd5(selected.id, () => undefined);
    await assert.rejects(stale.result, error => error instanceof FileToolFailure && error.code === 'read');
    await session.clear();

    await writeFile(path, Buffer.alloc(FILE_TOOL_CHUNK_BYTES * 32, 0x33));
    const selectedAgain = await session.select(path);
    let taskId = '';
    const task = session.startMd5(selectedAgain.id, () => {
      if (taskId) session.cancel(taskId);
    });
    taskId = task.taskId;
    await assert.rejects(task.result, error => error instanceof FileToolFailure && error.code === 'cancelled');
    trusted = false;
    await assert.rejects(session.select(path), error => error instanceof FileToolFailure && error.code === 'trust');
    await session.clear();
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});

test('file conversions commit valid output and preserve targets after malformed input', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'vscpost-file-convert-'));
  try {
    const source = join(directory, 'source.bin');
    const output = join(directory, 'output.b64');
    const original = Buffer.from([0, 1, 2, 127, 128, 255]);
    await writeFile(source, original);
    const session = new FileToolSession(() => true);
    const grant = await session.select(source);
    const converted = session.startConversion(grant.id, 'base64-encode', output, () => undefined, async () => false);
    assert.equal((await converted.result).bytesWritten, original.toString('base64').length);
    assert.equal((await readFile(output)).toString(), original.toString('base64'));
    assert.deepEqual(await readFile(source), original);

    let cancelTask = '';
    const cancelGrant = await session.select(source);
    const cancelled = session.startConversion(cancelGrant.id, 'hex-encode', join(directory, 'cancelled.hex'), progress => {
      if (progress.bytesRead > 0) session.cancel(cancelTask);
    }, async () => false);
    cancelTask = cancelled.taskId;
    await assert.rejects(cancelled.result, error => error instanceof FileToolFailure && error.code === 'cancelled');
    assert.equal((await readdir(directory)).some(name => name.endsWith('.tmp')), false);

    await writeFile(source, Buffer.from('bad!'));
    const invalid = await session.select(source);
    const rejected = session.startConversion(invalid.id, 'base64-decode', output, () => undefined, async () => true);
    await assert.rejects(rejected.result, error => error instanceof FileToolFailure && error.code === 'format');
    assert.equal((await readFile(output)).toString(), original.toString('base64'));
    const same = await session.select(source);
    const conflict = session.startConversion(same.id, 'hex-encode', source, () => undefined, async () => true);
    await assert.rejects(conflict.result, error => error instanceof FileToolFailure && error.code === 'conflict');
    assert.equal((await readFile(source)).toString(), 'bad!');
    assert.equal((await readdir(directory)).some(name => name.endsWith('.tmp')), false);
  } finally {await rm(directory, {recursive: true, force: true});}
});
test('file grants expire, reject aliases, and recheck destinations after confirmation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'vscpost-file-grants-'));
  try {
    const file = join(directory, 'source');
    const alias = join(directory, 'alias');
    const output = join(directory, 'output');
    await writeFile(file, 'abc');
    await link(file, alias);
    await writeFile(output, 'original');
    const session = new FileToolSession(() => true);
    const stale = await session.select(output);
    const grant = await session.select(file);
    assert.throws(() => session.selectedPath(stale.id), {code: 'not-found'});
    const convert = (id: string, target: string, confirm: () => Promise<boolean>) =>
      session.startConversion(id, 'hex-encode', target, () => {}, confirm).result;
    await assert.rejects(convert(grant.id, alias, async () => true), {code: 'conflict'});
    await assert.rejects(convert((await session.select(file)).id, output, async () => false), {code: 'cancelled'});
    assert.equal(await readFile(output, 'utf8'), 'original');
    await assert.rejects(convert((await session.select(file)).id, output, async () => {
      await writeFile(output, 'concurrent change');
      return true;
    }), {code: 'conflict'});
    assert.equal(await readFile(output, 'utf8'), 'concurrent change');
    const current = await session.select(file);
    await convert(current.id, output, async () => true);
    assert.throws(() => session.selectedPath(current.id), {code: 'not-found'});
    assert.equal(await readFile(output, 'utf8'), '616263');
    assert.equal(await readFile(alias, 'utf8'), 'abc');
    await assert.rejects(convert((await session.select(file)).id, join(output, 'no-parent'), async () => true), {code: 'write'});
    await truncate(file, FILE_TOOL_MAX_BYTES + 1);
    await assert.rejects(session.select(file), {code: 'too-large'});
    assert.equal((await readdir(directory)).some(name => name.endsWith('.tmp')), false);
  } finally {await rm(directory, {recursive: true, force: true});}
});

test('view teardown and trust loss stop in-flight writes before replacing the destination', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'vscpost-file-lifecycle-'));
  try {
    const file = join(directory, 'source');
    const output = join(directory, 'output');
    await writeFile(file, Buffer.alloc(2 * 1024 * 1024, 0x73));
    await writeFile(output, 'keep');
    for (const code of ['cancelled', 'trust', 'read']) {
      let trusted = true;
      const session = new FileToolSession(() => trusted);
      const grant = await session.select(file);
      let cleanup: Promise<void> | undefined;
      const task = session.startConversion(grant.id, 'hex-encode', output, progress => {
        if (!progress.bytesRead) return;
        if (code === 'cancelled') cleanup = session.clear();
        else if (code === 'trust') trusted = false;
        else if (progress.bytesRead < progress.totalBytes) {
          renameSync(file, join(directory, 'previous'));
          writeFileSync(file, 'replacement');
        }
      }, async () => true);
      await assert.rejects(task.result, {code});
      await cleanup;
      trusted = true;
      assert.throws(() => session.selectedPath(grant.id), {code: 'not-found'});
      assert.equal(await readFile(output, 'utf8'), 'keep');
      assert.equal((await readdir(directory)).some(name => name.endsWith('.tmp')), false);
    }
  } finally {await rm(directory, {recursive: true, force: true});}
});

if (process.platform === 'win32') test('read-only Windows destination preserves existing bytes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'vscpost-file-acl-'));
  try {
    const restricted = join(directory, 'restricted');
    await mkdir(restricted);
    const file = join(directory, 'input');
    const target = join(restricted, 'output');
    await writeFile(file, 'abc');
    await writeFile(target, 'keep');
    // Only deny new files in this disposable child directory. No inheritance or global ACL edits.
    execFileSync('icacls.exe', [restricted, '/deny', '*S-1-1-0:(WD)'], {windowsHide: true});
    const session = new FileToolSession(() => true);
    const grant = await session.select(file);
    const task = session.startConversion(grant.id, 'base64-encode', target, () => {}, async () => true);
    await assert.rejects(task.result, {code: 'write'});
    assert.equal(await readFile(target, 'utf8'), 'keep');
    assert.deepEqual(await readdir(restricted), ['output']);
  } finally {await rm(directory, {recursive: true, force: true});}
});

test('file task protocol accepts only bounded UUID messages', () => {
  const id = '00000000-0000-4000-8000-000000000000';
  assert.deepEqual(parseFileToolMessage({type: 'fileMd5', fileId: id}), {type: 'fileMd5', fileId: id});
  assert.equal(parseFileToolMessage({type: 'fileMd5', fileId: 'path'}), undefined);
  assert.deepEqual(parseFileToolMessage({type: 'fileCancel', taskId: id}), {type: 'fileCancel', taskId: id});
  assert.deepEqual(parseFileToolMessage({type: 'filePick'}), {type: 'filePick'});
  assert.equal(parseFileToolMessage({type: 'fileConvert', fileId: id, operation: 'unsupported'}), undefined);
  assert.deepEqual(parseFileToolMessage({type: 'fileConvert', fileId: id, operation: 'hex-decode', path: 'ignored'}),
    {type: 'fileConvert', fileId: id, operation: 'hex-decode'});
});
