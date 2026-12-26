import assert from 'node:assert/strict';
import {setTimeout as pause} from 'node:timers/promises';
import {chromium} from 'playwright-core';
import * as vscode from 'vscode';
import {requestFrame} from './hoverHost';

/** Exercises restricted mode and the user's grant in a disposable, local workspace. */
export async function verifyTrust(port: string): Promise<void> {
  assert.equal(vscode.workspace.isTrusted, false);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  try {
    const session = await browser.newBrowserCDPSession();
    await vscode.commands.executeCommand('vscpost.newRequest');
    let run: Awaited<ReturnType<typeof requestFrame>> | undefined;
    for (let i = 0; i < 60 && !run; i++) {
      // The DOM exists before the first host trust message. Wait for that message,
      // not just for the editor controls to be constructed.
      try {run = await requestFrame(session, '#trust:not([hidden])');} catch {await pause(60);}
    }
    assert.ok(run);
    assert.ok(await run("return !el('#trust').hidden && el('#send').disabled && el('#save-draft').disabled"));
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab; assert.ok(tab);
    await vscode.commands.executeCommand('vscpost.home.focus');
    let sidebar: Awaited<ReturnType<typeof requestFrame>> | undefined;
    for (let i = 0; i < 60 && !sidebar; i++) {
      try {sidebar = await requestFrame(session, '#filter:disabled');} catch {await pause(100);}
    }
    assert.ok(sidebar);
    assert.ok(await sidebar("return el('#record-history').hidden && !el('[data-reopen]') && !el('[data-open]')"));
    await vscode.commands.executeCommand('vscpost.openScratchpad');
    let pad: Awaited<ReturnType<typeof requestFrame>> | undefined;
    for (let i = 0; i < 60 && !pad; i++) {
      try {pad = await requestFrame(session, '#scratchpad #quick-save:not(:disabled)');} catch {await pause(100);}
    }
    assert.ok(pad);
    assert.ok(await pad("return el('#quick-shelf-workspace').disabled && el('#workspace-lifetime').textContent.includes('信任工作区')"));
    await vscode.commands.executeCommand('workbench.trust.manage');
    const page = browser.contexts().flatMap(context => context.pages()).find(item => item.url().includes('workbench')); assert.ok(page);
    await page.getByRole('button', {name: 'Trust', exact: true}).first().click({timeout:6000});
    for (let i=0; i<60 && !vscode.workspace.isTrusted; i++) await pause(50);
    assert.ok(vscode.workspace.isTrusted);
    for (let i = 0; i < 60 && !await pad("return !el('#quick-shelf-workspace').disabled"); i++) await pause(60);
    assert.ok(await pad("return !el('#quick-shelf-workspace').disabled"));
    console.log('[VSCPost host] restricted scratchpad -> workspace shelf enabled on grant');
    await vscode.commands.executeCommand('workbench.action.previousEditor');
    for (let i=0; i<60; i++) {if (await run("return el('#trust').hidden && !el('#send').disabled && !el('#save-draft').disabled")) break; await pause(50);}
    assert.ok(await run("return el('#trust').hidden && !el('#send').disabled"));
    console.log('[VSCPost host] restricted workspace -> explicit trust -> existing request tab enabled');
  } finally {await browser.close();}
}
