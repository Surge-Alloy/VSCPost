import assert from 'node:assert/strict';
import {setTimeout as pause} from 'node:timers/promises';
import {chromium, type CDPSession} from 'playwright-core';
import * as vscode from 'vscode';
import {writeFile, readFile, open, stat, unlink, readdir} from 'node:fs/promises';
import {basename, join} from 'node:path';
import {createHash} from 'node:crypto';
import {requestFrame} from './hoverHost';

type Evaluate = Awaited<ReturnType<typeof requestFrame>>;

async function sidebar(session: CDPSession): Promise<Evaluate> {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {return await requestFrame(session, '[data-sidebar-tab="files"]');} catch {await pause(100);}
  }
  throw new Error('Missing file tools tab in sidebar');
}

const MIB = 1024 * 1024;

async function until(run: Evaluate, condition: string): Promise<void> {
  const end = performance.now() + 15000;
  do {
    if (await run(`return ${condition}`)) return;
    await pause(25);
  } while (performance.now() < end);
  throw new Error(`File UI timeout for ${condition}, status ${await run("return el('#file-status').textContent")}`);
}

// A multiple of three keeps the independent Node encoder aligned except at EOF.
async function fixture(path: string, size: number) {
  const block = Buffer.alloc(48 * 1024);
  for (let i = 0; i < block.length; i++) block[i] = (i * 29 + 3) & 255;
  const source = createHash('sha256');
  const hex = createHash('sha256');
  const base64 = createHash('sha256');
  const file = await open(path, 'wx');
  try {
    const fullHex = block.toString('hex');
    const fullBase64 = block.toString('base64');
    for (let left = size; left > 0; left -= block.length) {
      const part = block.subarray(0, Math.min(left, block.length));
      await file.writeFile(part);
      source.update(part);
      hex.update(left >= block.length ? fullHex : part.toString('hex'));
      base64.update(left >= block.length ? fullBase64 : part.toString('base64'));
    }
  } finally {await file.close();}
  return {source: source.digest('hex'), hex: hex.digest('hex'), base64: base64.digest('hex')};
}

async function sha256(path: string): Promise<string> {
  const file = await open(path, 'r');
  const hash = createHash('sha256');
  const block = Buffer.alloc(64 * 1024);
  try {
    for (;;) {
      const {bytesRead} = await file.read(block);
      if (!bytesRead) return hash.digest('hex');
      hash.update(block.subarray(0, bytesRead));
    }
  } finally {await file.close();}
}

/** Exercises the real sidebar and VS Code simple file dialogs in a disposable profile. */
export async function verifyFileTools(port: string): Promise<void> {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  try {
    const run = await sidebar(await browser.newBrowserCDPSession());
    for (let attempt = 0; attempt < 60; attempt++) {
      if (await run("return !!el('#new').onclick && !el('#record-history').hidden")) break;
      await pause(100);
    }
    const state = await run(`return {nameTag:el('#file-name')?.tagName, pick:!!el('#file-pick').onclick,
      newRequest:!!el('#new').onclick, history:!el('#record-history').hidden,
      visible:el('[data-sidebar-tab="files"]').getClientRects().length>0, editorHidden:el('#tool-editor').hidden}`);
    assert.deepEqual(state, {nameTag:'STRONG', pick:true, newRequest:true, history:true, visible:true, editorHidden:true});
    assert.ok(await run(`return !el('#file-pick').disabled && el('#file-md5').disabled && el('#file-cancel').hidden && el('#file-result').readOnly`));
    console.log('[VSCPost host] independent file tool entry and idle state passed');
    await run("el('[data-sidebar-tab=\"files\"]').click()");
    assert.ok(await run("return !el('#file-tools').hidden && el('#file-pick').getClientRects().length>0"));

    const dialog = vscode.workspace.getConfiguration('files');
    const previous = dialog.inspect<boolean>('simpleDialog.enable')?.globalValue;
    const profile = process.env.VSCPOST_TEST_PROFILE;
    assert.ok(profile);
    const source = join(profile, 'd2-input.bin');
    const encoded = join(profile, 'd2-output.b64');
    const contents = Buffer.from([0, 1, 2, 3, 127, 128, 255]);
    await writeFile(source, contents);
    try {
      await dialog.update('simpleDialog.enable', true, vscode.ConfigurationTarget.Global);
      const page = browser.contexts().flatMap(context => context.pages()).find(item => item.url().includes('workbench'));
      assert.ok(page);
      const input = page.locator('.quick-input-widget:visible input:not([type=checkbox])').first();
      async function choose(button: string, path?: string): Promise<void> {
        await run(`el('#file-${button}').click()`);
        await input.waitFor({state: 'visible', timeout: 6000});
        if (path) await input.fill(path, {timeout: 6000});
        await input.press(path ? 'Enter' : 'Escape');
        await input.waitFor({state: 'hidden', timeout: 6000});
        if (!path) await until(run, "!el('#file-pick').disabled");
        else if (button === 'pick') {
          await until(run, `!el('#file-md5').disabled && el('#file-name').textContent===${JSON.stringify(basename(path))}`);
        }
      }
      await choose('pick');
      assert.ok(await run("return el('#file-md5').disabled"));
      const prefs = vscode.workspace.getConfiguration('vscpost.tools');
      const previousDisabled = prefs.inspect<string[]>('disabled')?.globalValue;
      try {
        await prefs.update('disabled', ['hex', 'md5'], vscode.ConfigurationTarget.Global);
        await until(run, "el('#file-md5').hidden && el('#file-hex-encode').hidden && el('#file-hex-decode').hidden");
        assert.ok(await run("return !el('#file-base64-encode').hidden"));
      } finally {await prefs.update('disabled', previousDisabled, vscode.ConfigurationTarget.Global);}
      await until(run, "!el('#file-md5').hidden && !el('#file-hex-encode').hidden");
      await choose('pick', source);
      assert.ok(await run("return !el('#file-tab-badge').hidden && el('#file-tab-badge').dataset.state==='ready'"));
      await run("el('#file-md5').click()");
      await until(run, "el('#file-result').value.length===32");
      assert.equal(await run("return el('#file-result').value"), createHash('md5').update(contents).digest('hex'));
      assert.ok(await run("return el('#file-base64-encode').disabled && !el('#file-tab-badge').hidden && el('#file-tab-badge').textContent==='✓'"));
      await choose('pick', source);
      await choose('base64-encode');
      assert.ok(await run("return !el('#file-base64-encode').disabled"));
      await choose('base64-encode', encoded);
      const saved = "el('#file-status').textContent.startsWith('已保存')";
      await until(run, saved);
      assert.ok(await run("return !el('#file-tab-badge').hidden && el('#file-tab-badge').textContent==='✓'"));
      assert.equal((await readFile(encoded)).toString(), contents.toString('base64'));
      assert.deepEqual(await readFile(source), contents);
      await run("el('[data-sidebar-tab=\"history\"]').click()");
      assert.ok(await run("return el('#file-tools').hidden && !el('#file-tab-badge').hidden && el('#file-tab-badge').textContent==='✓'"));
      await run("el('[data-sidebar-tab=\"files\"]').click()");
      console.log('[VSCPost host] VS Code simple dialogs, dismiss, MD5, Base64 save and live tab badge passed, source unchanged');
      if (process.env.VSCPOST_FILE_BENCH !== '1') return;
      const residue = async () => (await readdir(profile)).filter(name => name.startsWith('.vscpost-') && name.endsWith('.tmp')).length;
      for (const mib of [100, 25, 1]) {
        const path = join(profile, `bench-${mib}.bin`);
        const expected = await fixture(path, mib * MIB);
        try {
          for (const codec of ['hex', 'base64'] as const) {
            const output = `${path}.${codec}`;
            await choose('pick', path);
            const baseHeap = await run.heapUsed();
            const baseRss = process.memoryUsage.rss();
            let peakRss = baseRss;
            let peakHeap = baseHeap;
            let samples = 0;
            let sawBackgroundProgress = false;
            const timer = setInterval(() => {peakRss = Math.max(peakRss, process.memoryUsage.rss());}, 10);
            try {
              await choose(`${codec}-encode`, output);
              await run("el('[data-sidebar-tab=\"history\"]').click()");
              const end = performance.now() + 30000;
              do {
                peakHeap = Math.max(peakHeap, await run.heapUsed());
                samples++;
                const progressSummary = await run(`return el('#file-tools').hidden &&
                  el('#file-status').textContent.startsWith('读取') &&
                  !el('#file-tab-badge').hidden &&
                  el('#file-tab-badge').dataset.state==='running' &&
                  el('#file-summary').textContent.includes(el('#file-status').textContent)`);
                if (progressSummary) {
                  const firstProgressUpdate = !sawBackgroundProgress;
                  sawBackgroundProgress = true;
                  assert.equal(await run("return el('#file-tools').hidden"), true);
                  if (firstProgressUpdate) console.log('[VSCPost host] background file tab badge tracks live progress');
                }
                if (await run(`return ${saved}`)) break;
                await pause(20);
              } while (performance.now() < end);
              assert.ok(await run(`return ${saved}`));
              if (mib >= 25) {
                assert.ok(sawBackgroundProgress, 'Background file tab badge should track a progress update');
              }
              await run("el('[data-sidebar-tab=\"files\"]').click()");
            } finally {clearInterval(timer);}
            const bytes = (await stat(output)).size;
            assert.equal(bytes, codec === 'hex' ? 2 * mib * MIB : Math.ceil(mib * MIB / 3) * 4);
            const digest = await sha256(output);
            assert.equal(digest, expected[codec]);
            assert.equal(await sha256(path), expected.source);
            if (mib < 100) {
              const restored = `${output}.decoded`;
              await choose('pick', output);
              await choose(`${codec}-decode`, restored);
              await until(run, saved);
              assert.equal(await sha256(restored), expected.source);
              await unlink(restored);
            }
            await unlink(output);
            const leftovers = await residue();
            console.log('D2_SAMPLE ' + JSON.stringify({mib, codec, bytes, digest, baseRss, peakRss, baseHeap, peakHeap, samples, leftovers, roundTrip: mib < 100}));
            assert.equal(leftovers, 0);
            if (mib === 100) assert.ok(peakRss - baseRss <= 40 * MIB, '100 MiB conversion RSS budget exceeded');
          }
          if (mib === 100) {
            const target = `${path}.cancel`;
            await choose('pick', path);
            await choose('hex-encode', target);
            await until(run, "!el('#file-cancel').hidden && el('#file-progress').value>0");
            const start = performance.now();
            await run("el('#file-cancel').click()");
            await until(run, "el('#file-status').textContent==='任务已取消。'");
            const cancelMs = Math.ceil(performance.now() - start);
            await assert.rejects(stat(target), {code: 'ENOENT'});
            const leftovers = await residue();
            console.log('D2_CANCEL ' + JSON.stringify({cancelMs, leftovers}));
            assert.equal(leftovers, 0);
            assert.ok(cancelMs <= 1000, 'Cancel acknowledgement exceeded one second');
          }
        } finally {await unlink(path);}
      }
    } finally {await dialog.update('simpleDialog.enable', previous, vscode.ConfigurationTarget.Global);}
  } finally {await browser.close();}
}
