import {UploadGrants} from './upload';
import * as vscode from 'vscode';
import { randomBytes, randomUUID } from 'node:crypto';
import { classifyError, executeRequest, RequestError, type ExecutionOptions } from './transport';
import { parseClientMessage, type HostMessage, type ProxyMode } from './protocol';
import {METHODS} from 'node:http';
import {maskedAuthFragment} from './authSpec';
import {CredentialVault} from './credentialVault';
import {parseEnvironments, resolveVariables, authorize, credentialMask, credentialOrigin, maskPreview, PreparationError} from './preparation';
import {missingNotice} from './requiredFields';
import {RequestHistory} from './requestHistory';
import {RequestLibrary} from './requestLibrary';
import {registerRequestTabs} from './requestTabs';
import {registerScratchpad} from './scratchpadView';
import {registerSidebar} from './sidebar';
import {registerCaptureView} from './capture/captureView';
import {toolSettings} from './toolSettings';
import {readHighlightPreferences} from './highlight';

/** Registers the themed sidebar and isolated request window sessions. */
export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel('VSCPost', { log: true });
  const assets = vscode.Uri.joinPath(context.extensionUri, 'dist', 'webview');
  const scratchpad = registerScratchpad(context, assets);
  context.subscriptions.push(scratchpad);
  const vault = new CredentialVault(context.workspaceState, context.secrets);
  const library = new RequestLibrary(context.workspaceState, context.secrets);
  const changed = new vscode.EventEmitter<void>();
  const entryChanged = new vscode.EventEmitter<{id: string; name?: string}>();
  const history = new RequestHistory(context.workspaceState, Date.now, context.secrets, undefined, () => changed.fire());
  context.subscriptions.push(vscode.commands.registerCommand('vscpost.prepareHistoryDowngrade', async () => {
    if (!vscode.workspace.isTrusted) return;
    const confirm = '转换为旧版摘要';
    const answer = await vscode.window.showWarningMessage('仅在降级前使用。将删除最近记录的所有草稿副本，保留有效摘要和已保存请求。本窗口将停止记录，直至重载。',
      {modal: true}, confirm);
    if (answer !== confirm || !vscode.workspace.isTrusted) return;
    try {
      await history.downgrade();
      changed.fire();
      void vscode.window.showInformationMessage('历史已转换，请安装旧版本并重载窗口。');
    } catch {void vscode.window.showErrorMessage('转换未完成。请检查工作区存储，暂勿降级。');}
  }));
  const prune = () => {
    if (vscode.workspace.isTrusted) void history.prune().then(updated => {if (updated) changed.fire();}, () => log.warn('historyPruneFailed'));
  };
  prune();
  const timer = setInterval(prune, 60_000);
  context.subscriptions.push({dispose: () => clearInterval(timer)}, vscode.workspace.onDidGrantWorkspaceTrust(prune));
  const tabs = registerRequestTabs((title, saved) => {
    let originalId = saved?.id;
    let savedName = saved?.name;
    const resource = vscode.window.activeTextEditor?.document.uri ?? vscode.workspace.workspaceFolders?.[0]?.uri;
    const panel = vscode.window.createWebviewPanel('vscpost.workbench', title, vscode.ViewColumn.Active, {
      enableScripts: true, localResourceRoots: [assets], retainContextWhenHidden: true
    });
    let active: AbortController | undefined;
    let disposed = false;
    let picking = false;
    const uploads = new UploadGrants(() => !disposed && vscode.workspace.isTrusted);
    const post = (message: HostMessage) => {
      if (!disposed) void panel.webview.postMessage(message).then(undefined, () => {});
    };
    const metadata = entryChanged.event(change => {
      if (originalId !== change.id || !savedName) return;
      if (change.name) {
        post({type: 'libraryRename', previous: savedName, name: change.name});
        panel.title = `VSCPost ${change.name}`;
        savedName = change.name;
      } else {
        post({type: 'libraryRemoved'});
        originalId = undefined;
        panel.title = `VSCPost ${savedName}（草稿）`;
        savedName = undefined;
      }
    });
    const environments = () => parseEnvironments(vscode.workspace.getConfiguration('vscpost', resource).get<unknown>('environments'));
    const sendNames = () => {
      try {post({type: 'environments', names: vscode.workspace.isTrusted ? [...environments().keys()] : []});}
      catch {post({type: 'credentialStatus', text: '环境设置格式无效，请打开环境设置检查。'});}
    };
    const sendLineEndingSetting = () => post({type: 'lineEndings', enabled:
      vscode.workspace.getConfiguration('vscpost').get<boolean>('editor.showLineEndings', true)});
    const sendHighlightSettings = () => post({type: 'highlights', preferences: readHighlightPreferences((key, fallback) =>
      vscode.workspace.getConfiguration('vscpost').get<boolean>(key, fallback))});
    const trust = () => {post({type: 'trust', trusted: vscode.workspace.isTrusted}); sendNames();};
    const listener = panel.webview.onDidReceiveMessage(async (raw: unknown) => {
      const message = parseClientMessage(raw);
      if (!message) {
        if (!active) post({ type: 'failed', code: 'invalid' });
        return;
      }
      if (message.type === 'captureSelection') {
        if (panel.active) await scratchpad.captureWebview(message.shelf, message.text);
        return;
      }
      if (message.type === 'ready') {
        if (saved && vscode.workspace.isTrusted) post({type: 'restoreDraft', name: saved.name, draft: saved.draft});
        trust(); post({type: 'tools', preferences: toolSettings()}); sendLineEndingSetting(); sendHighlightSettings(); post({ type: active ? 'started' : 'idle' }); return; }
      if (message.type === 'pickUpload') {
        if (active || picking || disposed) return;
        if (!vscode.workspace.isTrusted) {post({type: 'failed', code: 'trust'}); return;}
        picking = true;
        try {
          const selected = await vscode.window.showOpenDialog({title: '选择上传文件', canSelectMany: false, canSelectFolders: false, canSelectFiles: true});
          if (!selected?.length || disposed) return;
          if (selected[0].scheme !== 'file') throw new RequestError('upload');
          post({type: 'pickedUpload', file: uploads.select(message.slot, selected[0].fsPath)});
        } catch (error) {post({type: 'preflight', text: classifyError(error) === 'trust' ? '工作区受限。' : '请选择本机文件。'});}
        finally {picking = false;}
        return;
      }
      if (message.type === 'copyAuth') {
        try {
          await vscode.env.clipboard.writeText(maskedAuthFragment(message.auth));
          post({type: 'credentialStatus', text: '已复制脱敏鉴权片段。'});
        } catch {post({type: 'credentialStatus', text: '写入剪贴板失败。'});}
        return;
      }
      if (message.type === 'configureEnvironments') {
        await vscode.commands.executeCommand('workbench.action.openSettings', '@id:vscpost.environments');
        return;
      }
      if (message.type === 'credential') {
        if (!vscode.workspace.isTrusted || !message.draft.auth || disposed) return;
        try {
          const draft = resolveVariables(message.draft, message.draft.environment ? environments() : new Map());
          const origin = credentialOrigin(draft.url);
          const auth = message.draft.auth;
          const key = await vault.key(origin, draft.environment, auth);
          const label = `「${auth.ref}」（${origin}，${draft.environment ?? '无环境'}）`;
          if (message.remove) {
            const confirmed = await vscode.window.showWarningMessage(`移除密钥 ${label}？`, {modal: true}, '移除');
            if (!confirmed || disposed) return;
            await vault.update(key);
          } else {
            const secret = await vscode.window.showInputBox({title: label, prompt: auth.kind === 'basic' ? '输入密码' : '输入密钥', password: true,
              validateInput: value => !value.length || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value) ? '请输入 1 至 4096 字的单行凭据。' : undefined});
            if (secret === undefined || disposed) return;
            await vault.update(key, secret);
          }
          post({type: 'credentialStatus', text: message.remove ? '已移除该站点的密钥。' : '已保存该站点的密钥。'});
        } catch (error) {post({type: 'credentialStatus', text: error instanceof PreparationError ? error.message : '无法更新密钥。'});}
        return;
      }
      if (message.type === 'cancel') { active?.abort(); return; }
      if (message.type === 'saveDraft') {
        if (!vscode.workspace.isTrusted) {post({type: 'saveStatus', ok: false, text: '请先信任工作区再保存请求。'}); return;}
        try {
          const entry = await library.save(message.name, message.draft, originalId);
          originalId = entry.id;
          savedName = entry.name;
          if (!disposed) panel.title = `VSCPost ${entry.name}`;
          changed.fire();
          post({type: 'saveStatus', ok: true, text: '已保存，可从主侧栏重新打开。旧版只能读取升级前的副本。'});
        } catch (error) {
          const duplicate = error instanceof Error && error.message === 'duplicate';
          post({type: 'saveStatus', ok: false, text: duplicate ? '名称已存在，请换一个名称。' : '保存失败，请检查本机存储后重试。'});
        }
        return;
      }
      if (message.type !== 'send' || active || disposed) return;
      if (!vscode.workspace.isTrusted) { post({ type: 'failed', code: 'trust' }); return; }
      const incomplete = missingNotice(message.draft);
      if (incomplete) {post({type: 'preflight', text: incomplete}); post({type: 'idle'}); return;}
      const controller = new AbortController();
      active = controller;
      let record: ReturnType<RequestHistory['begin']> | undefined;
      const finishHistory = (result: number | '取消' | '失败') => {
        if (record) void record(result).then(() => changed.fire(), () => {
          log.warn('historyWriteFailed');
          void vscode.window.showWarningMessage('发送历史写入失败，请检查工作区存储。');
        });
      };
      const id = randomUUID();
      // Only the machine preference can choose a path, never a draft or Webview message.
      const mode = proxyMode(vscode.workspace.getConfiguration('vscpost').get<unknown>('proxy.mode'));
      post({ type: 'started' });
      try {
        if (!mode) throw new RequestError('proxyMode');
        if (mode === 'direct' && context.extension.extensionKind !== vscode.ExtensionKind.UI) {
          throw new RequestError('localOnly');
        }
        const options = executionOptions(resource, controller.signal, mode);
        const draft = resolveVariables(message.draft, message.draft.environment ? environments() : new Map());
        const origin = credentialOrigin(draft.url);
        const secret = draft.auth ? await vault.get(await vault.key(origin, draft.environment, draft.auth)) : undefined;
        const {wire, masks} = authorize(draft, secret);
        options.openUpload = file => uploads.openFile(file);
        options.maskEventText = credentialMask(masks);
        options.onEvents = snapshot => post({type: 'events', snapshot, previewEnabled: options.previewBytes > 0});
        options.authenticated = !!draft.auth;
        if (controller.signal.aborted) throw new RequestError('cancelled');
        if (message.save) {
          const target = await vscode.window.showSaveDialog({ title: draft.auth ? '另存完整原始响应（可能包含服务端回显的凭据）' : '另存响应', saveLabel: '发送并保存' });
          if (!target || controller.signal.aborted) throw new RequestError('cancelled');
          if (target.scheme !== 'file') throw new RequestError('save');
          options.downloadPath = target.fsPath;
        }
        // Only fixed keys, generated IDs and transport counters enter the log; never pass through raw exceptions.
        log.info(JSON.stringify({ id, mode, event: 'started' }));
        options.onDispatch = () => {
          try {record = history.begin(wire.method, wire.url, message.draft);} catch {log.warn('historyReadFailed');}
        };
        const result = await executeRequest(wire, options);
        // Only the isolated benchmark reads this process-local timestamp; no URL or response is recorded.
        if (context.extensionMode === vscode.ExtensionMode.Test && process.env.VSCPOST_BENCH === '1') {
          performance.clearMarks('vscpost:response-read'); performance.mark('vscpost:response-read');
        }
        log.info(JSON.stringify({ id, mode, event: 'completed', status: result.status, protocol: result.protocol,
          durationMs: result.durationMs, wireBytes: result.wireBytes, decodedBytes: result.decodedBytes, redirects: result.redirects }));
        finishHistory(result.status);
        post({ type: 'response', id, mode, result: maskPreview(result, masks) });
      } catch (error) {
        if (error instanceof PreparationError) {post({type: 'preflight', text: error.message}); return;}
        const code = classifyError(error);
        finishHistory(code === 'cancelled' ? '取消' : '失败');
        const receivedStatus = error instanceof RequestError ? error.receivedStatus : undefined;
        const details = JSON.stringify({ id, mode, event: 'failed', code, receivedStatus });
        if (code === 'cancelled') log.info(details);
        else log.warn(details);
        post({ type: 'failed', id, code, mode, receivedStatus });
      } finally {
        active = undefined;
        post({ type: 'idle' });
      }
    });
    const onTrust = vscode.workspace.onDidGrantWorkspaceTrust(trust);
    const settings = vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('vscpost.environments', resource)) sendNames();
      if (event.affectsConfiguration('vscpost.tools')) post({type: 'tools', preferences: toolSettings()});
      if (event.affectsConfiguration('vscpost.editor')) sendLineEndingSetting();
      if (event.affectsConfiguration('vscpost.highlights')) sendHighlightSettings();
    });
    panel.onDidDispose(() => {
      disposed = true; uploads.clear();
      active?.abort();
      metadata.dispose();
      listener.dispose();
      onTrust.dispose();
      settings.dispose();
    });
    panel.webview.html = page(panel.webview, assets);
    return panel;
  });
  const saveRequest = vscode.commands.registerCommand('vscpost.saveRequest', () => tabs.saveActive());
  const capture = registerCaptureView({
    assets,
    openInRequestTab: seed => tabs.open(seed),
    writeClipboard: text => Promise.resolve(vscode.env.clipboard.writeText(text)),
    captureSelection: (shelf, text) => scratchpad.captureWebview(shelf, text),
    log,
  });
  context.subscriptions.push(log, changed, tabs, saveRequest, entryChanged, capture,
    registerSidebar(assets, library, history, changed.event, tabs.open, (id, name) => entryChanged.fire({id, name}),
      scratchpad.captureWebview, () => capture.open()));
}

function proxyMode(value: unknown): ProxyMode | undefined {
  return value === 'direct' || value === 'inherit' ? value : undefined;
}

function executionOptions(resource: vscode.Uri | undefined, signal: AbortSignal, mode: ProxyMode): ExecutionOptions {
  const config = vscode.workspace.getConfiguration('vscpost', resource);
  function integer(key: string, fallback: number, min: number, max: number): number {
    const value = config.get<unknown>(key);
    return typeof value === 'number' && Number.isInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;
  }
  return {
    proxyMode: mode,
    signal, timeoutMs: integer('timeoutMs', 30000, 100, 600000),
    followRedirects: config.get<unknown>('followRedirects') !== false,
    eventIdleMs: integer('eventIdleMs', 60000, 100, 600000),
    maxRedirects: integer('maxRedirects', 5, 0, 20),
    previewBytes: integer('previewBytes', 1048576, 0, 1048576),
    maxResponseBytes: integer('maxResponseMiB', 256, 1, 256) * 1048576
  };
}

function page(webview: vscode.Webview, assets: vscode.Uri): string {
  const nonce = randomBytes(24).toString('base64');
  const resource = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(assets, name));
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
<link rel="stylesheet" href="${resource('main.css')}">
<title>VSCPost</title>
</head>
<body>
<main>
  <h1 class="screen-reader">HTTP 请求工作台</h1>
  <p id="trust" class="notice trust-banner" hidden>此工作区未受信任。你仍可编辑草稿，但无法发送或另存响应。</p>
  <form id="request">
    <div class="request-bar">
      <select id="method" aria-label="请求方法">
        ${methodOptions()}
        <option value="">自定义…</option>
      </select>
      <span id="custom-field" class="custom-method-field" hidden><input id="custom-method" aria-label="自定义方法" placeholder="自定义方法" maxlength="64" spellcheck="false" disabled></span>
      <input id="url" type="text" inputmode="url" aria-label="请求 URL" placeholder="https://example.com/api" required maxlength="16384" spellcheck="false" autocomplete="off">
      <button id="send" type="submit" class="primary" disabled>发送</button>
      <button id="toggle-save" type="button" class="secondary save-toggle" aria-expanded="false" aria-controls="draft-panel"><span class="btn-label">保存</span><span id="draft-summary" class="tab-badge">未保存</span></button>
      <button id="more-actions" type="button" class="secondary icon-btn" aria-label="更多操作" aria-expanded="false" aria-controls="more-actions-menu" title="更多操作">⋯</button>
    </div>

    <div id="more-actions-menu" class="inline-bar action-bar" hidden>
      <button id="save" type="button" class="secondary" disabled>发送并另存响应…</button>
    </div>

    <div id="draft-panel" class="inline-bar save-bar" hidden>
      <div class="save-row">
        <label for="request-name">请求名称</label>
        <input id="request-name" maxlength="80" placeholder="保存时填写" autocomplete="off">
        <button type="button" id="save-draft" class="primary" disabled>保存</button>
      </div>
      <p id="save-status" role="status"></p>
    </div>

    <p class="notice" id="missing-fields" hidden></p>

    <div class="workbench-card">
      <div id="request-tabs" class="tab-bar" role="tablist" aria-label="请求配置">
        <button id="req-tab-query" class="tab" type="button" role="tab" aria-selected="true" aria-controls="req-pane-query" data-req-tab="query">参数<span id="badge-query" class="tab-badge" hidden></span></button>
        <button id="req-tab-headers" class="tab" type="button" role="tab" aria-selected="false" aria-controls="req-pane-headers" data-req-tab="headers">请求头<span id="badge-headers" class="tab-badge" hidden></span></button>
        <button id="req-tab-body" class="tab" type="button" role="tab" aria-selected="false" aria-controls="req-pane-body" data-req-tab="body">正文<span id="badge-body" class="tab-badge" hidden></span></button>
        <button id="req-tab-auth" class="tab" type="button" role="tab" aria-selected="false" aria-controls="auth-panel" data-req-tab="auth">鉴权与环境<span id="badge-auth" class="tab-badge" hidden></span></button>
        <button id="req-tab-exchange" class="tab" type="button" role="tab" aria-selected="false" aria-controls="exchange" data-req-tab="exchange">导入 / 代码</button>
      </div>

      <div id="req-pane-query" class="tab-panel" role="tabpanel" aria-labelledby="req-tab-query">
        <div id="query" class="pair-section"><p class="panel-hint">查询参数追加到 URL，允许重名。</p></div>
      </div>

      <div id="req-pane-headers" class="tab-panel" role="tabpanel" aria-labelledby="req-tab-headers" hidden>
        <div id="headers" class="pair-section"><p class="panel-hint">请求头允许重名，按行发送。</p></div>
      </div>

      <div id="req-pane-body" class="tab-panel" role="tabpanel" aria-labelledby="req-tab-body" hidden>
        <div id="request-body"><textarea aria-label="UTF-8 文本正文" id="body" rows="6" spellcheck="false" maxlength="4194304" placeholder="输入 UTF-8 文本正文…"></textarea></div>
      </div>

      <div id="auth-panel" class="tab-panel auth-panel" role="tabpanel" aria-labelledby="req-tab-auth" hidden>
        <div class="field-row">
          <label class="grow">环境<select id="environment"><option value="">无环境</option></select></label>
          <button type="button" id="configure-env" class="secondary">编辑环境设置</button>
        </div>
        <label>鉴权方式<select id="auth-kind"><option value="">无鉴权</option><option value="basic">Basic</option><option value="bearer">Bearer</option><option value="apiKey">API Key</option></select></label>
        <div id="credential-fields" class="credential-fields" hidden>
          <div class="auth-subgrid">
            <label>密钥别名<input id="auth-ref" value="default" maxlength="64" spellcheck="false"></label>
            <label id="basic-fields" hidden>用户名<input id="auth-user" maxlength="256"></label>
          </div>
          <div id="api-fields" class="auth-subgrid" hidden>
            <label>键名<input id="auth-key" value="X-API-Key" maxlength="64"></label>
            <label>位置<select id="auth-place"><option value="header">请求头</option><option value="query">查询参数</option></select></label>
          </div>
          <div class="body-actions">
            <button type="button" class="secondary" id="set-secret" disabled>设置密钥…</button>
            <button type="button" class="secondary" id="remove-secret" disabled>移除密钥…</button>
            <button type="button" class="secondary" id="copy-auth">复制脱敏鉴权片段</button>
          </div>
          <pre id="auth-preview" aria-label="鉴权片段预览"></pre>
        </div>
        <p id="credential-status" role="status"></p>
      </div>

      <div id="exchange" class="tab-panel exchange-stack" role="tabpanel" aria-labelledby="req-tab-exchange" hidden>
        <div class="exchange-group">
          <span class="group-label">添加常用请求头</span>
          <div class="body-actions"><button type="button" class="secondary" id="preset-fetch">Chrome 预设</button><button type="button" class="secondary" id="preset-python">Python 预设</button></div>
        </div>
        <div class="exchange-group">
          <span class="group-label">从当前草稿生成代码</span>
          <div class="body-actions"><button type="button" class="secondary" id="export-fetch">Chrome Fetch</button><button type="button" class="secondary" id="export-python">Python requests</button><button type="button" class="secondary" id="export-curl">cURL</button></div>
          <textarea hidden readonly aria-label="导出代码" id="snippet-output" rows="7" spellcheck="false"></textarea>
        </div>
        <div class="exchange-group">
          <label class="group-label" for="curl-input">导入 cURL（POSIX 引号）</label>
          <textarea id="curl-input" rows="3" maxlength="4194304" spellcheck="false" placeholder="粘贴 curl 命令…"></textarea>
          <div class="body-actions"><button type="button" class="secondary" id="import-curl">用 cURL 替换当前草稿</button></div>
        </div>
        <p id="exchange-status" role="status"></p>
      </div>
    </div>
  </form>

  <section class="response-section" aria-labelledby="response-title">
    <div class="response-header-bar">
      <h2 id="response-title" class="screen-reader">响应</h2>
      <p id="status" role="status">尚未发送请求。</p>
      <p id="network-info" class="muted" hidden></p>
    </div>

    <div id="response-workspace" class="response-workspace" hidden>
      <div id="result" class="response-pill-strip" aria-label="响应摘要" hidden>
        <strong id="response-code" class="status-code-pill"></strong>
        <span class="meta-pill"><span class="meta-label">协议</span><span id="response-protocol"></span></span>
        <span class="meta-pill"><span class="meta-label">总耗时</span><span id="response-duration"></span></span>
        <span class="meta-pill"><span class="meta-label">传输</span><span id="response-wire-bytes"></span></span>
        <span class="meta-pill"><span class="meta-label">正文</span><span id="response-decoded-bytes"></span></span>
      </div>
      <p id="notice" class="notice" hidden></p>

      <div id="response-tabs" class="tab-bar" role="tablist" aria-label="响应视图">
        <button id="res-tab-body" class="tab" type="button" role="tab" aria-selected="true" aria-controls="res-pane-body" data-res-tab="body">正文<span id="response-body-summary" class="tab-badge" hidden></span></button>
        <button id="res-tab-details" class="tab" type="button" role="tab" aria-selected="false" aria-controls="res-pane-details" data-res-tab="details">响应头与耗时<span id="response-meta" class="tab-badge" hidden></span></button>
        <button id="res-tab-render" class="tab" type="button" role="tab" aria-selected="false" aria-controls="response-render" data-res-tab="render" hidden>试渲染<span id="badge-render" class="tab-badge" hidden></span></button>
        <button id="res-tab-stream" class="tab" type="button" role="tab" aria-selected="false" aria-controls="stream" data-res-tab="stream" hidden>事件流<span id="badge-stream" class="tab-badge" hidden></span></button>
      </div>

      <div id="res-pane-body" class="tab-panel" role="tabpanel" aria-labelledby="res-tab-body">
        <h3 id="body-title" class="screen-reader">正文预览</h3>
        <pre id="response-body" tabindex="0"></pre>
        <p id="highlight-status" class="notice" role="status"></p>
        <p id="line-ending-boundary" class="notice" role="status" hidden>预览截断处的行尾类型无法确认。</p>
      </div>

      <div id="res-pane-details" class="tab-panel" role="tabpanel" aria-labelledby="res-tab-details" hidden>
        <div class="phases-strip">
          <span class="group-label">最终一跳耗时</span>
          <dl id="phases" class="metric-pills">
            <div><dt>连接</dt><dd id="phase-connect"></dd></div>
            <div><dt>首字节</dt><dd id="phase-first-byte"></dd></div>
            <div><dt>下载</dt><dd id="phase-download"></dd></div>
          </dl>
        </div>
        <pre id="response-headers" tabindex="0"></pre>
      </div>

      <div id="response-render" class="tab-panel" role="tabpanel" aria-labelledby="res-tab-render" hidden>
        <div class="render-bar">
          <span id="render-status" class="muted" role="status"></span>
          <div class="body-actions">
            <button type="button" class="secondary" id="try-render" disabled>试渲染</button>
            <button type="button" class="secondary" id="close-render" hidden>关闭渲染</button>
          </div>
        </div>
      </div>

      <div id="stream" class="tab-panel" role="tabpanel" aria-labelledby="res-tab-stream" hidden>
        <p id="event-count" class="muted"></p>
        <div id="event-list" tabindex="0" aria-label="最近收到的事件"></div>
      </div>
    </div>
  </section>
</main>
<script nonce="${nonce}" src="${resource('main.js')}"></script>
</body>
</html>`;
}

function methodOptions(): string {
  const common = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE'];
  const others = METHODS.filter(method => method !== 'CONNECT' && !common.includes(method));
  const options = (methods: readonly string[]) => methods.map(method => `<option>${method}</option>`).join('');
  return `<optgroup label="常用方法">${options(common)}</optgroup><optgroup label="扩展方法">${options(others)}</optgroup><option disabled>CONNECT（隧道暂不支持）</option>`;
}
