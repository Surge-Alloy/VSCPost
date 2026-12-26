import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import {connect} from 'node:net';
import {join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {chromium} from 'playwright-core';
import * as vscode from 'vscode';
import {requestFrame} from './hoverHost';

const LOOPBACK = '127.0.0.2';

async function listen(server: http.Server | https.Server, host = LOOPBACK): Promise<number> {
  server.listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

/** Exercises the installed request path in a disposable desktop profile only. */
export async function verifyNetwork(port: string, fixtures: string): Promise<void> {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const session = await browser.newBrowserCDPSession();
  let hits = 0;
  let proxyHits = 0;
  let deny = false;
  const reply: http.RequestListener = (request, response) => {
    hits++;
    if (request.url === '/stall') return;
    if (request.url === '/partial') {response.writeHead(200); response.write('partial'); return;}
    if (request.url === '/close') {request.socket.destroy(); return;}
    if (request.url === '/text') {response.end('sample'); return;}
    response.sendDate = false;
    response.writeHead(502, {'Content-Length': '0', Connection: 'close'}).end();
  };
  const plain = http.createServer(reply);
  const key = await readFile(join(fixtures, 'loopback-key.pem'));
  const secure = https.createServer({key,
    cert: await readFile(join(fixtures, 'a2-cert.pem'))}, reply);
  let httpPort = 0;
  const proxy = http.createServer((request, response) => {
    if (request.method !== 'GET' || request.headers.host !== `${LOOPBACK}:${httpPort}` ||
        request.url !== `http://${LOOPBACK}:${httpPort}/`) {response.writeHead(403).end(); return;}
    proxyHits++;
    if (deny) {response.writeHead(502, {'Content-Length': '0'}).end(); return;}
    const forwarded = new http.ClientRequest({host: LOOPBACK, port: httpPort, agent: new http.Agent()}, result => {
      response.writeHead(result.statusCode ?? 500, result.headers);
      result.pipe(response);
    });
    forwarded.on('error', () => response.destroy());
    forwarded.end();
  });
  try {
    httpPort = await listen(plain);
    const httpsPort = await listen(secure);
    // Restrict tunnel forwarding to the in-process TLS listener.
    proxy.on('connect', (request, client, head) => {
      if (request.url !== `${LOOPBACK}:${httpsPort}`) {client.destroy(); return;}
      proxyHits++;
      if (deny) {client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); return;}
      const upstream = connect(httpsPort, LOOPBACK, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
      client.once('close', () => upstream.destroy());
    });
    const proxyPort = await listen(proxy, '127.0.0.1');
    const settings = vscode.workspace.getConfiguration('http');
    await settings.update('proxy', `http://127.0.0.1:${proxyPort}`, vscode.ConfigurationTarget.Global);
    await settings.update('proxySupport', 'override', vscode.ConfigurationTarget.Global);
    let frame: Awaited<ReturnType<typeof requestFrame>> | undefined;
    for (let i = 0; !frame && i < 30; i++) {
      try {frame = await requestFrame(session);} catch {await pause(150);}
    }
    assert.ok(frame);
    const run = frame;
    const plainUrl = `http://${LOOPBACK}:${httpPort}`;
    const secureUrl = `https://${LOOPBACK}:${httpsPort}`;
    const ids = new Set<string>();
    async function send(label: string, url: string, expectedProxy: number, expectedOrigin: number,
        expectedCode: string | null = '502'): Promise<void> {
      hits = proxyHits = 0;
      await run(`el('#url').value=${JSON.stringify(url)};el('#send').click()`);
      if (label === 'cancel') {
        for (let i = 0; !hits && i < 60; i++) await pause(25);
        assert.equal(hits, 1);
        await run("el('#send').click()");
      }
      for (let i = 0; i < 120; i++) {
        if (await run("return el('#send').textContent==='发送'")) break;
        await pause(50);
      }
      const code = await run("return el('#result').hidden ? null : el('#response-code').textContent.split(' ')[0]");
      console.log('A2 ' + JSON.stringify({label, proxy: proxyHits, origin: hits, code}));
      assert.equal(proxyHits, expectedProxy, label);
      assert.equal(hits, expectedOrigin, label);
      assert.equal(code, expectedCode, label);
      assert.ok(await run("return el('#send').textContent==='发送' && !el('#network-info').hidden"));
      const info = await run("return el('#network-info').textContent");
      assert.ok(typeof info === 'string' && info.includes(expectedProxy ? '跟随 VS Code' : '本机直连'));
      assert.match(info, /实际路径：未确认。请求 ID：[a-f0-9-]{36}$/);
      const id = info.slice(-36);
      assert.ok(!ids.has(id)); ids.add(id);
      if (code === '502') {
        assert.ok(await run("return el('#response-body').textContent.includes('空正文（0 B）') && el('#response-render').hidden && el('[data-res-tab=render]').hidden"));
        assert.ok(await run("return !!el('#response-meta').closest('[data-res-tab=details]') && el('#response-headers').textContent.toLowerCase().includes('content-length: 0')"));
        if (!expectedProxy) assert.equal(await run("return el('#response-meta').textContent"), '2');
      } else if (!code) {
        assert.ok(await run("return !el('#response-body').textContent && !el('#response-headers').textContent && !el('#response-meta').textContent"));
        assert.ok(await run(label === 'partial' ? "return el('#status').textContent.includes('已收到 HTTP 200')" :
          "return el('#status').textContent.includes('未收到最终 HTTP 响应')"));
      }
    }
    const prefs = vscode.workspace.getConfiguration('vscpost');
    const global = vscode.ConfigurationTarget.Global;
    await prefs.update('proxy.mode', 'inherit', global);
    await send('inherit-http', plainUrl, 1, 1);
    await send('inherit-https', secureUrl, 1, 1);
    deny = true;
    await send('proxy-502', plainUrl, 1, 0);
    await send('connect-502', secureUrl, 1, 0);
    await prefs.update('proxy.mode', undefined, global);
    assert.equal(vscode.workspace.getConfiguration('vscpost').get('proxy.mode'), 'direct');
    await send('direct-http', plainUrl, 0, 1);
    await send('direct-https', secureUrl, 0, 1);
    await prefs.update('previewBytes', 0, global);
    await send('disabled', `${plainUrl}/text`, 0, 1, '200');
    assert.equal(await run("return el('#response-body').textContent"), '响应预览已关闭。');
    await prefs.update('previewBytes', 2, global);
    await send('truncated', `${plainUrl}/text`, 0, 1, '200');
    assert.ok(await run("return el('#response-body').textContent==='sa' && el('#notice').textContent.includes('已截断')"));
    await send('closed', `${plainUrl}/close`, 0, 1, null);
    await send('cancel', `${plainUrl}/stall`, 0, 1, null);
    assert.ok(await run("return el('#status').textContent.includes('已取消')"));
    await prefs.update('timeoutMs', 500, global);
    await send('timeout', `${plainUrl}/stall`, 0, 1, null);
    assert.ok(await run("return el('#status').textContent.includes('超时')"));
    await send('partial', `${plainUrl}/partial`, 0, 1, null);
    await prefs.update('timeoutMs', undefined, global);
    secure.setSecureContext({key, cert: await readFile(join(fixtures, 'loopback-cert.pem'))});
    deny = false;
    await send('tls', secureUrl, 0, 0, null);
    assert.ok(await run("return el('#status').textContent.includes('TLS')"));
    await prefs.update('proxy.mode', 'inherit', global);
    await send('inherit-tls', secureUrl, 1, 0, null);
    assert.ok(await run("return el('#status').textContent.includes('TLS')"));
    assert.equal(ids.size, 14);
    console.log(`A2 ${ids.size} request results verified`);
  } finally {
    for (const server of [proxy, plain, secure]) {server.closeAllConnections(); server.close();}
    await browser.close();
  }
}
