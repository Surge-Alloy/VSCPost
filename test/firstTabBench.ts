import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {setTimeout as pause} from 'node:timers/promises';
import {chromium} from 'playwright-core';
import * as vscode from 'vscode';
import {requestFrame} from './hoverHost';

/** Samples the first tab of a fresh profile using the isolated renderer and a 64 KiB JSON response. */
export async function sampleFirstTab(port: string): Promise<void> {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const session = await browser.newBrowserCDPSession();
  const body = JSON.stringify({data: 'x'.repeat(65525)});
  assert.equal(Buffer.byteLength(body), 65536);
  let sent = 0;
  const server = createServer((_req, res) => {
    sent = performance.now();
    res.writeHead(200, {'Content-Type': 'application/json'}).end(body);
  });
  try {
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const address = server.address(); assert.ok(address && typeof address === 'object');
    const cold = !vscode.extensions.getExtension('vscpost.vscpost')?.isActive;
    const start = performance.now();
    await vscode.commands.executeCommand('vscpost.newRequest');
    let run: Awaited<ReturnType<typeof requestFrame>> | undefined;
    while (!run && performance.now() - start < 10000) {
      try {run = await requestFrame(session, '#url');} catch {await pause(10);}
    }
    assert.ok(run);
    while (!(await run("return !el('#send').disabled && !!el('#url').getClientRects().length"))) {
      assert.ok(performance.now() - start < 10000); await pause(5);
    }
    const firstTabMs = Math.round(performance.now() - start);
    await run(`el('#url').value='http://127.0.0.1:${address.port}';el('#send').click()`);
    while (!(await run("return el('#response-body').textContent.length===65536 && el('#response-body').getClientRects().length>0"))) {
      assert.ok(performance.now() - start < 15000); await pause(5);
    }
    const observed = performance.now();
    const mark = performance.getEntriesByName('vscpost:response-read').at(-1); assert.ok(mark && mark.startTime >= sent);
    console.log('VSCPOST_SAMPLE ' + JSON.stringify({cold, firstTabMs, responseMs: Math.round(observed - mark.startTime), loopbackMs: Math.round(observed - sent)}));
  } finally {server.closeAllConnections(); server.close(); await browser.close();}
}
