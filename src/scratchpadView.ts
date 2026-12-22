import {randomBytes, randomUUID} from 'node:crypto';
import * as vscode from 'vscode';
import {NoteStore, PadError, Scratchpad} from './scratchpad';
import {parsePadAction, parseSelectionCapture} from './scratchpadProtocol';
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

/** Register a separate movable view. Activation does not read either shelf. */
export function registerScratchpad(context: vscode.ExtensionContext, assets: vscode.Uri): ScratchpadRegistration {
  const useSecondarySidebar = supportsSecondarySidebar(vscode.version);
  void vscode.commands.executeCommand('setContext', SECONDARY_SIDEBAR_CONTEXT, useSecondarySidebar);
  const clipboardWrites: string[] = [];
  const clipboardRequests: string[] = [];
  const pad = new Scratchpad(new NoteStore(context.workspaceState, context.secrets),
    () => !lockedReason(), async text => {
      if (TEST_CLIPBOARD_ENABLED) {clipboardWrites.push(text); return;}
      await vscode.env.clipboard.writeText(text);
    });
  const selections = new SelectionCapture(pad);
  const feedback = async (shelf: Shelf, operation: () => Promise<number>): Promise<void> => {
    try {
      const count = await operation();
      void vscode.window.showInformationMessage(`已保存 ${count} 项到${shelf === 'session' ? '临时' : '长期'}记忆板。`);
    } catch (error) {
      const message = error instanceof CaptureError ? {
        empty: '没有可保存的选区。', sensitive: '选区可能包含凭据，未保存。',
        size: '选区总量超过 256 KiB，未保存。', count: '一次最多保存 50 个选区。',
      }[error.code] : error instanceof PadError ? ERRORS[error.code] : '读取剪贴板失败，未保存。';
      void vscode.window.showWarningMessage(message);
    }
  };
  const captureWebview = (shelf: Shelf, text: string): Promise<void> => feedback(shelf, () => selections.fromWebview(shelf, text));
  const command = vscode.commands.registerCommand('vscpost.openScratchpad', () =>
    vscode.commands.executeCommand(`${useSecondarySidebar ? SECONDARY_VIEW_ID : VIEW_ID}.focus`));
  const captureTemporary = vscode.commands.registerCommand('vscpost.captureTemporary', () =>
    feedback('session', () => selections.fromActiveEditor('session')));
  const capturePersistent = vscode.commands.registerCommand('vscpost.capturePersistent', () =>
    feedback('workspace', () => selections.fromActiveEditor('workspace')));
  const captureClipboard = vscode.commands.registerCommand('vscpost.captureClipboard', async () => {
    const choice = await vscode.window.showQuickPick([
      {label: '临时记忆板', shelf: 'session' as const}, {label: '长期记忆板', shelf: 'workspace' as const},
    ], {placeHolder: '选择保存位置'});
    if (choice) await feedback(choice.shelf, () => selections.fromClipboard(choice.shelf));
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
      webview.options = {enableScripts: true, localResourceRoots: [assets]};
      const settings = () => {
        void webview.postMessage({type: 'settings', reason: lockedReason(), preferences: toolSettings(),
          hint: !useSecondarySidebar && context.globalState.get<unknown>(HINT_KEY) !== true});
      };
      const receive = webview.onDidReceiveMessage(async (raw: unknown) => {
        const selection = parseSelectionCapture(raw);
        if (selection && view.visible) {await captureWebview(selection.shelf, selection.text); return;}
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
      view.onDidDispose(() => subscriptions.dispose());
      const uri = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(assets, name));
      const nonce = randomBytes(24).toString('base64');
      webview.html = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
<link rel="stylesheet" href="${uri('scratchpad.css')}"><title>记忆板</title></head><body>
<main id="scratchpad">
<div id="fold-controls" class="fold-controls"></div>
<div id="hint" hidden><span>拖动「记忆板」标题可移到辅助侧栏。</span><button id="dismiss" aria-label="不再提示">×</button></div>
<details id="session-list" data-collapsible open><summary>临时 <small id="session-count">0</small></summary>
<div class="shelf-tools"><span>窗口关闭或重载后清空</span><button id="session-add" class="primary" disabled>＋ 新建</button></div>
<div id="session-entries"></div><button id="clear" hidden>清空临时区</button></details>
<details id="workspace-list" data-collapsible open><summary>长期 <small id="workspace-count">0</small></summary>
<div class="shelf-tools"><span id="workspace-lifetime">加密保存在当前工作区</span><button id="workspace-add" class="primary" disabled title="打开并信任工作区后可长期保存">＋ 新建</button></div>
<div id="workspace-entries"></div></details>
<form id="editor" hidden>
<input id="title" placeholder="标题（可选）" aria-label="标题" maxlength="80" autocomplete="off" spellcheck="false">
<textarea id="text" placeholder="输入或粘贴文本" aria-label="正文" rows="4" spellcheck="false" required></textarea>
<div class="buttons"><button id="save" class="primary">保存</button><button id="cancel" type="button">取消</button></div>
</form>
<div id="status" role="status" aria-live="polite"></div>
</main><script nonce="${nonce}" src="${uri('scratchpad.js')}"></script></body></html>`;
    }
  });
  const subscriptions = vscode.Disposable.from(command, captureTemporary, capturePersistent, captureClipboard, provider,
    ...(clipboardProbe ? [clipboardProbe] : []), ...(selectionProbe ? [selectionProbe] : []));
  return {captureWebview, dispose: () => subscriptions.dispose()};
}
