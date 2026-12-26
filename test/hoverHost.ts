import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {chromium, type CDPSession} from 'playwright-core';
import * as vscode from 'vscode';

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Reads only the test workspace's own request Webview inside its Electron renderer. */
export async function requestFrame(session: CDPSession, selector = '#request #query input'): Promise<((expression: string) => Promise<unknown>) & {heapUsed(): Promise<number>}> {
  const targets = (await session.send('Target.getTargets')).targetInfos;
  for (const target of targets.filter(item => item.type === 'iframe' && item.url.startsWith('vscode-webview://'))) {
    const {sessionId} = await session.send('Target.attachToTarget', {targetId: target.targetId});
    let nextId = 0;
    const send = async (expression?: string): Promise<unknown> => {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const cleanup = () => {clearTimeout(timer); session.off('Target.receivedMessageFromTarget', receive);};
        const timer = setTimeout(() => {cleanup(); reject(new Error('Webview evaluation timed out'));}, 3000);
        function receive(event: {sessionId: string; message: string}): void {
          if (event.sessionId !== sessionId) return;
          const raw: unknown = JSON.parse(event.message);
          if (!raw || typeof raw !== 'object' || !('id' in raw) || raw.id !== id) return;
          cleanup();
          if (!('result' in raw) || !raw.result || typeof raw.result !== 'object' || 'exceptionDetails' in raw.result) {reject(new Error('Webview assertion script failed')); return;}
          if (expression === undefined && 'usedSize' in raw.result) {resolve(raw.result.usedSize); return;}
          if (!('result' in raw.result)) {reject(new Error('Missing Webview result')); return;}
          const result = raw.result.result;
          resolve(result && typeof result === 'object' && 'value' in result ? result.value : undefined);
        }
        session.on('Target.receivedMessageFromTarget', receive);
        const script = `(() => {const doc=document.querySelector('#active-frame')?.contentDocument??document;const el=s=>doc.querySelector(s);${expression}})()`;
        void session.send('Target.sendMessageToTarget', {sessionId, message: JSON.stringify(expression === undefined ? {id, method: 'Runtime.getHeapUsage'} : {id, method:'Runtime.evaluate', params:{expression:script, returnByValue:true}})}).catch(error => {cleanup(); reject(error);});
      });
    };
    const evaluate = Object.assign((expression: string) => send(expression), {
      async heapUsed() {
        const value = await send();
        assert.ok(typeof value === 'number' && value > 0);
        return value;
      },
    });
    if (await evaluate(`return !!el(${JSON.stringify(selector)})`)) return evaluate;
    await session.send('Target.detachFromTarget', {sessionId});
  }
  throw new Error('No initialized request Webview');
}

/** Checks the real host with a loopback endpoint; repeated hover must not send extra requests. */
export async function verifyHover(port: string): Promise<void> {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const session = await browser.newBrowserCDPSession();
  const prefs = vscode.workspace.getConfiguration('vscpost.tools');
  const envPrefs = vscode.workspace.getConfiguration('vscpost');
  const editorPrefs = vscode.workspace.getConfiguration('vscpost.editor');
  const originalEnvironments = envPrefs.inspect<unknown>('environments')?.globalValue;
  const originalLineEndings = editorPrefs.inspect<boolean>('showLineEndings')?.globalValue;
  const originalPreviewBytes = envPrefs.inspect<number>('previewBytes')?.globalValue;
  const originalContestHighlights = envPrefs.inspect<boolean>('highlights.categories.contest')?.globalValue;
  const originalHighlightEnabled = envPrefs.inspect<boolean>('highlights.enabled')?.globalValue;
  let observedAuth: string | undefined;
  let receivedForm = '';
  let wireMethod = '';
  let wireHeaders: string[] = [];
  let wireBody = '';
  let wirePath = '';
  let closedInFlight = false;
  let sends = 0;
  const methods: Array<string | undefined> = [];
  const requestPaths: string[] = [];
  const server = createServer((_request, response) => {
    if (_request.url === '/wire-probe' || _request.url?.startsWith('/wire-probe?')) {
      wirePath = _request.url;
      wireMethod = _request.method ?? ''; wireHeaders = _request.rawHeaders;
      _request.setEncoding('utf8').on('data', (chunk: string) => {wireBody += chunk;});
      _request.on('end', () => response.writeHead(200, {'Content-Type': 'text/plain'}).end('wire-ok')); return;
    }
    if (_request.url === '/line-ending-probe') {
      response.writeHead(200, {'Content-Type': 'text/plain; charset=utf-8'}).end('first\r\nsecond\rthird\nslash\\n'); return;
    }
    if (_request.url === '/line-ending-truncated') {
      response.writeHead(200, {'Content-Type': 'text/plain; charset=utf-8'}).end('abc\r\nrest'); return;
    }
    if (_request.url?.startsWith('/dispose')) {
      response.writeHead(200, {'Content-Type': 'text/event-stream'}); response.write('data: close-test\n\n');
      response.once('close', () => {closedInFlight = true;}); return;
    }
    sends++; methods.push(_request.method); requestPaths.push(_request.url ?? '');
    if (_request.url?.startsWith('/render-probe')) {
      response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      response.end('<article><h2>渲染回归</h2><img src="/asset-probe"><form action="/asset-probe"><input></form><p style="color:red">正文</p></article>'); return;
    }
    if (_request.url === '/live') {
      response.writeHead(200, {'Content-Type': 'text/event-stream'});
      response.write('event: 更新\nid: 7\ndata: 第一行\ndata: 第二行\n\n');
      return;
    }
    if (_request.url?.startsWith('/form-probe')) {
      _request.setEncoding('utf8').on('data', (chunk: string) => {receivedForm += chunk;});
      _request.on('end', () => response.writeHead(200, {'Content-Type': 'text/plain'}).end('form-ok'));
      return;
    }
    if (_request.url?.startsWith('/auth-probe')) {
      observedAuth = _request.headers.authorization;
      response.writeHead(200, {'Content-Type': 'text/plain'}).end(observedAuth ?? 'no authorization');
      return;
    }
    response.writeHead(200, {'Content-Type':'application/json', 'X-Demo':'0x48656c6c6f'});
    response.end('{"note":"%E4%BD%A0%E5%A5%BD","token":{"inner":"SGVsbG8sIFZTQ1Bvc3Qh"},"flag":"NSSCTF{demo}"}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address(); assert.ok(address && typeof address === 'object');
    let evaluate: ((script: string) => Promise<unknown>) | undefined;
    for (let attempt = 0; attempt < 25 && !evaluate; attempt++) {
      try {evaluate = await requestFrame(session);} catch {await pause(200);}
    }
    assert.ok(evaluate, 'Expected an initialized request Webview');
    let run = evaluate;
    async function until(script: string): Promise<void> {
      for (let attempt = 0; attempt < 50; attempt++) {if (await run(script)) return; await pause(100);}
      assert.fail(`Webview condition not reached: ${script}`);
    }
    assert.ok(await run("return el('#draft-panel').hidden && el('#more-actions-menu').hidden && el('#draft-summary').textContent==='未保存' && el('#badge-query').hidden && el('#badge-headers').hidden && el('#badge-body').hidden && el('#badge-auth').hidden && el('[data-req-tab=query]').getAttribute('aria-selected')==='true' && !el('#req-pane-query').hidden && el('#req-pane-headers').hidden"));
    assert.equal(await run("el('#more-actions').click();const menuOpen=!el('#more-actions-menu').hidden && el('#save').getClientRects().length>0;el('#more-actions').click();const menuClosed=el('#more-actions-menu').hidden;el('#toggle-save').click();const saveOpen=!el('#draft-panel').hidden;el('#toggle-save').click();const saveClosed=el('#draft-panel').hidden;return menuOpen&&menuClosed&&saveOpen&&saveClosed"), true, 'Compact save and more-actions popovers toggle cleanly');
    assert.equal(await run("const qTab=el('[data-req-tab=query]');qTab.focus();qTab.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));const onHeaders=el('[data-req-tab=headers]').getAttribute('aria-selected')==='true' && !el('#req-pane-headers').hidden && el('#req-pane-query').hidden;el('[data-req-tab=headers]').dispatchEvent(new doc.defaultView.KeyboardEvent('keydown',{key:'End',bubbles:true}));const onExchange=el('[data-req-tab=exchange]').getAttribute('aria-selected')==='true' && !el('#exchange').hidden;el('[data-req-tab=exchange]').dispatchEvent(new doc.defaultView.KeyboardEvent('keydown',{key:'Home',bubbles:true}));const backQuery=el('[data-req-tab=query]').getAttribute('aria-selected')==='true' && !el('#req-pane-query').hidden;return onHeaders&&onExchange&&backQuery"), true, 'Request tablist supports keyboard navigation and hides inactive panels');
    const capturePage = browser.contexts().flatMap(context => context.pages()).find(page => page.url().includes('workbench'));
    const captureDir = process.env.VSCPOST_TEST_PROFILE;
    if (capturePage && captureDir) await capturePage.screenshot({path: join(captureDir, '..', 'acceptance-request.png')});
    const value = `el('#query input[aria-label="Query 值"]')`;
    const key = `el('#query input[aria-label="Query 名称"]')`;
    const tip = `el('#decode-tip')`;
    await run("el('[data-req-tab=query]').click()"); await pause(100);
    await run(`const field=el('#url');field.value='capture-this';field.focus();field.setSelectionRange(0,field.value.length);for(const key of ['k','g'])field.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown',{key,ctrlKey:true,bubbles:true,cancelable:true}))`);
    let captures: unknown[] = [];
    for (let attempt=0; attempt<30; attempt++) {
      captures = await vscode.commands.executeCommand('vscpost.testScratchpad.takeSession') ?? [];
      if (captures.length) break;
      await pause(80);
    }
    assert.deepEqual(captures.map(item => item && typeof item === 'object' && 'text' in item ? item.text : undefined), ['capture-this']);
    await run("el('#url').value='';el('#url').dispatchEvent(new doc.defaultView.Event('input',{bubbles:true}))");
    const enter = (field: string) => `${field}.dispatchEvent(new doc.defaultView.PointerEvent('pointerenter'))`;
    const visible = (preview: string) => `return !${tip}.hidden && ${tip}.textContent.includes('${preview}')`;
    const sample = 'SGVsbG8sIFZTQ1Bvc3Qh';
    const encoded = '%E4%BD%A0%E5%A5%BD';
    const poll = async (script: string, attempts = 30): Promise<boolean> => {
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (await run(script)) return true;
        await pause(100);
      }
      return false;
    };
    await run(`${key}.value='${sample}';${value}.value='';${enter(key)}`);
    const nameOnly = await poll(visible('Hello, VSCPost!'));
    await run(`${key}.value='';${value}.value='${encoded}';${value}.focus({preventScroll:true})`);
    const valueOnly = await poll(visible('你好'));
    assert.deepEqual({nameOnly, valueOnly}, {nameOnly:true, valueOnly:true}, 'H01/H02: independent Query controls');
    const input = (field: string) => `${field}.dispatchEvent(new doc.defaultView.Event('input',{bubbles:true}))`;
    await run(`${key}.value='Authorization';${input(key)}`);
    assert.equal(await run(`return ${tip}.hidden`), true);
    await run(`${enter(value)}`); await pause(550);
    assert.equal(await run(`return ${tip}.hidden`), true);
    const row = "el('#headers .pair:last-child')";
    const headerName = `${row}.querySelector('input')`;
    const headerValue = `${row}.querySelectorAll('input')[1]`;
    await run(`el('[data-req-tab=headers]').click();el('#headers > button').click();${headerName}.value='${sample}';${headerValue}.value='${encoded}';${input(headerValue)}`);
    await pause(150);
    assert.equal(await run("return !el('#badge-headers').hidden && el('#badge-headers').textContent==='1'"), true, 'Header tab shows live row count badge');
    await run(enter(headerName)); await until(visible('Hello, VSCPost!'));
    await run(enter(headerValue)); await until(visible('你好'));
    await run(`${row}.querySelector('button').click()`);
    assert.ok(await run(`return ${tip}.hidden && doc.querySelectorAll('#decode-tip').length===1 && el('#badge-headers').hidden`));
    const bodyBox = "el('#body')";
    await run("el('[data-req-tab=body]').click()"); await pause(100);
    await run(`${bodyBox}.focus({preventScroll:true});${bodyBox}.dispatchEvent(new doc.defaultView.CompositionEvent('compositionstart'));${bodyBox}.value='${sample}';${input(bodyBox)}`);
    await pause(550); assert.ok(await run(`return ${tip}.hidden`));
    await run(`${bodyBox}.dispatchEvent(new doc.defaultView.CompositionEvent('compositionend'))`);
    await until(visible('Hello, VSCPost!'));
    await run(`${bodyBox}.value='before 0x48656c6c6f after';${input(bodyBox)};${bodyBox}.setSelectionRange(7,19)`);
    await until(visible('Hello'));
    assert.equal(await run(`return ${bodyBox}.value.slice(${bodyBox}.selectionStart,${bodyBox}.selectionEnd)`), '0x48656c6c6f');
    await run(`const field=${bodyBox};field.value='Authorization: 0x48656c6c6f';field.setSelectionRange(15,27);${input(bodyBox)}`);
    await pause(550); assert.ok(await run(`return ${tip}.hidden`));
    await run(`${bodyBox}.value='';${input(bodyBox)};${bodyBox}.blur();const url=el('#url');url.value='https://example.org/?note=${encoded}';url.focus({preventScroll:true});url.setSelectionRange(26,url.value.length)`);
    await until(visible('你好'));
    await run(`el('#url').blur();el('[data-req-tab=query]').click();${key}.value='note';${value}.value='${sample}';${input(value)}`);
    assert.equal(await run("return !el('#badge-query').hidden && el('#badge-query').textContent==='1'"), true, 'Query tab shows live row count badge');
    await run(`${value}.dispatchEvent(new doc.defaultView.PointerEvent('pointerenter'))`);
    await until(visible('Hello, VSCPost!'));
    await run(`el('[data-req-tab=headers]').click()`); await pause(100);
    assert.ok(await run(`return ${tip}.hidden`), 'Switching tabs dismisses active hover preview');
    await run(`el('[data-req-tab=query]').click()`); await pause(100);
    console.log('[VSCPost host] H01/H02 independent fields, dynamic Header, sensitive rename, IME, body and URL selection passed');
    await run(`${value}.dispatchEvent(new doc.defaultView.PointerEvent('pointerenter'))`);
    await until(`return !${tip}.hidden && ${tip}.textContent.includes('Hello, VSCPost!')`);
    await run(`doc.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown',{key:'Escape'}))`);
    await until(`return ${tip}.hidden`);
    await run(`${key}.value='api_key';${value}.focus()`); await pause(550);
    assert.equal(await run(`return ${tip}.hidden`), true); assert.equal(sends, 0);
    assert.equal(await run("return el('#method').value"), 'GET');
    assert.equal(await run("return ['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS','TRACE','PROPFIND'].every(m=>[...el('#method').options].some(o=>o.value===m && !o.disabled))"), true);
    const sourceUrl = `http://127.0.0.1:${address.port}/items?a=1&a=2&empty=#local`;
    const expectedPath = '/items?a=1&a=2&empty=&b=3';
    assert.ok(await run(`return !el('#raw-request') && !el('#message-view') && !el('#parameters-view') && !el('#draft-problem')`));
    assert.ok(await run(`const prior=${key};prior.value='b';${value}.value='';el('#method').value='PATCH';
      const url=el('#url');url.focus();url.value=${JSON.stringify(sourceUrl)};url.setSelectionRange(4,7);${input('url')};
      return prior===${key} && prior.value==='b' && doc.activeElement===url && url.selectionStart===4 && url.selectionEnd===7`));
    assert.ok(await run(`const field=${value};field.focus();field.dispatchEvent(new doc.defaultView.CompositionEvent('compositionstart',{bubbles:true}));
      field.value='中文';${input('field')};const blocked=el('#send').disabled && el('#save-draft').disabled;
      field.dispatchEvent(new doc.defaultView.CompositionEvent('compositionend',{bubbles:true}));
      return blocked && !el('#send').disabled && field===doc.activeElement && field.selectionStart===2`));
    await run(`${value}.value='3';${input(value)};el('#query > button').click();el('#query .pair:last-child button').click()`);
    assert.equal(await run("return el('#url').value"), sourceUrl);
    await run(`el('#toggle-save').click();el('#request-name').value='请求复用';el('[data-req-tab=body]').click();el('#body').value='中文';${input(bodyBox)};el('#save-draft').click()`);
    await until("return el('#save-status').textContent.includes('已保存') && el('#draft-summary').textContent==='请求复用'");
    assert.equal(await run("return el('#url').value"), sourceUrl);
    await run("el('[data-req-tab=exchange]').click();el('#export-curl').click()");
    assert.ok(await run(`return el('#snippet-output').value.split('${expectedPath}').length===2 && !el('#snippet-output').value.includes('&b=3&b=3')`));
    await run("el('[data-req-tab=query]').click()");
    await run("el('#send').click()");
    await until("return !!el('#response-body .inspectable')");
    assert.equal(requestPaths[0], expectedPath);
    assert.equal(await run("return doc.querySelectorAll('#response-body .inspectable').length"), 2);
    assert.ok(await run("return [...doc.querySelectorAll('#response-body .vscpost-highlight-contest')].some(node=>node.textContent==='NSSCTF{demo}') && doc.querySelector('#response-body').textContent.includes('NSSCTF{demo}')"));
    await envPrefs.update('highlights.categories.contest', false, vscode.ConfigurationTarget.Global);
    await until("return !doc.querySelector('#response-body .vscpost-highlight-contest')");
    assert.ok(await run("return doc.querySelector('#response-body').textContent.includes('NSSCTF{demo}')"));
    await envPrefs.update('highlights.categories.contest', true, vscode.ConfigurationTarget.Global);
    await until("return !!doc.querySelector('#response-body .vscpost-highlight-contest')");
    await envPrefs.update('highlights.enabled', false, vscode.ConfigurationTarget.Global);
    await until("return !doc.querySelector('#response-body mark')");
    assert.ok(await run("return doc.querySelector('#response-body').textContent.includes('NSSCTF{demo}')"));
    await envPrefs.update('highlights.enabled', true, vscode.ConfigurationTarget.Global);
    await until("return !!doc.querySelector('#response-body .vscpost-highlight-contest')");
    await run("el('#response-body .inspectable').scrollIntoView()"); await pause(200);
    await run("el('#response-body .inspectable').dispatchEvent(new doc.defaultView.FocusEvent('focus'))"); await until(`return ${tip}.textContent.includes('你好')`);
    await prefs.update('hover.enabled', false, vscode.ConfigurationTarget.Global); await until(`return ${tip}.hidden`);
    await prefs.update('hover.enabled', true, vscode.ConfigurationTarget.Global);
    await run("el('[data-res-tab=details]').click()"); await pause(100);
    assert.ok(await run("return !el('#res-pane-details').hidden && el('#res-pane-body').hidden && el('#response-code').dataset.statusClass==='ok'"));
    await run("[...doc.querySelectorAll('#response-headers .inspectable')].find(node=>node.textContent==='0x48656c6c6f').dispatchEvent(new doc.defaultView.PointerEvent('pointerenter'))");
    await until(`return ${tip}.textContent.includes('Hello')`);
    await prefs.update('disabled', ['hex'], vscode.ConfigurationTarget.Global); await until(`return ${tip}.hidden`);
    assert.equal(sends, 1);
    await run("el('[data-req-tab=body]').click();el('#body').value='已修改';el('#body').dispatchEvent(new doc.defaultView.Event('input',{bubbles:true}));if(!el('#draft-panel').hidden)el('#toggle-save').click();el('[data-req-tab=query]').click()");
    assert.ok(await run("return el('#draft-summary').textContent.includes('有未保存修改') && el('#badge-body').textContent.includes('文本正文') && !el('#badge-body').hidden"));
    await run(`el('#url').value='http://127.0.0.1:${address.port}/dispose';el('#send').click()`);
    await until("return el('#event-list').textContent.includes('close-test') && el('[data-res-tab=stream]').getAttribute('aria-selected')==='true' && !el('#stream').hidden");
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    assert.ok(tab); assert.ok(await vscode.window.tabGroups.close(tab));
    await vscode.commands.executeCommand('vscpost.home.focus');
    async function findView(selector: string) {
      for (let i = 0; i < 40; i++) {
        try {return await requestFrame(session, selector);} catch {await pause(150);}
      }
      throw new Error(`Missing Webview control: ${selector}`);
    }
    for (let i = 0; i < 50 && !closedInFlight; i++) await pause(50);
    assert.ok(closedInFlight, 'Closing an active tab closes the response socket');
    run = await findView('#saved-requests button');
    assert.ok(await run("return el('#tool-editor').hidden && el('#tool-result').hidden"));
    const appearance = vscode.workspace.getConfiguration('workbench');
    const previousTheme = appearance.inspect<string>('colorTheme')?.globalValue;
    try {
      for (const [theme, kind] of [['Default Light Modern','vscode-light'], ['Default Dark Modern','vscode-dark'], ['Default High Contrast','vscode-high-contrast']]) {
        await appearance.update('colorTheme', theme, vscode.ConfigurationTarget.Global);
        await until(`return doc.body.classList.contains('${kind}')`);
      }
      const shell = browser.contexts().flatMap(context => context.pages()).find(item => item.url().includes('workbench')); assert.ok(shell);
      await run("el('main').style.width='196px'");
      assert.ok(await run("return el('[data-sidebar-tab=history]').getAttribute('aria-selected')==='true' && !el('#history-panel').hidden && el('#tools-panel').hidden && el('#file-tools').hidden && el('main').scrollWidth<=197"), 'Sidebar defaults to History tab and fits 196px');
      assert.ok(await run("el('#sidebar-settings-toggle').click();const opened=!el('#sidebar-settings-panel').hidden && !!el('#tool-settings') && !!el('#layout') && el('main').scrollWidth<=197;el('#sidebar-settings-panel').dispatchEvent(new doc.defaultView.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));return opened && el('#sidebar-settings-panel').hidden"), 'Settings drawer toggles cleanly via gear icon and Escape within 196px');
      await run("el('[data-sidebar-tab=history]').focus()");
      await shell.keyboard.press('ArrowRight');
      await until("return el('[data-sidebar-tab=tools]').getAttribute('aria-selected')==='true' && !el('#tools-panel').hidden");
      assert.ok(await run("return el('main').scrollWidth<=197"), 'Tools tab fits 196px');
      await shell.keyboard.press('ArrowRight');
      await until("return el('[data-sidebar-tab=files]').getAttribute('aria-selected')==='true' && !el('#file-tools').hidden");
      assert.ok(await run("return el('main').scrollWidth<=197"), 'Files tab fits 196px');
      await shell.keyboard.press('ArrowLeft');
      await until("return el('[data-sidebar-tab=tools]').getAttribute('aria-selected')==='true' && !el('#tools-panel').hidden");
      await run("el('[data-codec=md5]').focus()");
      await shell.keyboard.press('Enter');
      await until("return el('[data-codec=md5]').getAttribute('aria-pressed')==='true'");
      if (captureDir) await shell.screenshot({path: join(captureDir, '..', 'acceptance-sidebar.png')});
      await shell.keyboard.press('Tab');
      assert.ok(await run("return doc.activeElement!==el('[data-codec=md5]') && el('main').scrollWidth<=197"));
      console.log('[VSCPost host] in-flight close, three workbench themes and 196px 3-tab sidebar keyboard activation passed');
    } finally {await appearance.update('colorTheme', previousTheme, vscode.ConfigurationTarget.Global);}

    assert.equal(await run("return doc.querySelectorAll('select').length"), 0);
    await run("el('#tool-catalog summary').click()");
    assert.ok(await run("return el('#plugin-list').children.length===7 && el('#plugin-list').textContent.includes('radix（API v2）') && el('#plugin-list').textContent.includes('morse（API v2）') && el('#plugin-list').textContent.includes('RC4（不安全）') && el('#plugin-list').textContent.includes('rc4（API v2）') && el('#tool-catalog').textContent.includes('BUILTIN_CODECS') && !el('#tool-catalog').textContent.includes('JWT 示例') && el('main').scrollWidth<=197"));
    await run("el('#tool-catalog summary').click()");
    await run(`const field=el('#input');field.focus({preventScroll:true});field.value='0x48656c6c6f';${input("el('#input')")}`);
    await pause(550); assert.ok(await run(`return ${tip}.hidden`), 'disabled Hex is also blocked in the sidebar');
    await run(`const field=el('#input');field.focus({preventScroll:true});field.value='${sample}';${input("el('#input')")}`);
    await until(visible('Hello, VSCPost!'));
    await run(`el('#input').value='${encoded}';${input("el('#input')")}`);
    await until(visible('你好'));
    await run("el('#input').value='hello';el('#operation button').click()");
    assert.equal(await run("return el('#output').textContent"), '5d41402abc4b2a76b9719d911017c592');
    await run(`el('[data-codec=base64]').click();el('#input').value='Hello, VSCPost!';el('#operation button').click();el('#output').focus({preventScroll:true})`);
    await until(visible('Hello, VSCPost!'));
    assert.ok(await run(`return el('#output').textContent==='${sample}' && doc.defaultView.getComputedStyle(${tip}).position==='fixed'`));
    await run("el('#input').value='ZmxhZ3tkZW1vfSBjb25maWd1cmFibGUgbW9ua2V5';el('#input').dispatchEvent(new doc.defaultView.Event('input',{bubbles:true}));el('[data-operation=decode]').click()");
    assert.ok(await run("return el('#output').textContent==='flag{demo} configurable monkey' && el('#output .vscpost-highlight-contest')?.textContent==='flag{demo}' && el('#output mark').textContent==='flag{demo}'"));
    await run(`Object.defineProperty(doc.defaultView.navigator,'clipboard',{configurable:true,value:{writeText:async text=>{doc.body.dataset.copied=text;}}});el('#copy-preview').click()`);
    await until("return doc.body.dataset.copied==='flag{demo} configurable monkey'");
    await run(`doc.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown',{key:'Escape'}))`);
    await pause(550); assert.ok(await run(`return ${tip}.hidden`));
    console.log('[VSCPost host] sidebar input, in-place changes, read-only output and Escape passed');
    await prefs.update('disabled', [], vscode.ConfigurationTarget.Global);
    await until("return !!el('[data-codec=hex]')");
    await run("el('[data-codec=radix]').click();el('#input').value='16:0xFF';el('[data-operation=encode]').click()");
    assert.equal(await run("return el('#output').textContent"), '2: 0b11111111\n8: 0o377\n10: 255\n16: 0xff');
    await run("el('[data-codec=morse]').click();el('#input').value='SOS 2026';el('[data-operation=encode]').click()");
    assert.equal(await run("return el('#output').textContent"), '... --- ... / ..--- ----- ..--- -....');
    await run("el('[data-codec=rc4]').click();el('#input').value='0102030405:00000000000000000000000000000000';el('[data-operation=encode]').click();el('[data-mode=hex]').click()");
    assert.equal(await run("return el('#output').textContent"), 'b2396305f03dc027ccc3524a0a1118a8');
    const decode = (id: string, value: string) => `el('[data-codec=${id}]').click();el('#input').value=${JSON.stringify(value)};${input("el('#input')")};el('[data-operation=decode]').click()`;
    await run(decode('hex', '41 FF 00 42'));
    assert.equal(await run("return el('#output').textContent"), 'A\\xff\\x00B');
    assert.ok(await run("return el('#result-title').textContent.includes('4 B') && el('main').scrollWidth<=197"));
    await run("el('[data-mode=utf8]').click()");
    assert.ok(await run("return el('#status').textContent.includes('有损') && el('#output').textContent.includes('�')"));
    await run("el('#chain').click();el('[data-next=hex-encode]').click()");
    assert.equal(await run("return el('#output').textContent"), '41ff0042');
    await run(decode('base64', 'Z g='));
    assert.ok(await run("return el('#chain').hidden && el('#copy-hex').hidden && el('#status').textContent.includes('不完整')"));
    await run("el('#compatible').click();el('[data-operation=decode]').click()");
    assert.ok(await run("return el('#output').textContent==='f' && /空白.*填充/.test(el('#status').textContent)"));
    await run(decode('base64', 'SGV sbG8='));
    await pause(550);
    assert.ok(await run(`return ${tip}.hidden && el('#output').textContent==='Hello'`));
    await run(decode('url', 'A%Z1'));
    assert.ok(await run("return el('#output').textContent==='A' && el('#remainder').value==='%Z1' && el('#chain').hidden"));
    await run(decode('hex', '41'.repeat(4096) + 'ff'));
    assert.ok(await run("return el('#output').textContent.length===4096 && el('#status').textContent.includes('截断')"));
    // Stub writes even on the isolated desktop. The OS clipboard may be shared.
    await run(`Object.defineProperty(doc.defaultView.navigator,'clipboard',{configurable:true,value:{writeText:async text=>{doc.body.dataset.copied=text;}}});el('#copy-preview').click()`);
    await until("return doc.body.dataset.copied==='A'.repeat(4096) && el('#copy-note').textContent.includes('已复制')");
    await run("el('#copy-hex').click()");
    await until("return doc.body.dataset.copied==='41'.repeat(4096)+'ff'");
    await run("doc.defaultView.navigator.clipboard.writeText=async()=>{throw Error()};el('#copy-hex').click()");
    await until("return el('#copy-note').textContent.includes('复制失败')");
    await run("delete doc.defaultView.navigator.clipboard;delete doc.body.dataset.copied;el('#chain').click();el('[data-next=md5-digest]').click()");
    assert.equal(await run("return el('#output').textContent"), createHash('md5').update(Buffer.alloc(4096, 65)).update(Buffer.from([255])).digest('hex'));
    await run("el('[data-codec=base64]').click()");
    assert.ok(await run("return !el('#output').textContent && el('#tool-result').hidden && el('#input').value.length>0"), 'selecting a different tool clears the result and preserves input');
    await run("el('[data-codec=hex]').click()");
    await prefs.update('disabled', ['hex'], vscode.ConfigurationTarget.Global);
    await until("return !el('[data-codec=hex]') && el('#tool-editor').hidden");
    assert.equal(sends, 1);
    console.log('[VSCPost host] D1 radix, Morse and RC4 UI conversions; B3 byte views, strict hover, partial results, full chaining and clipboard stubs passed');
    await run("el('[data-sidebar-tab=history]').click()");
    await until("return !el('#history-panel').hidden && el('#history').textContent.includes('PATCH')");
    assert.ok(await run("return !el('#group-name') && !el('#create-group') && el('#history').children.length===2"));
    await run("el('#history li:last-child [data-reopen]').click()");
    run = await findView('#request #query input');
    await until("return el('#method').value==='PATCH' && el('#url').value.endsWith('/items?a=1&a=2&empty=&b=3')");
    assert.ok(await run("return !el('#request-name').value && el('#body').value==='中文'"));
    assert.equal(sends, 1);
    const recentTab = vscode.window.tabGroups.activeTabGroup.activeTab;
    assert.ok(recentTab); assert.equal(recentTab.label, 'VSCPost 请求 2');
    assert.ok(await vscode.window.tabGroups.close(recentTab));
    run = await findView('#history');
    await run("el('#history li:last-child [data-save]').click();el('.manage input').value='历史副本';el('.manage button').click()");
    await until("return el('#saved-requests').textContent.includes('历史副本')");
    await run("el('#saved-tab').click()");
    await run("el('#filter').value='missing';el('#filter').dispatchEvent(new doc.defaultView.Event('input'))");
    assert.equal(await run("return !!el('[data-open]')"), false);
    await run("el('#filter').value='请求复用';el('#filter').dispatchEvent(new doc.defaultView.Event('input'));el('[data-open]').click()");
    run = await findView('#request #query input');
    await until("return el('#request-name').value==='请求复用'");
    assert.equal(await run("return [el('#method').value,el('#body').value,[...doc.querySelectorAll('#query input[aria-label=\"Query 值\"]')].map(field=>field.value).join(',')].join('|')"), 'PATCH|中文|');
    assert.ok(await run(`return el('#url').value.endsWith('${expectedPath}#local') && !${key}.value`));
    await run("if(el('#draft-panel').hidden)el('#toggle-save').click();el('#save-draft').click()");
    await until("return el('#save-status').textContent.includes('已保存')");
    assert.equal(sends, 1);
    await run("el('#send').click()");
    await until("return !!el('#response-body .inspectable')");
    assert.ok(await run("return el('#response-code').textContent.startsWith('200') && el('#response-body-summary').textContent.includes('B') && !el('#response-body-summary').hidden"));
    assert.deepEqual(methods, ['PATCH', 'PATCH']); assert.equal(requestPaths[1], expectedPath);
    run = await findView('#history');
    await until("return el('#history').children.length===3");
    await run("el('#recent-tab').click();el('#record-history').click()");
    await until("return el('#record-history').textContent==='开启记录'");
    assert.ok(await run("return el('#history-summary').textContent.includes('已暂停')"));
    await run("el('#clear-history').click(); el('#clear-history').click()");
    await until("return el('#history').children.length===0");
    assert.ok(await run("return el('#saved-requests').textContent.includes('请求复用')"));
    console.log('[VSCPost host] B1 independent draft, save from recent, search, pause and clear passed');
    run = await findView('#request #query input');
    await run("el('[data-req-tab=body]').click()");
    await run(`el('#url').value='http://127.0.0.1:${address.port}/line-ending-probe';el('#url').dispatchEvent(new doc.defaultView.Event('input',{bubbles:true}));el('#send').click()`);
    await until("return el('#status').textContent==='已收到 HTTP 响应。'");
    assert.equal(await run("return el('#response-body').textContent"), 'first\r\nsecond\rthird\nslash\\n');
    assert.equal(await run("return doc.querySelectorAll('#response-body .line-ending-marker').length"), 3);
    assert.equal(await run("return [...doc.querySelectorAll('#response-body .line-ending-marker')].every(marker=>marker.getAttribute('aria-hidden')==='true' && getComputedStyle(marker).userSelect==='none' && getComputedStyle(marker,'::before').content!=='none')"), true);
    await editorPrefs.update('showLineEndings', false, vscode.ConfigurationTarget.Global);
    await until("return el('#response-body').textContent.includes('first\\r\\nsecond') && doc.querySelectorAll('#response-body .line-ending-marker').length===0");
    await editorPrefs.update('showLineEndings', true, vscode.ConfigurationTarget.Global);
    await until("return doc.querySelectorAll('#response-body .line-ending-marker').length===3");
    await envPrefs.update('previewBytes', 4, vscode.ConfigurationTarget.Global);
    await run(`el('#url').value='http://127.0.0.1:${address.port}/line-ending-truncated';el('#url').dispatchEvent(new doc.defaultView.Event('input',{bubbles:true}));el('#send').click()`);
    await until("return el('#status').textContent==='已收到 HTTP 响应。'");
    assert.equal(await run("return el('#response-body').textContent"), 'abc\r');
    assert.equal(await run("return doc.querySelectorAll('#response-body .line-ending-marker').length"), 0);
    assert.equal(await run("return !el('#line-ending-boundary').hidden"), true);
    await envPrefs.update('previewBytes', originalPreviewBytes, vscode.ConfigurationTarget.Global);
    for (const enabled of [false, true]) {
      await editorPrefs.update('showLineEndings', enabled, vscode.ConfigurationTarget.Global);
      await until(`return el('#request-body .line-ending-mirror').hidden===${!enabled}`);
      await run(`const body=el('#body');body.value='中文\\n正文';${input('body')};body.setSelectionRange(0,2)`);
      for (const mode of ['form', 'multipart', 'file']) {
        assert.deepEqual(await run(`el('#body-mode-${mode}').click();const field=el('#body');field.focus();
          return [field.parentElement.offsetHeight,field.offsetHeight,el('#request-body .line-ending-mirror').offsetHeight,field===doc.activeElement]`), [0,0,0,false]);
      }
      assert.ok(await run(`el('#body-mode-text').click();const body=el('#body');
        return body.parentElement.offsetHeight>0 && body.value==='中文\\n正文' && body.selectionStart===0 && body.selectionEnd===2`));
    }
    await run(`el('#body-mode-form').click();const fields=el('#request-body .pair').querySelectorAll('input');
      fields[0].value='www';fields[1].value='11%651';${input('fields[1]')};el('#request-body .form-preview').closest('details').open=true;
      el('#url').value='http://127.0.0.1:${address.port}/wire-probe';el('#method').value='POST'`);
    for (const expected of ['www=11%651','www=11%25651']) {
      wireBody = '';
      await run("el('#request-body input[type=checkbox]').click()");
      assert.equal(await run("return el('#request-body .form-preview').textContent"), expected);
      await run("el('#send').click()");
      await until("return el('#response-body').textContent==='wire-ok'");
      assert.equal(wireMethod, 'POST'); assert.equal(wireBody, expected);
    }
    wireBody = ''; wireMethod = '';
    await run(`el('[data-req-tab=headers]').click();el('#method').value='PUT';el('#headers > button').click();
      const fields=doc.querySelectorAll('#headers input');['X-Dupe','first','X-Dupe','second'].forEach((text,i)=>fields[i].value=text);
      el('[data-req-tab=body]').click();el('#body-mode-text').click();el('#body').value='中文\\n\\nlast';${input(bodyBox)};el('#send').click()`);
    await until("return el('#response-body').textContent==='wire-ok'");
    assert.equal(wireMethod, 'PUT');
    assert.equal(wireHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === 'x-dupe').length, 2);
    assert.equal(wireHeaders[wireHeaders.findIndex((value, index) => index % 2 === 0 && value.toLowerCase() === 'x-dupe') + 1], 'first');
    assert.equal(wireBody, '中文\n\nlast');
    console.log('[VSCPost host] E1 independent Query, two saves, two sends, zero hidden heights, encoded and literal form, repeated headers and multiline body passed');
    await envPrefs.update('environments', {schemaVersion: 1, profiles: {loopback: {root: `http://127.0.0.1:${address.port}`}}}, vscode.ConfigurationTarget.Global);
    await until("return [...el('#environment').options].some(option => option.value==='loopback')");
    await run("el('[data-req-tab=auth]').click();el('#environment').value='loopback';el('#environment').dispatchEvent(new doc.defaultView.Event('change',{bubbles:true}));el('#url').value='{{missing}}/auth-probe';el('#send').click()");
    await until("return el('#status').textContent.includes('URL 缺少环境变量 missing') && el('#send').textContent==='发送'");
    assert.equal(sends, 2);
    await run("el('#url').value='{{root}}/auth-probe';el('#auth-kind').value='bearer';el('#auth-kind').dispatchEvent(new doc.defaultView.Event('change',{bubbles:true}));el('#set-secret').click()");
    assert.equal(await run("return !el('#badge-auth').hidden && el('#badge-auth').textContent==='loopback · Bearer'"), true, 'Auth tab shows combined environment and auth badge');
    const page = browser.contexts().flatMap(context => context.pages()).find(item => item.url().includes('workbench'));
    assert.ok(page, 'Expected test workbench');
    const password = page.locator('.quick-input-widget input[type=password]');
    await password.fill('fixture-token-266', {timeout: 6000});
    await password.press('Enter');
    await until("return el('#credential-status').textContent.includes('已保存')");
    await run("el('#send').click()");
    await until("return el('#response-body').textContent==='•••'");
    assert.equal(observedAuth, 'Bearer fixture-token-266');
    assert.equal(sends, 3);
    await run("el('[data-req-tab=body]').click();el('#url').value='{{root}}/form-probe';el('#body-mode-form').click();el('[aria-label=\"表单 名称\"]').value='a';el('[aria-label=\"表单 值\"]').value='你好 +';el('#send').click()");
    await until("return el('#response-body').textContent==='form-ok'");
    assert.equal(receivedForm, 'a=%E4%BD%A0%E5%A5%BD+%2B');
    await run("el('#body-mode-file').click();el('#send').click()");
    await until("return el('#missing-fields').textContent.includes('重新选择文件')");
    assert.equal(sends, 4);
    const dialog = vscode.workspace.getConfiguration('files');
    const previous = dialog.inspect<boolean>('simpleDialog.enable')?.globalValue;
    try {
      const profile = process.env.VSCPOST_TEST_PROFILE; assert.ok(profile);
      const fixture = join(profile, 'picker-fixture.txt'); await writeFile(fixture, 'picked body');
      await dialog.update('simpleDialog.enable', true, vscode.ConfigurationTarget.Global);
      await run("[...doc.querySelectorAll('#request-body button')].find(b=>b.textContent==='选择文件…').click()");
      const picker = page.locator('.quick-input-widget:visible input:not([type=checkbox])').first();
      await picker.fill(fixture, {timeout: 6000}); await picker.press('Enter');
      await until("return el('#request-body').textContent.includes('更换文件：picker-fixture.txt')");
      receivedForm = ''; await run("el('#send').click()");
      await until("return el('#response-body').textContent==='form-ok'");
      assert.equal(receivedForm, 'picked body');
      console.log('[VSCPost host] VS Code file picker grants local file; raw upload verified on loopback');
    } finally {await dialog.update('simpleDialog.enable', previous, vscode.ConfigurationTarget.Global);}
    const beforeImport = sends;
    const command = `curl --url 'http://127.0.0.1:${address.port}/form-probe' --request PUT --data-raw '重复=1&重复=2'`;
    await run(`el('[data-req-tab=exchange]').click();el('#curl-input').value=${JSON.stringify(command)};el('#import-curl').click()`);
    await until("return el('#method').value==='PUT' && el('#body').value==='重复=1&重复=2' && el('#auth-kind').value===''");
    for (const client of ['curl', 'fetch', 'python']) {
      await run(`el('#export-${client}').click()`);
      await until("return el('#snippet-output').value.includes('重复=1&重复=2')");
    }
    await run("el('#curl-input').value='curl --config settings';el('#import-curl').click()");
    await until("return el('#exchange-status').textContent.includes('暂不支持') && el('#body').value==='重复=1&重复=2'");
    assert.equal(sends, beforeImport);
    receivedForm = ''; await run("el('#send').click()");
    await until("return el('#response-body').textContent==='form-ok'");
    assert.equal(sends, beforeImport + 1); assert.equal(receivedForm, '重复=1&重复=2'); assert.equal(methods.at(-1), 'PUT');
    await run("el('[data-res-tab=details]').click()");
    await until("return !el('#res-pane-details').hidden && el('#phases').textContent.includes('首字节')");
    await run(`el('#url').value='http://127.0.0.1:${address.port}/live';el('#send').click()`);
    await until("return !el('#stream').hidden && el('[data-res-tab=stream]').getAttribute('aria-selected')==='true' && el('#event-list').textContent.includes('第一行\\n第二行') && el('#send').textContent==='取消'");
    await run("el('#send').click()");
    await until("return el('#status').textContent.includes('已取消') && el('#event-list').textContent.includes('更新') && el('#event-list').textContent.includes('事件 ID：7')");
    const beforePreview = sends;
    await run(`el('#url').value='http://127.0.0.1:${address.port}/render-probe';el('#send').click()`);
    await until("return !el('[data-res-tab=render]').hidden && el('#badge-render').textContent==='HTML' && !el('#try-render').disabled && el('#render-status').textContent.includes('图片 1')");
    await run("el('[data-res-tab=render]').click()");
    assert.ok(await run("return !el('#response-render').hidden && !el('#response-render-frame')"));
    await run("el('#try-render').click()");
    // Inspect the actual nested document via the test browser, not the parent's srcdoc string.
    const candidates = page.frames().filter(item => item.parentFrame() !== null);
    const readers = await Promise.all(candidates.map(async item =>
      await item.locator('#response-render-frame').count() === 1 ? item.frameLocator('#response-render-frame') : undefined));
    const rendered = readers.find(reader => reader !== undefined); assert.ok(rendered, 'Missing request page');
    await rendered.getByRole('heading', {name: '渲染回归'}).waitFor({timeout: 5000});
    assert.equal(await rendered.locator('img,form,input,[style]').count(), 0);
    assert.equal(await rendered.locator('body').evaluate(body => getComputedStyle(body).color), await run("return doc.defaultView.getComputedStyle(doc.body).color"));
    assert.ok(await run("return el('#response-render-frame').getAttribute('sandbox')===''") );
    await run("el('#close-render').click()");
    assert.ok(await run("return !el('#response-render-frame') && !el('#try-render').hidden"));
    assert.equal(sends, beforePreview + 1);
    console.log('[VSCPost host] static HTML preview visible on click, zero asset requests, teardown and registry catalog passed');
    // Exercise the old host-to-Webview contract without changing the persistent fixtures.
    const legacyUrl = `http://127.0.0.1:${address.port}/wire-probe?bare&x=%2f#local`;
    const mixed = '中文\r\nsecond\rthird\n';
    const literal = 'q=a+b&line=first\r\nsecond\rthird\n';
    for (const text of [mixed, literal]) {
      const draft = {url: legacyUrl, method: 'POST', query: [['x', '/'], ['empty', '']], headers: [],
        ...(text === mixed ? {body: text} : {payload: {kind: 'form', fields: [], rawBody: text}})};
      const restore = JSON.stringify({type: 'restoreDraft', draft});
      await run(`doc.defaultView.dispatchEvent(new doc.defaultView.MessageEvent('message',{data:${restore}}));el('[data-req-tab=body]').click()`);
      assert.equal(await run("return el('#url').value"), legacyUrl);
      assert.deepEqual(await run("return [...doc.querySelectorAll('#query input')].map(field=>field.value)"), ['x','/','empty','']);
      if (text === mixed) {
        await run(`const field=${bodyBox};field.focus();field.setSelectionRange(0,0)`);
        await page.keyboard.insertText('X');
        await until(`return ${bodyBox}.value.startsWith('X中文')`);
        await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
        await until(`return ${bodyBox}.value===${JSON.stringify(mixed.replace(/\r\n?/g, '\n'))}`);
        assert.deepEqual(await run("return [...doc.querySelectorAll('#request-body .line-ending-marker')].map(node=>node.dataset.label)"), ['\\r\\n','\\r','\\n']);
      } else {
        assert.equal(await run("return el('#request-body .form-preview').textContent"), text);
        assert.ok(await run("return el('#request-body input[type=checkbox]').disabled"));
      }
      wirePath = ''; wireBody = '';
      await run("el('#send').click()");
      await until("return el('#response-body').textContent==='wire-ok' && el('#send').textContent==='发送'");
      assert.equal(wirePath, '/wire-probe?bare&x=%2f&x=%2F&empty=');
      assert.equal(wireBody, text);
    }
    // Reopen a saved request while a separate unsaved tab still has edits.
    await run("el('#request').dataset.original='true'");
    const originalTab = run;
    const sidebar = await findView('#saved-requests [data-open]');
    await sidebar("el('#saved-tab').click();el('[data-open]').click()");
    run = await findView('#request:not([data-original]) #query input');
    await until("return el('#request-name').value==='请求复用'");
    assert.equal(await run("return el('#body').value"), '中文');
    await run(`${key}.value='other';${input(key)};el('#url').value='https://example.test/other';${input("el('#url')")}`);
    const duplicate = vscode.window.tabGroups.activeTabGroup.activeTab;
    assert.ok(duplicate && duplicate.label === 'VSCPost 请求复用');
    assert.ok(await vscode.window.tabGroups.close(duplicate));
    run = originalTab;
    await until("return !!el('#request[data-original]') && !doc.hidden");
    assert.equal(await run("return el('#url').value"), legacyUrl);
    assert.equal(await run(`return ${key}.value`), 'x');
    assert.equal(await run("return el('#request-body .form-preview').textContent"), literal);
    assert.equal(sends, beforePreview + 1);
    console.log('[VSCPost host] E1 legacy restore message, duplicate Query, mixed endings after undo, literal raw form and independent request tabs passed');
    console.log('[VSCPost host] response timings, live multiline SSE before EOF and retained event after cancel passed');
    console.log('[VSCPost host] import, three previews and failed import: zero requests; manual send: one verified PUT');
    console.log('[VSCPost host] form mode sends exact encoded bytes; unselected file blocked before dispatch');
    console.log('[VSCPost host] environment reload, missing variable before dispatch, native credential prompt, Bearer send and masked preview passed');
  } finally {
    await envPrefs.update('environments', originalEnvironments, vscode.ConfigurationTarget.Global);
    await editorPrefs.update('showLineEndings', originalLineEndings, vscode.ConfigurationTarget.Global);
    await envPrefs.update('previewBytes', originalPreviewBytes, vscode.ConfigurationTarget.Global);
    await prefs.update('disabled', undefined, vscode.ConfigurationTarget.Global);
    await prefs.update('hover.enabled', undefined, vscode.ConfigurationTarget.Global);
    await envPrefs.update('highlights.categories.contest', originalContestHighlights, vscode.ConfigurationTarget.Global);
    await envPrefs.update('highlights.enabled', originalHighlightEnabled, vscode.ConfigurationTarget.Global);
    server.closeAllConnections(); server.close(); await browser.close();
  }
}

