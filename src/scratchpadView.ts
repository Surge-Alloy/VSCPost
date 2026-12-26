import {randomBytes} from 'node:crypto';
import * as vscode from 'vscode';
import {NoteStore, PadError, Scratchpad} from './scratchpad';
import {parseClipboardCapture, parsePadAction, parseSelectionCapture} from './scratchpadProtocol';
import type {Shelf} from './scratchpadProtocol';
import {toolSettings} from './toolSettings';
import {CaptureError, SelectionCapture} from './selectionCapture';

const VIEW_ID = 'vscpost.scratchpad';
const SECONDARY_VIEW_ID = 'vscpost.scratchpad.secondary.view';
const SECONDARY_SIDEBAR_CONTEXT = 'vscpost.secondarySidebarSupported';
const HINT_KEY = 'vscpost.scratchpad.hintDismissed';
const ERRORS: Record<PadError['code'], string> = {
  full: '该区域已有 50 条，请先删除不需要的内容。', missing: '条目不存在，请重新打开该区域。',
  invalid: '请输入正文，标题和正文合计不超过 16 KiB。', locked: '请先打开并信任工作区。',
  copy: '复制失败，请重试。', storage: '无法访问加密存储，请检查后重试。',
};
const TEST_CLIPBOARD_ENABLED = process.env.VSCPOST_TEST_CLIPBOARD === '1';

/** Extension registration and the single host-side Webview capture entry point. */
export interface ScratchpadRegistration extends vscode.Disposable {
  /** Validate and save a selection submitted by an owned Webview. */
  captureWebview(shelf: Shelf, text: string): Promise<void>;
}

function lockedReason(): string {
  if (!vscode.workspace.workspaceFile && !vscode.workspace.workspaceFolders?.length) return '打开工作区后可长期保存。';
  return vscode.workspace.isTrusted ? '' : '信任工作区后可长期保存。';
}

function supportsSecondarySidebar(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 1 || (major === 1 && minor >= 106);
}

function captureErrorMessage(error: unknown, source: 'selection' | 'clipboard'): string {
  if (error instanceof CaptureError) {
    if (source === 'clipboard') {
      return {
        empty: '剪贴板为空，未保存。',
        sensitive: '剪贴板内容可能包含凭据，未保存。',
        size: '剪贴板内容超过 256 KiB，未保存。',
        count: '一次最多保存 50 项。',
      }[error.code];
    }
    return {
      empty: '没有可保存的选区。',
      sensitive: '选区可能包含凭据，未保存。',
      size: '选区总量超过 256 KiB，未保存。',
      count: '一次最多保存 50 个选区。',
    }[error.code];
  }
  return error instanceof PadError ? ERRORS[error.code] : '读取剪贴板失败，未保存。';
}

/** Register a separate movable view. Activation does not read either shelf. */
export function registerScratchpad(context: vscode.ExtensionContext, assets: vscode.Uri): ScratchpadRegistration {
  const useSecondarySidebar = supportsSecondarySidebar(vscode.version);
  void vscode.commands.executeCommand('setContext', SECONDARY_SIDEBAR_CONTEXT, useSecondarySidebar);
  const clipboardWrites: string[] = [];
  const clipboardRequests: string[] = [];
  let activeWebview: vscode.Webview | undefined;
  const pad = new Scratchpad(new NoteStore(context.workspaceState, context.secrets),
    () => !lockedReason(), async text => {
      if (TEST_CLIPBOARD_ENABLED) {clipboardWrites.push(text); return;}
      await vscode.env.clipboard.writeText(text);
    });
  const selections = new SelectionCapture(pad);
  const pushShelf = async (shelf: Shelf): Promise<void> => {
    const target = activeWebview;
    if (!target) return;
    if (shelf === 'workspace' && lockedReason()) return;
    try {
      const result = await pad.run({type: 'list', shelf});
      void target.postMessage({type: 'sync', ...result});
    } catch { /* View will resynchronize on its next explicit action. */ }
  };
  const feedback = async (shelf: Shelf, source: 'selection' | 'clipboard', operation: () => Promise<number>): Promise<void> => {
    try {
      const count = await operation();
      await pushShelf(shelf);
      void vscode.window.showInformationMessage(`已保存 ${count} 项到${shelf === 'session' ? '临时' : '长期'}记忆板。`);
    } catch (error) {
      void vscode.window.showWarningMessage(captureErrorMessage(error, source));
    }
  };
  const captureWebview = (shelf: Shelf, text: string): Promise<void> =>
    feedback(shelf, 'selection', () => selections.fromWebview(shelf, text));
  const command = vscode.commands.registerCommand('vscpost.openScratchpad', () =>
    vscode.commands.executeCommand(`${useSecondarySidebar ? SECONDARY_VIEW_ID : VIEW_ID}.focus`));
  const captureTemporary = vscode.commands.registerCommand('vscpost.captureTemporary', () =>
    feedback('session', 'selection', () => selections.fromActiveEditor('session')));
  const capturePersistent = vscode.commands.registerCommand('vscpost.capturePersistent', () =>
    feedback('workspace', 'selection', () => selections.fromActiveEditor('workspace')));
  const captureClipboard = vscode.commands.registerCommand('vscpost.captureClipboard', async () => {
    const choice = await vscode.window.showQuickPick([
      {label: '临时记忆板', shelf: 'session' as const}, {label: '长期记忆板', shelf: 'workspace' as const},
    ], {placeHolder: '选择保存位置'});
    if (choice) await feedback(choice.shelf, 'clipboard', () => selections.fromClipboard(choice.shelf));
  });
  const clipboardProbe = TEST_CLIPBOARD_ENABLED ? vscode.commands.registerCommand('vscpost.testClipboard.take', async () => ({
    writes: clipboardWrites.splice(0), requests: clipboardRequests.splice(0),
    workspace: lockedReason() ? undefined : await pad.run({type: 'list', shelf: 'workspace'}),
  })) : undefined;
  const selectionProbe = TEST_CLIPBOARD_ENABLED ? vscode.commands.registerCommand('vscpost.testScratchpad.takeSession', async () => {
    const result = await pad.run({type: 'list', shelf: 'session'});
    await pad.run({type: 'clear'});
    return result.entries ?? [];
  }) : undefined;
  const provider = vscode.window.registerWebviewViewProvider(useSecondarySidebar ? SECONDARY_VIEW_ID : VIEW_ID, {
    resolveWebviewView(view) {
      const {webview} = view;
      activeWebview = webview;
      webview.options = {enableScripts: true, localResourceRoots: [assets]};
      const settings = () => {
        void webview.postMessage({type: 'settings', reason: lockedReason(), preferences: toolSettings(),
          hint: !useSecondarySidebar && context.globalState.get<unknown>(HINT_KEY) !== true});
      };
      const receive = webview.onDidReceiveMessage(async (raw: unknown) => {
        const selection = parseSelectionCapture(raw);
        if (selection && view.visible) {await captureWebview(selection.shelf, selection.text); return;}
        const clipboardCapture = parseClipboardCapture(raw);
        if (clipboardCapture) {
          if (!view.visible) {void webview.postMessage({type: 'error', message: ERRORS.invalid}); return;}
          try {
            await selections.fromClipboard(clipboardCapture.shelf);
            const result = await pad.run({type: 'list', shelf: clipboardCapture.shelf});
            void webview.postMessage({type: 'done', action: 'captureClipboard', ...result});
          } catch (error) {
            void webview.postMessage({type: 'error', message: captureErrorMessage(error, 'clipboard')});
          }
          return;
        }
        if (raw === 'ready') {settings(); return;}
        if (raw === 'dismissHint') {
          try {await context.globalState.update(HINT_KEY, true);} catch { /* The hint can safely return next time. */ }
          return;
        }
        const action = parsePadAction(raw);
        if (!action) {void webview.postMessage({type: 'error', message: ERRORS.invalid}); return;}
        if (TEST_CLIPBOARD_ENABLED && action.type === 'copy') clipboardRequests.push(`${action.shelf}:${action.id}`);
        try {
          const result = await pad.run(action);
          void webview.postMessage({type: 'done', action: action.type, ...result});
        } catch (error) {
          const message = error instanceof PadError ? ERRORS[error.code] : ERRORS.storage;
          void webview.postMessage({type: 'error', message});
        }
      });
      const subscriptions = vscode.Disposable.from(receive, vscode.workspace.onDidGrantWorkspaceTrust(settings),
        vscode.workspace.onDidChangeWorkspaceFolders(settings), vscode.workspace.onDidChangeConfiguration(change => {
          if (change.affectsConfiguration('vscpost.tools')) settings();
        }));
      view.onDidDispose(() => {
        if (activeWebview === webview) activeWebview = undefined;
        subscriptions.dispose();
      });
      const uri = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(assets, name));
      const nonce = randomBytes(24).toString('base64');
      webview.html = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
<link rel="stylesheet" href="${uri('scratchpad.css')}"><title>记忆板</title></head><body>
<main id="scratchpad">
<div id="hint" hidden><span>拖动「记忆板」标题可移到辅助侧栏。</span><button id="dismiss" type="button" aria-label="不再提示">×</button></div>
<form id="quick-composer" class="composer-card" novalidate>
<input id="quick-title" class="quick-title" placeholder="标题（可选）" aria-label="标题（可选）" maxlength="80" autocomplete="off" spellcheck="false">
<textarea id="quick-text" class="quick-text" placeholder="随手粘贴或输入… (Ctrl+Enter 秒存)" aria-label="正文" rows="2" spellcheck="false"></textarea>
<div class="composer-footer">
<div class="shelf-toggle" role="group" aria-label="保存区域">
<button id="quick-shelf-session" class="shelf-pill" type="button" aria-pressed="true" data-compose-shelf="session">临时</button>
<button id="quick-shelf-workspace" class="shelf-pill" type="button" aria-pressed="false" data-compose-shelf="workspace" disabled title="打开并信任工作区后可长期保存">长期</button>
</div>
<div class="composer-actions">
<button id="paste-clipboard" class="secondary compact-btn" type="button" title="将剪贴板内容保存到临时区">收剪贴板</button>
<button id="quick-save" class="primary compact-btn" type="submit" disabled>保存</button>
</div>
</div>
</form>
<div id="status" role="status" aria-live="polite"></div>
<div class="pad-toolbar">
<input id="pad-search" class="pad-search" type="search" placeholder="搜索记忆板…" aria-label="搜索记忆板" autocomplete="off" spellcheck="false">
<div id="shelf-filter" class="segmented-tabs" role="tablist" aria-label="记忆板筛选">
<button id="filter-all" class="seg-tab" type="button" role="tab" aria-selected="true" data-shelf-filter="all">全部</button>
<button id="filter-session" class="seg-tab" type="button" role="tab" aria-selected="false" data-shelf-filter="session">临时<span id="session-count" class="seg-badge">0</span></button>
<button id="filter-workspace" class="seg-tab" type="button" role="tab" aria-selected="false" data-shelf-filter="workspace">长期<span id="workspace-count" class="seg-badge">0</span></button>
</div>
</div>
<p id="search-empty" class="empty search-empty" hidden>未找到匹配条目。</p>
<section id="session-list" class="shelf-section" aria-labelledby="session-heading">
<header class="shelf-header">
<div class="shelf-title-group"><h2 id="session-heading">临时</h2><span class="shelf-meta">窗口关闭后清空</span></div>
<button id="clear" class="link-btn danger-btn" type="button" hidden>清空</button>
</header>
<div id="session-entries" class="card-list"></div>
</section>
<section id="workspace-list" class="shelf-section" aria-labelledby="workspace-heading">
<header class="shelf-header">
<div class="shelf-title-group"><h2 id="workspace-heading">长期</h2><span id="workspace-lifetime" class="shelf-meta">工作区加密保存</span></div>
</header>
<div id="workspace-entries" class="card-list"></div>
</section>
</main><script nonce="${nonce}" src="${uri('scratchpad.js')}"></script></body></html>`;
    }
  });
  const subscriptions = vscode.Disposable.from(command, captureTemporary, capturePersistent, captureClipboard, provider,
    ...(clipboardProbe ? [clipboardProbe] : []), ...(selectionProbe ? [selectionProbe] : []));
  return {captureWebview, dispose: () => subscriptions.dispose()};
}
