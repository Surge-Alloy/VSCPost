import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {setTimeout as pause} from 'node:timers/promises';
import {chromium, type CDPSession} from 'playwright-core';
import * as vscode from 'vscode';
import {requestFrame} from './hoverHost';

type Evaluate = Awaited<ReturnType<typeof requestFrame>>;
async function find(session: CDPSession, selector: string): Promise<Evaluate> {
  for (let i = 0; i < 80; i++) {
    try {return await requestFrame(session, selector);} catch {await pause(100);}
  }
  throw new Error(`Missing ${selector}`);
}
async function until(run: Evaluate, condition: string): Promise<void> {
  for (let i = 0; i < 80; i++) {
    if (await run(`return ${condition}`)) return;
    await pause(100);
  }
  throw new Error(`History assertion: ${condition}`);
}

/** Check the same disposable workspace across three independent desktop processes. */
export async function verifyHistory(port: string, phase: 'first' | 'reopen' | 'deleted'): Promise<void> {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  let hits = 0;
  const server = createServer((request, response) => {hits++; request.resume(); response.end('ok');});
  try {
    const session = await browser.newBrowserCDPSession();
    await vscode.commands.executeCommand('vscpost.home.focus');
    const sidebar = await find(session, '#record-history:not([hidden])');
    if (phase === 'first') {
      server.listen(0, '127.0.0.1'); await once(server, 'listening');
      const address = server.address(); assert.ok(address && typeof address === 'object');
      await vscode.commands.executeCommand('vscpost.newRequest');
      const editor = await find(session, '#request #send:not(:disabled)');
      await editor(`el('#url').value='http://127.0.0.1:${address.port}/b1-private-path?api_key=b1-private-query';
        el('#method').value='POST'; el('#body').value='b1-session-only'; el('#send').click()`);
      await until(sidebar, "el('#history').textContent.includes('本次会话')");
      await sidebar("el('#preferences').click();el('#retain').click();el('#retain').click()");
      await until(sidebar, "el('#preferences').textContent==='跨会话保留中'");
      await editor("el('#body').value='b1-second-body';el('#send').click();el('#body').value='b1-edited-after-send'");
      await until(sidebar, "el('#history').children.length===2 && el('#history li').textContent.includes('跨会话')");
      assert.equal(hits, 2);
      assert.ok(await sidebar("return !el('#history').textContent.includes('b1-')"));
      return;
    }
    if (phase === 'deleted') {
      await until(sidebar, "el('#history').textContent.includes('暂无历史') && !el('[data-reopen]')");
      assert.ok(await sidebar("return el('#preferences').textContent==='保留设置'"));
      return;
    }
    await until(sidebar, "el('#history').children.length===2 && el('#history li:last-child').textContent.includes('仅摘要')");
    assert.equal(await sidebar("return doc.querySelectorAll('[data-reopen]').length"), 1);
    await sidebar("el('[data-reopen]').click()");
    const editor = await find(session, '#request #send:not(:disabled)');
    await until(editor, "el('#body').value==='b1-second-body' && el('#url').value.endsWith('api_key={{!required}}')");
    await editor("el('#send').click()");
    assert.ok(await editor("return el('#status').textContent.includes('尚未发送') && el('#missing-fields').textContent.includes('URL')"));
    await sidebar("el('#preferences').click();el('#retain').click()");
    await until(sidebar, "!el('#purge').hidden");
    await sidebar("el('#purge').click();el('#purge').click()");
    await until(sidebar, "!el('[data-reopen]') && el('#history').children.length===2");
    await sidebar("el('#clear-history').click();el('#clear-history').click()");
    await until(sidebar, "!el('#history').children.length");
  } finally {server.close(); await browser.close();}
}
