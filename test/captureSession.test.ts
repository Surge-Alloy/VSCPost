import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import * as http from 'node:http';
import type {Duplex} from 'node:stream';
import {test} from 'node:test';
import {resolveLocalDebuggerUrl} from '../src/capture/browserLauncher';
import {CdpClient} from '../src/capture/cdpClient';
import {CaptureSession} from '../src/capture/captureSession';
import type {CaptureEntrySummary, InterceptedRequest} from '../src/capture/captureProtocol';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

interface RecordedCdpCommand {
  readonly id: number;
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly sessionId?: string;
}

function buildUnmaskedTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;
  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x81;
  let offset = 2;
  if (len < 126) {
    frame[1] = len;
  } else if (len <= 0xffff) {
    frame[1] = 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }
  payload.copy(frame, offset);
  return frame;
}

function createTextDecoder(onText: (text: string) => void): (chunk: Buffer) => void {
  let buf: Buffer = Buffer.alloc(0);
  return (chunk: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      const len7 = buf[1] & 0x7f;
      let offset = 2;
      let len = len7;
      if (len7 === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len7 === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskBytes = masked ? 4 : 0;
      if (buf.length < offset + maskBytes + len) return;
      const mask = masked ? buf.subarray(offset, offset + 4) : undefined;
      offset += maskBytes;
      const payload = Buffer.from(buf.subarray(offset, offset + len));
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      buf = buf.subarray(offset + len);
      if (opcode === 0x1) onText(payload.toString('utf8'));
    }
  };
}

interface MockCdpServer {
  readonly port: number;
  readonly wsUrl: string;
  readonly commands: RecordedCdpCommand[];
  emitEvent(method: string, params: Record<string, unknown>, sessionId?: string): void;
  setResponseBody(requestId: string, body: string, base64Encoded?: boolean): void;
  waitForCommand(predicate: (cmd: RecordedCdpCommand) => boolean): Promise<RecordedCdpCommand>;
  close(): Promise<void>;
}

async function startMockCdpServer(): Promise<MockCdpServer> {
  const commands: RecordedCdpCommand[] = [];
  const waiters: Array<{predicate: (cmd: RecordedCdpCommand) => boolean; resolve: (cmd: RecordedCdpCommand) => void}> = [];
  const bodies = new Map<string, {body: string; base64Encoded: boolean}>();
  const sockets = new Set<Duplex>();
  let activeSocket: Duplex | undefined;

  const sendJson = (obj: Record<string, unknown>) => {
    if (activeSocket && !activeSocket.destroyed) {
      activeSocket.write(buildUnmaskedTextFrame(JSON.stringify(obj)));
    }
  };

  let listenPort = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/json/version') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          Browser: 'MockChrome/1.0',
          webSocketDebuggerUrl: `ws://127.0.0.1:${listenPort}/devtools/browser/mock-1`,
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });

  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    activeSocket = socket;
    socket.on('close', () => {
      sockets.delete(socket);
      if (activeSocket === socket) activeSocket = undefined;
    });
    const key = String(req.headers['sec-websocket-key'] ?? '');
    const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'),
      'ascii',
    );

    socket.on(
      'data',
      createTextDecoder(text => {
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed !== 'object' || parsed === null) return;
        const id = 'id' in parsed && typeof parsed.id === 'number' ? parsed.id : 0;
        const method = 'method' in parsed && typeof parsed.method === 'string' ? parsed.method : '';
        const params =
          'params' in parsed && typeof parsed.params === 'object' && parsed.params !== null && !Array.isArray(parsed.params)
            ? (parsed.params as Record<string, unknown>)
            : {};
        const sessionId = 'sessionId' in parsed && typeof parsed.sessionId === 'string' ? parsed.sessionId : undefined;
        const cmd: RecordedCdpCommand = {id, method, params, sessionId};
        commands.push(cmd);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].predicate(cmd)) {
            const [hit] = waiters.splice(i, 1);
            hit.resolve(cmd);
          }
        }

        if (cmd.method === 'Target.getTargets') {
          sendJson({
            id: cmd.id,
            result: {
              targetInfos: [
                {targetId: 'page-1', type: 'page', title: 'App', url: 'https://app.test/', attached: false},
                {targetId: 'dt-1', type: 'page', title: 'DevTools', url: 'devtools://devtools/bundled/inspector.html', attached: false},
              ],
            },
          });
          return;
        }
        if (cmd.method === 'Target.attachToTarget') {
          const targetId = String(cmd.params.targetId ?? '');
          sendJson({id: cmd.id, result: {sessionId: `sess-${targetId}`}});
          return;
        }
        if (cmd.method === 'Network.getResponseBody') {
          const reqId = String(cmd.params.requestId ?? '');
          const found = bodies.get(reqId);
          if (found) {
            sendJson({id: cmd.id, result: found});
          } else {
            sendJson({id: cmd.id, error: {code: -32000, message: 'No resource with given identifier found'}});
          }
          return;
        }
        sendJson({id: cmd.id, result: {}});
      }),
    );
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  listenPort = addr.port;

  return {
    port: listenPort,
    wsUrl: `ws://127.0.0.1:${listenPort}/devtools/browser/mock-1`,
    commands,
    emitEvent(method, params, sessionId) {
      sendJson({method, params, ...(sessionId ? {sessionId} : {})});
    },
    setResponseBody(requestId, body, base64Encoded = false) {
      bodies.set(requestId, {body, base64Encoded});
    },
    waitForCommand(predicate) {
      const existing = commands.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise(resolve => waiters.push({predicate, resolve}));
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise<void>(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Condition timed out');
}

test('resolves local debugger URL, auto-attaches targets, records network + JS initiator stack, and fetches response body on demand', async () => {
  const mock = await startMockCdpServer();
  try {
    const resolved = await resolveLocalDebuggerUrl(mock.port);
    assert.equal(resolved, mock.wsUrl);

    const summaries: CaptureEntrySummary[] = [];
    const session = new CaptureSession({
      createClient: wsUrl => CdpClient.connect(wsUrl),
      maxResponseBodyBytes: 24,
    });
    session.subscribe({
      onEntryUpsert: entry => {
        const idx = summaries.findIndex(item => item.id === entry.id);
        if (idx >= 0) summaries[idx] = entry;
        else summaries.push(entry);
      },
    });

    await session.start(resolved, 'attached', `127.0.0.1:${mock.port}`);
    assert.equal(session.getStatus().state, 'running');
    assert.ok(mock.commands.some(c => c.method === 'Target.setDiscoverTargets'));
    assert.ok(mock.commands.some(c => c.method === 'Target.setAutoAttach'));
    assert.ok(mock.commands.some(c => c.method === 'Network.enable' && c.sessionId === 'sess-page-1'));
    // DevTools target must not be attached.
    assert.ok(!mock.commands.some(c => c.method === 'Target.attachToTarget' && c.params.targetId === 'dt-1'));

    // Dynamically attached target also gets Network.enable.
    mock.emitEvent('Target.attachedToTarget', {
      sessionId: 'sess-page-2',
      targetInfo: {targetId: 'page-2', type: 'page', url: 'https://app.test/tab2'},
      waitingForDebugger: true,
    });
    await mock.waitForCommand(c => c.method === 'Network.enable' && c.sessionId === 'sess-page-2');
    await mock.waitForCommand(c => c.method === 'Runtime.runIfWaitingForDebugger' && c.sessionId === 'sess-page-2');

    mock.setResponseBody('req-1', '{"greeting":"hello world from capture server"}', false);
    mock.emitEvent(
      'Network.requestWillBeSent',
      {
        requestId: 'req-1',
        timestamp: 100.0,
        wallTime: 1700000000,
        type: 'Fetch',
        request: {
          url: 'https://api.app.test/v1/login',
          method: 'POST',
          headers: {'Content-Type': 'application/json', 'X-App': 'demo'},
          postData: '{"user":"alice"}',
        },
        initiator: {
          type: 'script',
          stack: {
            callFrames: [
              {functionName: 'submitLogin', url: 'https://app.test/app.js', lineNumber: 41, columnNumber: 12},
            ],
            parent: {
              callFrames: [
                {functionName: 'onClick', url: 'https://app.test/ui.js', lineNumber: 9, columnNumber: 4},
              ],
            },
          },
        },
      },
      'sess-page-1',
    );
    mock.emitEvent(
      'Network.requestWillBeSentExtraInfo',
      {
        requestId: 'req-1',
        headers: {':method': 'POST', Cookie: 'sid=xyz123'},
      },
      'sess-page-1',
    );
    mock.emitEvent(
      'Network.responseReceived',
      {
        requestId: 'req-1',
        timestamp: 100.125,
        type: 'Fetch',
        response: {
          status: 200,
          statusText: 'OK',
          mimeType: 'application/json',
          headers: {'Content-Type': 'application/json', 'Set-Cookie': 'a=1\nb=2'},
        },
      },
      'sess-page-1',
    );
    mock.emitEvent(
      'Network.loadingFinished',
      {requestId: 'req-1', timestamp: 100.25, encodedDataLength: 128},
      'sess-page-1',
    );

    await waitFor(() => summaries.length === 1 && summaries[0].state === 'complete');
    assert.equal(summaries[0].status, 200);
    assert.equal(summaries[0].durationMs, 250);
    assert.equal(summaries[0].hasInitiatorStack, true);

    const detail = await session.getEntryDetail(summaries[0].id);
    assert.ok(detail);
    assert.equal(detail.requestBody, '{"user":"alice"}');
    assert.deepEqual(detail.requestHeaders, [
      ['Content-Type', 'application/json'],
      ['X-App', 'demo'],
      ['Cookie', 'sid=xyz123'],
    ]);
    assert.deepEqual(detail.responseHeaders, [
      ['Content-Type', 'application/json'],
      ['Set-Cookie', 'a=1'],
      ['Set-Cookie', 'b=2'],
    ]);
    assert.equal(detail.responseBodyLoaded, true);
    assert.equal(detail.responseBodyTruncated, true);
    assert.equal(Buffer.byteLength(detail.responseBody ?? '', 'utf8'), 24);
    assert.deepEqual(detail.initiator.stack, [
      {functionName: 'submitLogin', url: 'https://app.test/app.js', lineNumber: 41, columnNumber: 12},
      {functionName: 'onClick', url: 'https://app.test/ui.js', lineNumber: 9, columnNumber: 4},
    ]);

    await session.stop();
    assert.equal(session.getStatus().state, 'idle');
  } finally {
    await mock.close();
  }
});

test('enforces bounded ring buffer eviction by count and stored bytes', async () => {
  const mock = await startMockCdpServer();
  try {
    const evictedAll: string[] = [];
    const session = new CaptureSession({
      createClient: wsUrl => CdpClient.connect(wsUrl),
      maxEntries: 3,
      maxStoredBytes: 400,
    });
    session.subscribe({
      onEntryUpsert: (_entry, evictedIds) => {
        if (evictedIds) evictedAll.push(...evictedIds);
      },
    });
    await session.start(mock.wsUrl, 'attached');

    for (let i = 1; i <= 5; i++) {
      mock.emitEvent(
        'Network.requestWillBeSent',
        {
          requestId: `r-${i}`,
          timestamp: i,
          type: 'XHR',
          request: {
            url: `https://api.app.test/item/${i}`,
            method: 'POST',
            headers: {},
            postData: 'X'.repeat(120),
          },
        },
        'sess-page-1',
      );
    }

    await waitFor(() => evictedAll.length >= 2);
    const remaining = session.listSummaries();
    assert.ok(remaining.length <= 3);
    assert.ok(session.getStatus().storedBytes <= 400);
    assert.equal(remaining.at(-1)?.url, 'https://api.app.test/item/5');

    await session.stop();
  } finally {
    await mock.close();
  }
});

test('handles live Fetch.requestPaused intercept, edit with base64 postData, drop, and auto-release on toggle/stop', async () => {
  const mock = await startMockCdpServer();
  try {
    let latestQueue: InterceptedRequest[] = [];
    const session = new CaptureSession({createClient: wsUrl => CdpClient.connect(wsUrl)});
    session.subscribe({
      onInterceptQueue: queue => {
        latestQueue = [...queue];
      },
    });

    await session.start(mock.wsUrl, 'attached');
    session.setFilter({urlContains: '/api/', methods: [], hideStatic: true});
    await session.setInterceptEnabled(true);
    await mock.waitForCommand(c => c.method === 'Fetch.enable' && c.sessionId === 'sess-page-1');

    // Non-matching static asset -> auto-continued immediately without queuing.
    mock.emitEvent(
      'Fetch.requestPaused',
      {
        requestId: 'f-static',
        resourceType: 'Image',
        request: {url: 'https://app.test/api/logo.png', method: 'GET', headers: {}},
      },
      'sess-page-1',
    );
    await mock.waitForCommand(c => c.method === 'Fetch.continueRequest' && c.params.requestId === 'f-static');
    assert.equal(latestQueue.length, 0);

    // Two matching requests -> held in FIFO queue.
    mock.emitEvent(
      'Fetch.requestPaused',
      {
        requestId: 'f-edit',
        resourceType: 'Fetch',
        request: {
          url: 'https://app.test/api/update',
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          postData: '{"role":"user"}',
        },
      },
      'sess-page-1',
    );
    mock.emitEvent(
      'Fetch.requestPaused',
      {
        requestId: 'f-drop',
        resourceType: 'XHR',
        request: {url: 'https://app.test/api/delete', method: 'DELETE', headers: {}},
      },
      'sess-page-1',
    );

    await waitFor(() => latestQueue.length === 2);
    assert.equal(latestQueue[0].fetchRequestId, 'f-edit');
    assert.equal(latestQueue[1].fetchRequestId, 'f-drop');

    // Forward first request with edits -> verifies base64 postData and header array format.
    const editedBody = '{"role":"admin","note":"中文"}';
    await session.forwardIntercept(latestQueue[0].pauseId, {
      method: 'PUT',
      url: 'https://app.test/api/update?force=1',
      headers: [
        ['Content-Type', 'application/json'],
        ['X-Tampered', 'yes'],
      ],
      body: editedBody,
    });
    const continueCmd = await mock.waitForCommand(
      c => c.method === 'Fetch.continueRequest' && c.params.requestId === 'f-edit',
    );
    assert.equal(continueCmd.params.method, 'PUT');
    assert.equal(continueCmd.params.url, 'https://app.test/api/update?force=1');
    assert.deepEqual(continueCmd.params.headers, [
      {name: 'Content-Type', value: 'application/json'},
      {name: 'X-Tampered', value: 'yes'},
    ]);
    assert.equal(continueCmd.params.postData, Buffer.from(editedBody, 'utf8').toString('base64'));

    // Drop second request -> Fetch.failRequest with Aborted.
    await session.dropIntercept(latestQueue[0].pauseId);
    const failCmd = await mock.waitForCommand(
      c => c.method === 'Fetch.failRequest' && c.params.requestId === 'f-drop',
    );
    assert.equal(failCmd.params.errorReason, 'Aborted');
    assert.equal(latestQueue.length, 0);

    // Queue another paused request and verify disabling intercept releases it automatically.
    mock.emitEvent(
      'Fetch.requestPaused',
      {
        requestId: 'f-auto-off',
        resourceType: 'Fetch',
        request: {url: 'https://app.test/api/ping', method: 'GET', headers: {}},
      },
      'sess-page-1',
    );
    await waitFor(() => latestQueue.length === 1);
    await session.setInterceptEnabled(false);
    await mock.waitForCommand(c => c.method === 'Fetch.continueRequest' && c.params.requestId === 'f-auto-off');
    await mock.waitForCommand(c => c.method === 'Fetch.disable' && c.sessionId === 'sess-page-1');
    assert.equal(latestQueue.length, 0);

    // Re-enable, pause one request, and verify stop() releases it before closing CDP.
    await session.setInterceptEnabled(true);
    mock.emitEvent(
      'Fetch.requestPaused',
      {
        requestId: 'f-auto-stop',
        resourceType: 'Fetch',
        request: {url: 'https://app.test/api/final', method: 'GET', headers: {}},
      },
      'sess-page-1',
    );
    await waitFor(() => latestQueue.length === 1);
    await session.stop();
    await mock.waitForCommand(c => c.method === 'Fetch.continueRequest' && c.params.requestId === 'f-auto-stop');
    assert.equal(latestQueue.length, 0);
  } finally {
    await mock.close();
  }
});

test('records redirects as distinct hops, captures loadingFailed errors, handles base64 response bodies, and clears queue on target detach', async () => {
  const mock = await startMockCdpServer();
  try {
    let latestQueue: InterceptedRequest[] = [];
    const session = new CaptureSession({
      createClient: wsUrl => CdpClient.connect(wsUrl),
      maxResponseBodyBytes: 6,
    });
    session.subscribe({
      onInterceptQueue: queue => {
        latestQueue = [...queue];
      },
    });
    await session.start(mock.wsUrl, 'attached');

    // First hop -> redirect -> second hop reusing requestId 'redir-1'.
    mock.emitEvent(
      'Network.requestWillBeSent',
      {
        requestId: 'redir-1',
        timestamp: 10.0,
        type: 'Document',
        request: {url: 'https://app.test/old', method: 'GET', headers: {}},
      },
      'sess-page-1',
    );
    mock.emitEvent(
      'Network.requestWillBeSent',
      {
        requestId: 'redir-1',
        timestamp: 10.05,
        type: 'Document',
        request: {url: 'https://app.test/new', method: 'GET', headers: {}},
        redirectResponse: {status: 302, statusText: 'Found', headers: {Location: '/new'}},
      },
      'sess-page-1',
    );
    mock.setResponseBody('redir-1', Buffer.from('0123456789abcdef', 'utf8').toString('base64'), true);
    mock.emitEvent(
      'Network.responseReceived',
      {
        requestId: 'redir-1',
        timestamp: 10.1,
        type: 'Document',
        response: {status: 200, statusText: 'OK', mimeType: 'application/octet-stream', headers: {}},
      },
      'sess-page-1',
    );
    mock.emitEvent('Network.loadingFinished', {requestId: 'redir-1', timestamp: 10.15}, 'sess-page-1');

    // Failed request.
    mock.emitEvent(
      'Network.requestWillBeSent',
      {
        requestId: 'fail-1',
        timestamp: 20.0,
        type: 'XHR',
        request: {url: 'https://app.test/broken', method: 'GET', headers: {}},
      },
      'sess-page-1',
    );
    mock.emitEvent(
      'Network.loadingFailed',
      {requestId: 'fail-1', timestamp: 20.04, errorText: 'net::ERR_CONNECTION_REFUSED'},
      'sess-page-1',
    );

    await waitFor(() => {
      const items = session.listSummaries();
      return items.length === 3 && items[1].state === 'complete' && items[2].state === 'failed';
    });

    const summaries = session.listSummaries();
    assert.equal(summaries[0].status, 302);
    assert.equal(summaries[0].url, 'https://app.test/old');
    assert.equal(summaries[1].status, 200);
    assert.equal(summaries[1].url, 'https://app.test/new');
    assert.equal(summaries[2].errorText, 'net::ERR_CONNECTION_REFUSED');

    const binDetail = await session.getEntryDetail(summaries[1].id);
    assert.ok(binDetail);
    assert.equal(binDetail.responseBodyBase64, true);
    assert.equal(binDetail.responseBodyTruncated, true);
    assert.equal((binDetail.responseBody?.length ?? 0) % 4, 0);

    // Detaching a target clears any paused requests for that target.
    await session.setInterceptEnabled(true);
    mock.emitEvent(
      'Fetch.requestPaused',
      {
        requestId: 'f-detach',
        resourceType: 'XHR',
        request: {url: 'https://app.test/api/closing', method: 'GET', headers: {}},
      },
      'sess-page-1',
    );
    await waitFor(() => latestQueue.length === 1);
    mock.emitEvent('Target.detachedFromTarget', {sessionId: 'sess-page-1'});
    await waitFor(() => latestQueue.length === 0);

    await session.stop();
  } finally {
    await mock.close();
  }
});
