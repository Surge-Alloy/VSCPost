import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { verifyTlsTransport } from './tls-probe';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {measureDownload} from './bench';
import {sampleFirstTab} from './firstTabBench';
import {verifyTrust} from './trustHost';
import {verifyScratchpad} from './scratchpadHost';
import {verifyNetwork} from './networkHost';
import {verifyFileTools} from './fileToolHost';
import {verifyHover} from './hoverHost';

function requestTabs(): vscode.Tab[] {
  return vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => tab.label.startsWith('VSCPost 请求'));
}

async function countWindows(port: string): Promise<number> {
  const targets: unknown = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  assert.ok(Array.isArray(targets));
  return targets.filter((item: unknown) => typeof item === 'object' && item !== null && 'type' in item && item.type === 'page').length;
}

async function expectRequestTabs(count: number): Promise<void> {
  const deadline = Date.now() + 6000;
  let tabs: vscode.Tab[] = [];
  do {
    tabs = requestTabs();
    if (tabs.length === count) return;
    await new Promise<void>(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(`Expected ${count} request tabs; observed ${tabs.map(tab => tab.label).join(', ')}`);
}

/** Exercises request tabs without opening an auxiliary OS window or changing system focus. */
export async function run(): Promise<void> {
  console.log(`[VSCPost host] VS Code ${vscode.version}; Node ${process.versions.node}; Electron ${process.versions.electron}; ${process.platform}/${process.arch}`);
  const extension = vscode.extensions.getExtension('vscpost.vscpost');
  assert.ok(extension, 'extension manifest should be registered');
  assert.equal(vscode.workspace.getConfiguration('vscpost').get('timeoutMs'), 30000);
  const profile = process.env.VSCPOST_TEST_PROFILE; assert.ok(profile);
  const port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0];
  if (process.env.VSCPOST_MEMORY === '1') {
    const repeat = Number(process.env.VSCPOST_MEMORY_REPEAT ?? '1');
    assert.ok(Number.isInteger(repeat) && repeat >= 1 && repeat <= 10, 'VSCPOST_MEMORY_REPEAT must be 1..10');
    const baseline = process.memoryUsage();
    const runs: Array<Awaited<ReturnType<typeof measureDownload>>> = [];
    for (let index = 0; index < repeat; index++) {
      runs.push(await measureDownload(join(__dirname, 'bench.cjs')));
      console.log('VSCPOST_MEMORY_RUN ' + JSON.stringify({index: index + 1, result: runs[index]}));
    }
    const finalUsage = process.memoryUsage();
    const deltaMiB = (value: number, initial: number): number => Number(((value - initial) / (1024 * 1024)).toFixed(2));
    console.log('VSCPOST_MEMORY ' + JSON.stringify({repeat, baselineRss: baseline.rss, finalRss: finalUsage.rss,
      retainedDeltaMiB: deltaMiB(finalUsage.rss, baseline.rss), runs})); return;
  }
  if (process.env.VSCPOST_TRUST_TEST === '1') {await verifyTrust(port); return;}
  if (process.env.VSCPOST_BENCH === '1') {await sampleFirstTab(port); return;}
  await vscode.commands.executeCommand('vscpost.home.focus');
  if (process.env.VSCPOST_FILE_TEST === '1') {await verifyFileTools(port); return;}
  const initialWindows = await countWindows(port);
  await vscode.commands.executeCommand('vscpost.newRequest');
  assert.equal(extension.isActive, true);
  await expectRequestTabs(1);
  if (process.env.VSCPOST_NETWORK_TEST === '1') {
    await verifyNetwork(port, vscode.Uri.joinPath(extension.extensionUri, 'test', 'fixtures').fsPath);
    return;
  }
  await verifyHover(port);
  const captureDocument = await vscode.workspace.openTextDocument({language: 'plaintext', content: 'alpha\nAuthorization: Bearer secret\nomega'});
  const captureEditor = await vscode.window.showTextDocument(captureDocument, vscode.ViewColumn.One);
  captureEditor.selections = [
    new vscode.Selection(2, 0, 2, 5),
    new vscode.Selection(0, 0, 0, 5),
  ];
  await vscode.commands.executeCommand('vscpost.captureTemporary');
  const editorCaptures: unknown[] = await vscode.commands.executeCommand('vscpost.testScratchpad.takeSession') ?? [];
  assert.deepEqual(editorCaptures.map(item => item && typeof item === 'object' && 'text' in item ? item.text : undefined), ['alpha', 'omega']);
  captureEditor.selections = [new vscode.Selection(1, 0, 1, captureDocument.lineAt(1).text.length)];
  await vscode.commands.executeCommand('vscpost.captureTemporary');
  const rejectedCaptures: unknown[] = await vscode.commands.executeCommand('vscpost.testScratchpad.takeSession') ?? [];
  assert.deepEqual(rejectedCaptures, [], 'credential-shaped selections are rejected as an all-or-nothing batch');
  console.log('[VSCPost host] editor selection capture preserves document order and rejects credential text');
  if (!vscode.workspace.workspaceFolders?.length) await verifyScratchpad(port, 'empty');
  await vscode.commands.executeCommand('vscpost.newRequest');
  await expectRequestTabs(2);
  assert.equal(await countWindows(port), initialWindows);
  const active = vscode.window.tabGroups.activeTabGroup.activeTab;
  // The independent history copy was request 2, even though its tab has since closed.
  assert.equal(active?.label, 'VSCPost 请求 3');
  assert.ok(active); assert.ok(await vscode.window.tabGroups.close(active));
  await expectRequestTabs(1);
  await verifyTlsTransport(vscode.Uri.joinPath(extension.extensionUri, 'test', 'fixtures').fsPath);
  console.log('[VSCPost host] local ALPN + CONNECT + mTLS probe passed');
  console.log('[VSCPost host] primary sidebar, request tabs, independent tab close and no auxiliary window focus passed');
  console.log('[VSCPost host] actual request Webview: pointer/keyboard previews, protected fields, settings, method selection, sidebar MD5 and save/close/reopen/re-send passed');
}
