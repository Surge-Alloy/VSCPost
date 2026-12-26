import assert from 'node:assert/strict';
import {setTimeout as pause} from 'node:timers/promises';
import {chromium, type CDPSession} from 'playwright-core';
import * as vscode from 'vscode';
import {requestFrame} from './hoverHost';

type Evaluate = Awaited<ReturnType<typeof requestFrame>>;

async function open(session: CDPSession): Promise<Evaluate> {
  await vscode.commands.executeCommand('vscpost.openScratchpad');
  for (let i = 0; i < 60; i++) {
    try {return await requestFrame(session, '#scratchpad #quick-save:not(:disabled)');} catch {await pause(100);}
  }
  throw new Error('Scratchpad view did not become ready');
}

async function until(run: Evaluate, condition: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    if (await run(`return ${condition}`)) return;
    await pause(100);
  }
  const state = await run("return {hidden:doc.hidden,rows:doc.querySelectorAll('article').length,session:el('#session-entries').innerText,workspaceEntries:el('#workspace-entries').innerText,workspaceLocked:el('#quick-shelf-workspace').disabled,editing:!!el('article.is-editing'),quickTitle:el('#quick-title').value,quickText:el('#quick-text').value,search:el('#pad-search').value,status:el('#status').textContent,statusClass:el('#status').className}");
  assert.fail(`Scratchpad condition not reached: ${condition} ${JSON.stringify(state)}`);
}

const SAMPLE = '0x48656c6c6f';
const MULTILINE_SAMPLE = 'line1\nline2\nline3\nline4\nline5';
const COPY_SAMPLE = ' \tfirst\nsecond  \n';

async function addNote(run: Evaluate): Promise<void> {
  await run(`el('#quick-title').value='note'; el('#quick-text').value='${SAMPLE}'; el('#quick-text').focus({preventScroll:true}); el('#quick-text').dispatchEvent(new doc.defaultView.Event('input',{bubbles:true}))`);
  await until(run, "!el('#decode-tip').hidden && el('#decode-tip pre').textContent==='Hello'");
  await run("el('#quick-text').dispatchEvent(new doc.defaultView.KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true,cancelable:true}))");
  await until(run, "el('#quick-text').value==='' && el('#quick-title').value==='' && el('#session-entries').querySelectorAll('article').length===1");
  assert.ok(await run(`return el('#session-entries textarea.card-body').value==='${SAMPLE}' && el('#session-entries textarea.card-body').rows===1 && el('#session-count').textContent==='1'`));
  await run("el('#filter-workspace').click()");
  assert.ok(await run("return el('#session-list').hidden && !el('#workspace-list').hidden"));
  await run("el('#filter-session').click()");
  assert.ok(await run("return !el('#session-list').hidden && el('#workspace-list').hidden && el('#session-entries textarea.card-body').value==='0x48656c6c6f'"));
  await run("el('#filter-all').click()");
  assert.ok(await run("return !el('#session-list').hidden && !el('#workspace-list').hidden"));
}

async function verifyMultiLineAndSearch(run: Evaluate): Promise<void> {
  await run(`el('#quick-title').value='multi'; el('#quick-text').value=${JSON.stringify(MULTILINE_SAMPLE)}; el('#quick-text').dispatchEvent(new doc.defaultView.Event('input',{bubbles:true})); el('#quick-save').click()`);
  await until(run, "el('#session-entries').querySelectorAll('article').length===2 && el('#quick-text').value===''");
  assert.ok(await run("const card=el('#session-entries article:first-child');const body=card.querySelector('textarea.card-body');const btn=card.querySelector('.expand-toggle');return body.rows===3 && !btn.hidden && btn.textContent==='展开'"));
  await run("el('#session-entries article:first-child .expand-toggle').click()");
  assert.ok(await run("const card=el('#session-entries article:first-child');const body=card.querySelector('textarea.card-body');const btn=card.querySelector('.expand-toggle');return body.rows===5 && btn.textContent==='收起' && btn.getAttribute('aria-expanded')==='true'"));
  await run("el('#session-entries article:first-child .expand-toggle').click()");
  assert.ok(await run("const card=el('#session-entries article:first-child');const body=card.querySelector('textarea.card-body');const btn=card.querySelector('.expand-toggle');return body.rows===3 && btn.textContent==='展开' && btn.getAttribute('aria-expanded')==='false'"));

  await run("el('#pad-search').value='line4'; el('#pad-search').dispatchEvent(new doc.defaultView.Event('input',{bubbles:true}))");
  assert.ok(await run("return el('#session-entries').querySelectorAll('article').length===1 && el('#search-empty').hidden"));
  await run("el('#pad-search').value='nonexistent-xyz'; el('#pad-search').dispatchEvent(new doc.defaultView.Event('input',{bubbles:true}))");
  assert.ok(await run("return doc.querySelectorAll('article').length===0 && !el('#search-empty').hidden"));
  await run("el('#pad-search').value=''; el('#pad-search').dispatchEvent(new doc.defaultView.Event('input',{bubbles:true}))");
  assert.ok(await run("return el('#session-entries').querySelectorAll('article').length===2 && el('#search-empty').hidden"));

  await run("const del=el('#session-entries article:first-child button[data-action=\"remove\"]'); del.click(); del.click()");
  await until(run, "el('#session-entries').querySelectorAll('article').length===1");
  console.log('[VSCPost host] scratchpad multi-line preview expand/collapse and instant search passed');
}

async function verifyCopy(run: Evaluate, shelf: 'session' | 'workspace'): Promise<void> {
  const section = `#${shelf}-entries`;
  await run(`el('${section} article button[data-action="edit"]').click()`);
  await until(run, `!!el('${section} article.is-editing .inline-editor')`);
  await run(`const field=el('${section} textarea.inline-text');field.value=${JSON.stringify(COPY_SAMPLE)};field.dispatchEvent(new doc.defaultView.Event('input',{bubbles:true}));field.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true,cancelable:true}))`);
  await until(run, `!el('${section} article.is-editing') && [...el('${section}').querySelectorAll('textarea.card-body')].some(field=>field.value===${JSON.stringify(COPY_SAMPLE)})`);
  await until(run, `el('#status').textContent==='已保存' && [...el('${section}').querySelectorAll('article .buttons button')].every(button=>!button.disabled)`);

  // First button on every card is the explicit Copy action.
  const firstBtnLabel = await run(`return el('${section} article .buttons button:first-child').textContent`);
  assert.equal(firstBtnLabel, '复制', 'explicit copy button must be the first card action');
  await run(`el('${section} article .buttons button:first-child').click()`);
  await until(run, `el('#status').textContent==='已复制原文' && el('${section} article button[data-action="copy"]').textContent==='✓ 已复制'`);
  const entryId = await run(`return [...el('${section}').querySelectorAll('textarea.card-body')].find(field=>field.value===${JSON.stringify(COPY_SAMPLE)})?.dataset.entryId`);
  const copiedByButton = await vscode.commands.executeCommand('vscpost.testClipboard.take');
  assert.deepEqual(copiedByButton, {
    writes: [COPY_SAMPLE], requests: [`${shelf}:${entryId}`],
    workspace: shelf === 'workspace' ? {shelf, entries: [{id: entryId, title: 'note', text: COPY_SAMPLE}]} : undefined,
  }, `explicit copy button copies exact untrimmed ${shelf} source once`);

  const dispatched = await run(`const field=[...el('${section}').querySelectorAll('textarea.card-body')].find(item=>item.value===${JSON.stringify(COPY_SAMPLE)});const event=new doc.defaultView.MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2});return !field.dispatchEvent(event)`);
  assert.equal(dispatched, true, 'the read-only entry handles its own context menu');
  await until(run, `el('#status').textContent==='已复制原文' && !el('${section} article button[data-action="copy"]').disabled`);
  const copied = await vscode.commands.executeCommand('vscpost.testClipboard.take');
  const copiedState = await run(`return [...el('${section}').querySelectorAll('textarea.card-body')].map(field=>({id:field.dataset.entryId,value:field.value}))`);
  assert.deepEqual(copied, {
    writes: [COPY_SAMPLE], requests: [`${shelf}:${entryId}`],
    workspace: shelf === 'workspace' ? {shelf, entries: [{id: entryId, title: 'note', text: COPY_SAMPLE}]} : undefined,
  }, `right-click copies the exact untrimmed ${shelf} source once (result=${JSON.stringify(copied)}, displayed=${JSON.stringify(copiedState)})`);

  const keyboardCopied = await run(`const field=[...el('${section}').querySelectorAll('textarea.card-body')].find(item=>item.value===${JSON.stringify(COPY_SAMPLE)});const event=new doc.defaultView.KeyboardEvent('keydown',{key:'F10',shiftKey:true,bubbles:true,cancelable:true});return !field.dispatchEvent(event)`);
  assert.equal(keyboardCopied, true, 'Shift+F10 provides a keyboard-accessible whole-entry copy action');
  await until(run, `el('#status').textContent==='已复制原文' && !el('${section} article button[data-action="copy"]').disabled`);
  assert.deepEqual(await vscode.commands.executeCommand('vscpost.testClipboard.take'), {
    writes: [COPY_SAMPLE], requests: [`${shelf}:${entryId}`],
    workspace: shelf === 'workspace' ? {shelf, entries: [{id: entryId, title: 'note', text: COPY_SAMPLE}]} : undefined,
  });

  await run(`el('${section} article button[data-action="edit"]').click()`);
  await until(run, `!!el('${section} article.is-editing .inline-editor')`);
  await run(`const field=el('${section} textarea.inline-text');field.value='${SAMPLE}';field.dispatchEvent(new doc.defaultView.Event('input',{bubbles:true}));el('${section} button.inline-save').click()`);
  await until(run, `!el('${section} article.is-editing') && [...el('${section}').querySelectorAll('textarea.card-body')].some(field=>field.value==='${SAMPLE}')`);
  console.log(`[VSCPost host] ${shelf} shelf copy button, right-click and Shift+F10 copy exact untrimmed entry`);
}

async function hover(run: Evaluate): Promise<void> {
  // Scrolling cancels an existing tooltip. Position the row before starting the dwell.
  await run("el('article textarea.card-body').scrollIntoView({block:'nearest'})");
  await pause(250);
  await run("el('article textarea.card-body').dispatchEvent(new doc.defaultView.PointerEvent('pointerenter'))");
  await until(run, "!el('#decode-tip').hidden && el('#decode-tip pre').textContent==='Hello'");
  assert.ok(await run(`return el('article textarea.card-body').value==='${SAMPLE}' && el('article textarea.card-body').readOnly`));

  // Open in-place inline editor and verify sensitive title exclusion + Escape cancellation.
  await run("el('article button[data-action=\"edit\"]').click()");
  await until(run, "!!el('article.is-editing .inline-editor')");
  await run("el('article.is-editing input.inline-title').value='token';const field=el('article.is-editing textarea.inline-text');field.focus({preventScroll:true});field.dispatchEvent(new doc.defaultView.Event('input',{bubbles:true}))");
  await pause(550);
  assert.ok(await run("return el('#decode-tip').hidden"));
  await run("el('article.is-editing input.inline-title').value='note';el('article.is-editing textarea.inline-text').dispatchEvent(new doc.defaultView.Event('input',{bubbles:true}))");
  await until(run, "!el('#decode-tip').hidden && el('#decode-tip pre').textContent==='Hello'");
  await run("el('article.is-editing textarea.inline-text').dispatchEvent(new doc.defaultView.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))");
  await until(run, "el('#decode-tip').hidden && !!el('article.is-editing')");
  await run("el('article.is-editing textarea.inline-text').dispatchEvent(new doc.defaultView.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))");
  await until(run, "!el('article.is-editing') && !!el('article textarea.card-body')");
}

/** Exercise a real Webview without overwriting the user's OS clipboard. */
export async function verifyScratchpad(port: string, phase: 'empty' | 'first' | 'reopen' | 'deleted'): Promise<void> {
  assert.ok((await vscode.commands.getCommands()).includes('vscpost.testClipboard.take'),
    'the clipboard test substitute is enabled in host tests');
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  try {
    const session = await browser.newBrowserCDPSession();
    let run = await open(session);
    assert.ok(await run("return !el('#session-entries article') && !el('#session-list').hidden && !el('#workspace-list').hidden && !!(el('#session-list').compareDocumentPosition(el('#workspace-list'))&4) && el('#filter-all').getAttribute('aria-selected')==='true'"));
    if (phase === 'deleted') {
      await until(run, "!el('#quick-shelf-workspace').disabled && el('#workspace-entries').querySelectorAll('article').length===0");
      return;
    }
    if (phase !== 'reopen') {
      await addNote(run);
      await verifyMultiLineAndSearch(run);
      await hover(run);
      await run("el('#scratchpad').style.width='196px'");
      assert.ok(await run("return el('#scratchpad').scrollWidth<=197 && !el('select')"));
      await vscode.commands.executeCommand('workbench.view.explorer');
      await pause(300);
      run = await open(session);
      await until(run, `el('article textarea.card-body')?.value==='${SAMPLE}'`);
    }
    if (phase === 'empty') {
      assert.ok(await run("return el('#quick-shelf-workspace').disabled && el('#workspace-lifetime').textContent.includes('打开工作区')"));
      await verifyCopy(run, 'session');
      await run("el('#clear').click();el('#clear').click()");
      await until(run, "!el('#session-entries article')");
      // Verify live sync when an external editor capture happens while Scratchpad is open.
      const liveDoc = await vscode.workspace.openTextDocument({language: 'plaintext', content: 'live-sync-snippet'});
      const liveEditor = await vscode.window.showTextDocument(liveDoc, vscode.ViewColumn.One);
      liveEditor.selection = new vscode.Selection(0, 0, 0, 'live-sync-snippet'.length);
      await vscode.commands.executeCommand('vscpost.captureTemporary');
      await until(run, "el('#session-entries textarea.card-body')?.value==='live-sync-snippet'");
      await run("el('#clear').click();el('#clear').click()");
      await until(run, "!el('#session-entries article')");
      console.log('[VSCPost host] empty-window scratchpad, H05 session, narrow layout, hide/reopen, live sync and clear passed');
      return;
    }
    if (phase === 'first') {
      await run("el('#session-entries article button[data-action=\"promote\"]').click()");
      await until(run, "el('#session-entries').querySelectorAll('article').length===0 && !el('#quick-shelf-workspace').disabled && !!el('#workspace-entries article')");
      await verifyCopy(run, 'workspace');
      await addNote(run);
    }
    await until(run, `el('#workspace-entries textarea.card-body')?.value==='${SAMPLE}'`);
    await hover(run);
    if (phase === 'reopen') {
      await run("const del=el('#workspace-entries article button[data-action=\"remove\"]');del.click();del.click()");
      await until(run, "!el('#workspace-entries article') && !el('#quick-shelf-workspace').disabled");
    }
    console.log(`[VSCPost host] scratchpad ${phase}, H05 workspace and sensitive label passed`);
  } finally {
    await browser.close();
  }
}
