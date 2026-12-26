import {randomBytes} from 'node:crypto';
import * as vscode from 'vscode';
import {parseDraft, type Pair} from '../protocol';
import type {TabSeed} from '../requestTabs';
import type {Shelf} from '../scratchpadProtocol';
import {launchCaptureBrowser, resolveLocalDebuggerUrl, type LaunchedBrowser} from './browserLauncher';
import {
  capturedToDraft,
  formatCapturedCurl,
  parseCaptureClientMessage,
  type CaptureHostMessage,
  type InterceptEdit,
} from './captureProtocol';
import {CaptureSession} from './captureSession';

const PANEL_VIEW_TYPE = 'vscpost.capture';
const PANEL_TITLE = 'VSCPost 流量捕获';

/** Host collaborators injected into the Traffic Capture panel controller. */
export interface CaptureViewDependencies {
  readonly assets: vscode.Uri;
  readonly openInRequestTab: (seed: TabSeed) => void;
  readonly writeClipboard: (text: string) => Promise<void>;
  readonly captureSelection: (shelf: Shelf, text: string) => Promise<void>;
  readonly log: vscode.LogOutputChannel;
}

/** Registered Traffic Capture controller exposed to extension activation and sidebar. */
export interface CaptureRegistration extends vscode.Disposable {
  /** Opens or focuses the Traffic Capture Webview panel. */
  open(): void;
}

function captureHtml(webview: vscode.Webview, assets: vscode.Uri): string {
  const nonce = randomBytes(24).toString('base64');
  const asset = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(assets, name));
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
<link rel="stylesheet" href="${asset('capture.css')}">
<title>${PANEL_TITLE}</title>
</head>
<body>
<div class="capture-shell">
  <p id="capture-trust" class="trust-banner" hidden>此工作区未受信任。为防止未授权操作，已禁用启动或附加抓包浏览器。</p>

  <header class="toolbar" aria-label="抓包控制栏">
    <div class="toolbar-row">
      <button id="btn-launch" class="primary" type="button">启动抓包浏览器</button>
      <div class="attach-group">
        <input id="attach-port" type="text" inputmode="numeric" placeholder="9222" aria-label="本机调试端口" maxlength="5" spellcheck="false">
        <button id="btn-attach" type="button">附加端口</button>
      </div>
      <button id="btn-stop" type="button" disabled>停止</button>
      <button id="btn-intercept" type="button" aria-pressed="false">拦截: 关</button>
      <button id="btn-clear" type="button">清空</button>
      <span id="capture-status" class="status-pill" role="status">空闲</span>
    </div>
    <div class="toolbar-row filter-row">
      <label class="checkbox-label"><input id="chk-hide-static" type="checkbox" checked>忽略静态资源</label>
      <input id="filter-url" type="search" placeholder="过滤 URL 关键字（同步作用于拦截与列表）" aria-label="URL 过滤" maxlength="512" spellcheck="false">
      <select id="filter-method" aria-label="方法过滤">
        <option value="">全部方法</option>
        <option value="GET">GET</option>
        <option value="POST">POST</option>
        <option value="PUT">PUT</option>
        <option value="PATCH">PATCH</option>
        <option value="DELETE">DELETE</option>
        <option value="OPTIONS">OPTIONS</option>
      </select>
    </div>
    <p id="capture-notice" class="notice-bar" role="status" hidden></p>
  </header>

  <section id="intercept-panel" class="intercept-panel" aria-label="实时请求拦截" hidden>
    <div class="intercept-header">
      <strong id="intercept-title">实时拦截 — 待处理 0/0</strong>
      <div class="intercept-actions">
        <button id="btn-forward" class="primary" type="button">放行</button>
        <button id="btn-drop" type="button">丢弃</button>
        <button id="btn-intercept-tab" type="button">发送到请求页</button>
        <button id="btn-forward-all" type="button">全部放行</button>
      </div>
    </div>
    <div class="intercept-line">
      <input id="intercept-method" type="text" aria-label="拦截请求方法" maxlength="64" spellcheck="false">
      <input id="intercept-url" type="text" aria-label="拦截请求 URL" maxlength="16384" spellcheck="false">
    </div>
    <div class="intercept-editors">
      <label>请求头（每行 <code>Name: Value</code>）
        <textarea id="intercept-headers" rows="5" spellcheck="false"></textarea>
      </label>
      <label>请求正文（UTF-8）
        <textarea id="intercept-body" rows="5" spellcheck="false"></textarea>
      </label>
    </div>
  </section>

  <div class="workspace-split">
    <section class="list-pane" aria-label="已捕获请求列表">
      <div class="table-wrap">
        <table class="capture-table">
          <thead>
            <tr>
              <th class="col-method">方法</th>
              <th class="col-status">状态</th>
              <th class="col-url">地址</th>
              <th class="col-type">类型</th>
              <th class="col-time">耗时</th>
              <th class="col-js">调用</th>
            </tr>
          </thead>
          <tbody id="capture-rows"></tbody>
        </table>
        <p id="empty-list" class="empty-hint">点击「启动抓包浏览器」免证书直连抓包，或输入本机远程调试端口附加。</p>
      </div>
    </section>

    <section class="inspector-pane" aria-label="请求详情检查器">
      <div id="inspector-empty" class="empty-hint">选择左侧一条捕获记录以查看请求头、响应正文或 JS 调用栈。</div>
      <div id="inspector-content" class="inspector-content" hidden>
        <div class="inspector-header">
          <div class="inspector-summary">
            <span id="detail-method" class="method-badge"></span>
            <span id="detail-url" class="detail-url"></span>
          </div>
          <div class="inspector-actions">
            <button id="btn-open-tab" class="primary" type="button">发送到请求页</button>
            <button id="btn-copy-curl" type="button">复制 cURL</button>
          </div>
        </div>
        <div class="tabs" role="tablist" aria-label="详情视图">
          <button id="tab-request" class="tab" type="button" role="tab" aria-selected="true" data-tab="request">请求</button>
          <button id="tab-response" class="tab" type="button" role="tab" aria-selected="false" data-tab="response">响应</button>
          <button id="tab-initiator" class="tab" type="button" role="tab" aria-selected="false" data-tab="initiator">调用栈 (Initiator)</button>
        </div>
        <div id="pane-request" class="tab-pane" role="tabpanel">
          <h3>请求头</h3>
          <pre id="detail-req-headers" class="code-box" tabindex="0"></pre>
          <h3>请求正文</h3>
          <pre id="detail-req-body" class="code-box" tabindex="0"></pre>
        </div>
        <div id="pane-response" class="tab-pane" role="tabpanel" hidden>
          <p id="detail-res-meta" class="meta-line"></p>
          <h3>响应头</h3>
          <pre id="detail-res-headers" class="code-box" tabindex="0"></pre>
          <h3>响应正文</h3>
          <p id="detail-res-note" class="meta-line" hidden></p>
          <pre id="detail-res-body" class="code-box" tabindex="0"></pre>
        </div>
        <div id="pane-initiator" class="tab-pane" role="tabpanel" hidden>
          <p id="detail-init-meta" class="meta-line"></p>
          <ol id="detail-init-stack" class="stack-list"></ol>
        </div>
      </div>
    </section>
  </div>
</div>
<script nonce="${nonce}" src="${asset('capture.js')}"></script>
</body>
</html>`;
}

/**
 * Registers the `vscpost.openCapture` command and manages the singleton Traffic Capture
 * WebviewPanel, browser process lifecycle, Workspace Trust enforcement, and tab handoff.
 */
export function registerCaptureView(deps: CaptureViewDependencies): CaptureRegistration {
  const session = new CaptureSession();
  let panel: vscode.WebviewPanel | undefined;
  let browser: LaunchedBrowser | undefined;
  let browserExitUnsub: (() => void) | undefined;
  let busyTransition = false;
  let selectedEntryId: string | undefined;

  const post = (message: CaptureHostMessage) => {
    if (panel) {
      void panel.webview.postMessage(message).then(undefined, () => {});
    }
  };

  const sessionUnsub = session.subscribe({
    onStatus(status) {
      post({type: 'status', status});
    },
    onEntryUpsert(entry, evictedIds) {
      post({type: 'entryUpsert', entry, ...(evictedIds ? {evictedIds} : {})});
      if (selectedEntryId && evictedIds?.includes(selectedEntryId)) {
        selectedEntryId = undefined;
      }
    },
    onEntriesCleared() {
      selectedEntryId = undefined;
      post({type: 'entries', entries: []});
    },
    onInterceptQueue(queue) {
      post({type: 'interceptQueue', queue});
    },
  });

  async function stopAll(): Promise<void> {
    browserExitUnsub?.();
    browserExitUnsub = undefined;
    const activeBrowser = browser;
    browser = undefined;
    try {
      await session.stop();
    } finally {
      if (activeBrowser) {
        await activeBrowser.dispose();
      }
    }
    deps.log.info(JSON.stringify({event: 'captureStopped'}));
  }

  function resolveTransferSource(
    entryId?: string,
    pauseId?: string,
    edit?: InterceptEdit,
  ): {method: string; url: string; headers: readonly Pair[]; body?: string} | undefined {
    if (entryId) {
      const entry = session.getEntry(entryId);
      if (!entry) return undefined;
      return {
        method: entry.method,
        url: entry.url,
        headers: entry.requestHeaders,
        body: entry.requestBody,
      };
    }
    if (pauseId) {
      const paused = session.getIntercepted(pauseId);
      if (!paused) return undefined;
      return {
        method: edit?.method ?? paused.method,
        url: edit?.url ?? paused.url,
        headers: edit?.headers ?? paused.headers,
        body: edit?.body !== undefined ? edit.body : paused.body,
      };
    }
    return undefined;
  }

  async function handleLaunch(startUrl?: string): Promise<void> {
    if (!vscode.workspace.isTrusted) {
      post({type: 'notice', text: '此工作区未受信任，无法启动抓包浏览器。', isError: true});
      return;
    }
    if (busyTransition) return;
    busyTransition = true;
    try {
      await stopAll();
      const configuredPath = vscode.workspace.getConfiguration('vscpost').get<unknown>('capture.browserPath');
      const browserPath = typeof configuredPath === 'string' ? configuredPath : undefined;
      const launched = await launchCaptureBrowser({configuredPath: browserPath, startUrl});
      browser = launched;
      browserExitUnsub = launched.onExit(() => {
        if (browser === launched) {
          void stopAll();
        }
      });
      await session.start(launched.wsUrl, 'launched', `127.0.0.1:${launched.port}`);
      deps.log.info(JSON.stringify({event: 'captureStarted', mode: 'launched'}));
      post({type: 'notice', text: `已启动隔离抓包浏览器（本机调试端口 ${launched.port}，免装证书）。`});
    } catch (error) {
      await stopAll();
      const message = error instanceof Error ? error.message : '启动抓包浏览器失败。';
      deps.log.warn(JSON.stringify({event: 'captureStartFailed', mode: 'launched'}));
      post({type: 'notice', text: message, isError: true});
    } finally {
      busyTransition = false;
    }
  }

  async function handleAttach(port: number): Promise<void> {
    if (!vscode.workspace.isTrusted) {
      post({type: 'notice', text: '此工作区未受信任，无法附加本机调试端口。', isError: true});
      return;
    }
    if (busyTransition) return;
    busyTransition = true;
    try {
      await stopAll();
      const wsUrl = await resolveLocalDebuggerUrl(port);
      await session.start(wsUrl, 'attached', `127.0.0.1:${port}`);
      deps.log.info(JSON.stringify({event: 'captureStarted', mode: 'attached'}));
      post({type: 'notice', text: `已附加到本机浏览器调试端口 127.0.0.1:${port}。`});
    } catch (error) {
      await stopAll();
      const message = error instanceof Error ? error.message : `无法连接 127.0.0.1:${port}。`;
      deps.log.warn(JSON.stringify({event: 'captureStartFailed', mode: 'attached'}));
      post({type: 'notice', text: `附加端口失败：${message}`, isError: true});
    } finally {
      busyTransition = false;
    }
  }

  function open(): void {
    if (panel) {
      panel.reveal(vscode.ViewColumn.Active);
      return;
    }
    const created = vscode.window.createWebviewPanel(PANEL_VIEW_TYPE, PANEL_TITLE, vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [deps.assets],
      retainContextWhenHidden: true,
    });
    panel = created;

    const trustListener = vscode.workspace.onDidGrantWorkspaceTrust(() => {
      post({type: 'trust', trusted: vscode.workspace.isTrusted});
    });

    const msgListener = created.webview.onDidReceiveMessage(async (raw: unknown) => {
      const message = parseCaptureClientMessage(raw);
      if (!message) {
        post({type: 'notice', text: '忽略了无效的抓包控制消息。', isError: true});
        return;
      }
      switch (message.type) {
        case 'ready':
          post({type: 'trust', trusted: vscode.workspace.isTrusted});
          post({type: 'filter', filter: session.getFilter()});
          post({type: 'status', status: session.getStatus()});
          post({type: 'entries', entries: session.listSummaries()});
          post({type: 'interceptQueue', queue: session.listInterceptQueue()});
          return;
        case 'launch':
          await handleLaunch(message.startUrl);
          return;
        case 'attach':
          await handleAttach(message.port);
          return;
        case 'stop':
          await stopAll();
          post({type: 'notice', text: '已停止抓包会话。'});
          return;
        case 'clear':
          session.clear();
          return;
        case 'setIntercept':
          await session.setInterceptEnabled(message.enabled);
          return;
        case 'setFilter':
          session.setFilter(message.filter);
          return;
        case 'selectEntry': {
          selectedEntryId = message.id;
          const detail = await session.getEntryDetail(message.id);
          if (detail && selectedEntryId === message.id) {
            post({type: 'entryDetail', entry: detail});
          }
          return;
        }
        case 'forwardIntercept':
          await session.forwardIntercept(message.pauseId, message.edit);
          return;
        case 'dropIntercept':
          await session.dropIntercept(message.pauseId);
          return;
        case 'forwardAll':
          await session.forwardAll();
          return;
        case 'openInTab': {
          const source = resolveTransferSource(message.entryId, message.pauseId, message.edit);
          if (!source) {
            post({type: 'notice', text: '该记录已不存在，无法发送到请求页。', isError: true});
            return;
          }
          try {
            const draft = parseDraft(capturedToDraft(source));
            if (!draft) throw new Error('草稿格式校验未通过。');
            deps.openInRequestTab({draft});
          } catch (error) {
            post({
              type: 'notice',
              text: error instanceof Error ? error.message : '无法转换为请求草稿。',
              isError: true,
            });
          }
          return;
        }
        case 'copyCurl': {
          const source = resolveTransferSource(message.entryId, message.pauseId, message.edit);
          if (!source) {
            post({type: 'notice', text: '该记录已不存在，无法复制 cURL。', isError: true});
            return;
          }
          try {
            const draft = parseDraft(capturedToDraft(source));
            if (!draft) throw new Error('草稿格式校验未通过。');
            const curl = formatCapturedCurl(draft);
            await deps.writeClipboard(curl);
            post({type: 'notice', text: '已复制 cURL 命令到剪贴板。'});
          } catch (error) {
            post({
              type: 'notice',
              text: error instanceof Error ? error.message : '复制 cURL 失败。',
              isError: true,
            });
          }
          return;
        }
        case 'captureSelection':
          if (created.active) {
            await deps.captureSelection(message.shelf, message.text);
          }
          return;
      }
    });

    created.onDidDispose(() => {
      trustListener.dispose();
      msgListener.dispose();
      if (panel === created) {
        panel = undefined;
      }
      selectedEntryId = undefined;
      void stopAll();
    });

    created.webview.html = captureHtml(created.webview, deps.assets);
  }

  const command = vscode.commands.registerCommand('vscpost.openCapture', () => open());

  return {
    open,
    dispose() {
      command.dispose();
      sessionUnsub();
      const activePanel = panel;
      panel = undefined;
      activePanel?.dispose();
      void stopAll();
    },
  };
}
