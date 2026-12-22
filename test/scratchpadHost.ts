import assert from 'node:assert/strict';
import {setTimeout as pause} from 'node:timers/promises';
import {chromium, type CDPSession} from 'playwright-core';
import * as vscode from 'vscode';
import {requestFrame} from './hoverHost';

type Evaluate = Awaited<ReturnType<typeof requestFrame>>;

async function open(session: CDPSession): Promise<Evaluate> {
  await vscode.commands.executeCommand('vscpost.openScratchpad');
  for (let i = 0; i < 60; i++) {
    try {return await requestFrame(session, '#scratchpad #session-add:not(:disabled)');} catch {await pause(100);}
  }
  throw new Error('Scratchpad view did not become ready');
}

async function until(run: Evaluate, condition: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    if (await run(`return ${condition}`)) return;
    await pause(100);
  }
  const state = await run("return {hidden:doc.hidden,rows:doc.querySelectorAll('article').length,session:el('#session-entries').innerText,workspaceEntries:el('#workspace-entries').innerText,workspace:el('#workspace-add').disabled,editor:!el('#editor').hidden,title:el('#title').value,text:el('#text').value,valid:el('#editor').checkValidity(),status:el('#status').textContent,reason:el('#status').className}");
  assert.fail(`Scratchpad condition not reached: ${condition} ${JSON.stringify(state)}`);
}

const SAMPLE = '0x48656c6c6f';
async function addNote(run: Evaluate): Promise<void> {
  await run("el('#session-add').click()");
  await pause(250);
  await run(`el('#title').value='note'; el('#text').value='${SAMPLE}'; el('#text').dispatchEvent(new doc.defaultView.Event('input',{bubbles:true}))`);
  await until(run, "!el('#decode-tip').hidden && el('#decode-tip pre').textContent==='Hello'");
  await run("el('#save').click()");
  await until(run, "el('#editor').hidden && el('#session-entries').querySelectorAll('article').length===1");
  await run("el('#session-list').open=true;el('#fold-controls button').click()");
  assert.ok(await run("return !el('#session-list').open && !el('#workspace-list').open && el('#session-entries textarea').value==='0x48656c6c6f' && el('#session-count').textContent==='1'"));
  await run("el('#fold-controls button').click()");
  assert.ok(await run("return el('#session-list').open && el('#workspace-list').open && el('#session-entries textarea').value==='0x48656c6c6f'"));
}

const COPY_SAMPLE = ' \tfirst\nsecond  \n';

async function verifyRightClickCopy(run: Evaluate, shelf: 'session' | 'workspace'): Promise<void> {
  const section = `#${shelf}-entries`;
  await run(`const edit=[...el('${section}').querySelectorAll('article .buttons button')].find(b=>b.textContent==='编辑');edit.click()`);
  await until(run, "!el('#editor').hidden");
  await run(`el('#text').value=${JSON.stringify(COPY_SAMPLE)};el('#text').dispatchEvent(new doc.defaultView.Event('input',{bubbles:true}));el('#save').click()`);
  await until(run, `el('#editor').hidden && [...el('${section}').querySelectorAll('textarea')].some(field=>field.value===${JSON.stringify(COPY_SAMPLE)})`);
  await until(run, `el('#status').textContent==='已保存' && [...el('${section}').querySelectorAll('article .buttons button')].every(button=>!button.disabled)`);
  const dispatched = await run(`const field=[...el('${section}').querySelectorAll('textarea')].find(item=>item.value===${JSON.stringify(COPY_SAMPLE)});const event=new doc.defaultView.MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2});return !field.dispatchEvent(event)`);
  assert.equal(dispatched, true, 'the read-only entry handles its own context menu');
  await until(run, "el('#status').textContent==='已复制原文'");
  const copied = await vscode.commands.executeCommand('vscpost.testClipboard.take');
  const copiedState = await run(`return [...el('${section}').querySelectorAll('textarea')].map(field=>({id:field.dataset.entryId,value:field.value}))`);
  const entryId = await run(`return [...el('${section}').querySelectorAll('textarea')].find(field=>field.value===${JSON.stringify(COPY_SAMPLE)})?.dataset.entryId`);
  assert.deepEqual(copied, {
    writes:[COPY_SAMPLE], requests:[`${shelf}:${entryId}`],
    workspace: shelf === 'workspace' ? {shelf, entries:[{id:entryId, title:'note', text:COPY_SAMPLE}]} : undefined,
  },
    `right-click copies the exact untrimmed ${shelf} source once (result=${JSON.stringify(copied)}, displayed=${JSON.stringify(copiedState)})`);
  const keyboardCopied = await run(`const field=[...el('${section}').querySelectorAll('textarea')].find(item=>item.value===${JSON.stringify(COPY_SAMPLE)});const event=new doc.defaultView.KeyboardEvent('keydown',{key:'F10',shiftKey:true,bubbles:true,cancelable:true});return !field.dispatchEvent(event)`);
  assert.equal(keyboardCopied, true, 'Shift+F10 provides a keyboard-accessible whole-entry copy action');
  await until(run, "el('#status').textContent==='已复制原文'");
  assert.deepEqual(await vscode.commands.executeCommand('vscpost.testClipboard.take'), {
    writes:[COPY_SAMPLE], requests:[`${shelf}:${entryId}`],
    workspace: shelf === 'workspace' ? {shelf, entries:[{id:entryId, title:'note', text:COPY_SAMPLE}]} : undefined,
  });
  await run(`const edit=[...el('${section}').querySelectorAll('article .buttons button')].find(b=>b.textContent==='编辑');edit.click()`);
  await until(run, "!el('#editor').hidden");
  await run(`el('#text').value='${SAMPLE}';el('#text').dispatchEvent(new doc.defaultView.Event('input',{bubbles:true}));el('#save').click()`);
  await until(run, `el('#editor').hidden && [...el('${section}').querySelectorAll('textarea')].some(field=>field.value==='${SAMPLE}')`);
  console.log(`[VSCPost host] ${shelf} shelf right-click copies one exact untrimmed entry`);
}

async function hover(run: Evaluate): Promise<void> {
  // Scrolling cancels an existing tooltip. Position the row before starting the dwell.
  await run("el('article textarea').scrollIntoView({block:'nearest'})");
  await pause(250);
  await run("el('article textarea').dispatchEvent(new doc.defaultView.PointerEvent('pointerenter'))");
  await until(run, "!el('#decode-tip').hidden && el('#decode-tip pre').textContent==='Hello'");
  assert.ok(await run(`return el('article textarea').value==='${SAMPLE}' && el('article textarea').readOnly`));
  await run("el('article .buttons button').click();el('#title').value='token';el('#text').focus({preventScroll:true});el('#text').dispatchEvent(new doc.defaultView.Event('input',{bubbles:true}))");
  await pause(550); assert.ok(await run("return el('#decode-tip').hidden"));
  await run("el('#title').value='note';el('#text').dispatchEvent(new doc.defaultView.Event('input',{bubbles:true}))");
  await until(run, "!el('#decode-tip').hidden && el('#decode-tip pre').textContent==='Hello'");
  await run("el('#cancel').click()");
}

/** Exercise a real Webview without overwriting the user's OS clipboard. */
export async function verifyScratchpad(port: string, phase: 'empty' | 'first' | 'reopen' | 'deleted'): Promise<void> {
  assert.ok((await vscode.commands.getCommands()).includes('vscpost.testClipboard.take'),
    'the clipboard test substitute is enabled in host tests');
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  try {
    const session = await browser.newBrowserCDPSession();
    let run = await open(session);
    assert.ok(await run("return !el('#session-entries article') && el('#session-list').open && el('#workspace-list').open && !!(el('#session-list').compareDocumentPosition(el('#workspace-list'))&4)"));
    if (phase === 'deleted') {
      await until(run, "!el('#workspace-add').disabled && el('#workspace-entries').querySelectorAll('article').length===0");
      return;
    }
    if (phase !== 'reopen') {
      await addNote(run);
      await hover(run);
      await run("el('#scratchpad').style.width='196px'");
      assert.ok(await run("return el('#scratchpad').scrollWidth<=197 && !el('select')"));
      await vscode.commands.executeCommand('workbench.view.explorer');
      await pause(300);
      run = await open(session);
      await until(run, `el('article textarea')?.value==='${SAMPLE}'`);
    }
    if (phase === 'empty') {
      assert.ok(await run("return el('#workspace-add').disabled && el('#workspace-lifetime').textContent.includes('打开工作区')"));
      await verifyRightClickCopy(run, 'session');
      await run("el('#clear').click();el('#clear').click()");
      await until(run,"!el('#session-entries article')");
      console.log('[VSCPost host] empty-window scratchpad, H05 session, narrow layout, hide/reopen and clear passed');
      return;
    }
    if (phase === 'first') {
      await run("[...doc.querySelectorAll('article button')].find(b=>b.textContent==='转为长期').click()");
      await until(run,"el('#session-entries').querySelectorAll('article').length===0 && !el('#workspace-add').disabled && !!el('#workspace-entries article')");
      await verifyRightClickCopy(run, 'workspace');
      await addNote(run);
    }
    await until(run,`el('#workspace-entries textarea')?.value==='${SAMPLE}'`);
    await hover(run);
    if (phase === 'reopen') {
      await run("const del=el('#workspace-entries article .buttons button:last-child');del.click();del.click()");
      await until(run, "!el('#workspace-entries article') && !el('#workspace-add').disabled");
    }
    console.log(`[VSCPost host] scratchpad ${phase}, H05 workspace and sensitive label passed`);
  } finally {
    await browser.close();
  }
}
