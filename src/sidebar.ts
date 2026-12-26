import * as vscode from 'vscode';
import {randomBytes} from 'node:crypto';
import type {TabSeed} from './requestTabs';
import type {RequestLibrary} from './requestLibrary';
import type {RequestHistory} from './requestHistory';
import {parseLibraryAction} from './libraryProtocol';
import {toolSettings} from './toolSettings';
import {fileToolController} from './fileToolController';
import {parseFileToolMessage} from './fileToolProtocol';
import {parseSelectionCapture} from './scratchpadProtocol';
import type {Shelf} from './scratchpadProtocol';
import {readHighlightPreferences} from './highlight';

/** Registers the primary sidebar. Tool input never crosses into the extension host. */
export function registerSidebar(assets: vscode.Uri, library: RequestLibrary, history: RequestHistory, changed: vscode.Event<void>,
  open: (request: TabSeed) => void, onEntryChanged: (id: string, name?: string) => void,
  capture: (shelf: Shelf, text: string) => Promise<void>, openCapture?: () => void): vscode.Disposable {
  return vscode.window.registerWebviewViewProvider('vscpost.home', {
    resolveWebviewView(view) {
      const webview = view.webview;
      webview.options = {enableScripts: true, localResourceRoots: [assets]};
      const files = fileToolController(webview);
      function refresh(): void {
        const trusted = vscode.workspace.isTrusted;
        try {
          void webview.postMessage({type: 'library', groups: trusted ? library.listCollections() : [], entries: trusted ? library.list() : [], trusted});
        } catch {void webview.postMessage({type: 'libraryError', text: '无法读取请求列表。'});}
        try {
          const recent = trusted ? history.read() : {enabled: false, retain: false, warning: '', entries: []};
          void webview.postMessage({type: 'history', enabled: recent.enabled, retain: recent.retain, trusted,
            workspace: !!(vscode.workspace.workspaceFile || vscode.workspace.workspaceFolders?.length),
            warning: recent.warning, rows: recent.entries});
        } catch (error) {
          const stopped = error instanceof Error && error.message === 'downgraded';
          void webview.postMessage({type: 'history', enabled: false, retain: false, trusted: false, workspace: false,
            warning: stopped ? '历史已转换，请重载窗口。' : '无法读取历史，原数据未覆盖。', rows: []});
        }
      }
      const updates = changed(refresh);
      const trust = vscode.Disposable.from(vscode.workspace.onDidGrantWorkspaceTrust(refresh),
        vscode.workspace.onDidChangeWorkspaceFolders(refresh));
      const subscription = webview.onDidReceiveMessage(async (message: unknown) => {
        const selection = parseSelectionCapture(message);
        if (selection && view.visible) {await capture(selection.shelf, selection.text); return;}
        const fileMessage = parseFileToolMessage(message);
        if (fileMessage) return files.receive(fileMessage);
        if (message === 'ready') {refresh(); await webview.postMessage(toolSettings()); await webview.postMessage({type: 'highlights', preferences: readHighlightPreferences((key, fallback) =>
          vscode.workspace.getConfiguration('vscpost').get<boolean>(key, fallback))});}
        const command = parseLibraryAction(message);
        if (command && vscode.workspace.isTrusted) {
          try {
            switch (command.action) {
              case 'open': open(await library.open(command.id)); return;
              case 'reopen': open({draft: await history.open(command.id)}); return;
              case 'saveRecent': {
                const draft = await history.open(command.id);
                await library.save(command.name, draft);
                void webview.postMessage({type: 'recentSaved'});
                break;
              }
              case 'forget': await history.remove(command.id); break;
              case 'retain':
                if (command.enabled && !vscode.workspace.workspaceFile && !vscode.workspace.workspaceFolders?.length) return;
                await history.setRetention(command.enabled); break;
              case 'purge': await history.purge(); break;
              case 'rename': await library.editEntry(command.id, {name: command.name}); onEntryChanged(command.id, command.name); break;
              case 'remove': await library.deleteRequest(command.id); onEntryChanged(command.id); break;
              case 'record': await history.setEnabled(command.enabled); break;
              case 'clear': await history.clear(); break;
            }
            refresh();
          } catch (error) {
            const code = error instanceof Error ? error.message : '';
            const text = code === 'duplicate' ? '该位置已存在同名项目。' : code === 'unavailable' ?
              '草稿不可用，请检查加密存储或重新选择记录。' : '操作失败，请检查记录后重试。';
            void webview.postMessage({type: 'libraryError', text});
          }
        }
        if (message === 'newRequest') await vscode.commands.executeCommand('vscpost.newRequest');
        if (message === 'openCapture') {
          if (openCapture) openCapture();
          else await vscode.commands.executeCommand('vscpost.openCapture');
        }
        if (message === 'toolSettings') await vscode.commands.executeCommand('workbench.action.openSettings', '@id:vscpost.tools.disabled');
        if (message === 'layout') await vscode.commands.executeCommand('workbench.action.openSettings', '@id:workbench.sideBar.location');
      });
      const settings = vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('vscpost.tools')) void webview.postMessage(toolSettings());
        if (event.affectsConfiguration('vscpost.highlights')) void webview.postMessage({type: 'highlights', preferences: readHighlightPreferences((key, fallback) =>
          vscode.workspace.getConfiguration('vscpost').get<boolean>(key, fallback))});
      });
      view.onDidDispose(() => {files.dispose(); subscription.dispose(); settings.dispose(); updates.dispose(); trust.dispose();});
      const resource = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(assets, file));
      const nonce = randomBytes(24).toString('base64');
      webview.html = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
<link rel="stylesheet" href="${resource('sidebar.css')}"><title>VSCPost</title></head><body>
<main>
  <div class="sidebar-top-actions">
    <button class="primary" id="new" type="button" aria-label="新建请求">＋ 新建</button>
    <button id="open-capture" type="button" aria-label="流量捕获">抓包</button>
    <button id="sidebar-settings-toggle" class="icon-btn" type="button" aria-label="更多设置" aria-expanded="false" aria-controls="sidebar-settings-panel" title="更多设置">⚙</button>
  </div>

  <div id="sidebar-settings-panel" class="settings-drawer" hidden>
    <div class="settings-actions">
      <button type="button" id="tool-settings">管理启用工具</button>
      <button type="button" id="layout">活动栏位置设置</button>
    </div>
    <p class="settings-note">如需右侧入口，可将主侧栏位置设为 right。</p>
  </div>

  <div id="sidebar-tabs" class="segmented-tabs" role="tablist" aria-label="侧栏视图">
    <button id="sidebar-tab-history" class="seg-tab" type="button" role="tab" aria-selected="true" aria-controls="history-panel" data-sidebar-tab="history">历史</button>
    <button id="sidebar-tab-tools" class="seg-tab" type="button" role="tab" aria-selected="false" aria-controls="tools-panel" data-sidebar-tab="tools">工具</button>
    <button id="sidebar-tab-files" class="seg-tab" type="button" role="tab" aria-selected="false" aria-controls="file-tools" data-sidebar-tab="files">文件<span id="file-tab-badge" class="seg-badge" hidden></span></button>
  </div>

  <section id="history-panel" class="sidebar-pane" role="tabpanel" aria-labelledby="sidebar-tab-history" aria-label="发送历史">
    <div class="sub-tabs">
      <button id="recent-tab" type="button" aria-pressed="true">最近</button>
      <button id="saved-tab" type="button" aria-pressed="false">已保存</button>
    </div>
    <div class="history-meta-bar">
      <small id="history-summary"></small>
      <button id="record-history" type="button" class="link-btn" hidden></button>
    </div>
    <div id="recent-pane">
      <ol id="history"></ol>
      <div class="history-actions"><button id="preferences" type="button" aria-expanded="false">保留设置</button><button id="clear-history" type="button">清空最近</button></div>
      <div id="retention" class="retention-box" hidden><p id="retention-note"></p><button id="retain" type="button"></button><button id="purge" type="button">清除跨会话副本</button></div>
    </div>
    <div id="saved-pane" hidden>
      <input id="filter" type="search" aria-label="搜索已保存请求" placeholder="搜索请求名或旧集合名">
      <div id="saved-requests"></div>
    </div>
    <p id="history-warning" role="status"></p>
    <p id="library-status" role="status"></p>
  </section>

  <section id="tools-panel" class="sidebar-pane" role="tabpanel" aria-labelledby="sidebar-tab-tools" hidden>
    <div class="chip-grid" id="codec" role="group" aria-label="工具"></div>
    <small id="tool-summary" class="panel-hint">选择工具开始转换</small>
    <p id="report-note" class="panel-hint" hidden>此工具结果仅供查看，不能继续转换。</p>
    <div id="tool-editor" hidden>
      <label>输入<textarea id="input" rows="3" spellcheck="false" placeholder="输入待转换内容…"></textarea></label>
      <label id="repair-option" hidden><input type="checkbox" id="compatible">兼容解码</label>
      <div class="actions" id="operation" role="group" aria-label="操作"></div>
      <div id="tool-result" class="tool-result-block" hidden>
        <div class="result-header"><span id="result-title">结果</span><small id="tool-result-summary">尚无结果</small></div>
        <div id="modes" class="chip-row" role="group" aria-label="字节预览"></div>
        <pre id="output" data-hover-text="true" tabindex="0" aria-label="工具结果" spellcheck="false"></pre>
        <label id="remaining" hidden data-private>未解码部分<textarea id="remainder" readonly rows="2" spellcheck="false"></textarea></label>
        <div class="history-actions"><button type="button" id="copy-preview">复制预览</button><button type="button" id="copy-hex">复制 Hex</button><button type="button" id="chain" aria-controls="targets" aria-expanded="false">继续转换</button></div>
        <div id="targets" class="chip-row" hidden></div>
        <p id="copy-note" role="status"></p>
      </div>
    </div>
    <p id="status" role="status"></p>
    <details id="tool-catalog" class="low-profile-details">
      <summary>插件清单与接入说明</summary>
      <p>在普通文本框输入 <code>0x48656c6c6f</code> 后稍候即可预览 Hello。混合文本请选中编码片段，按 Esc 收起。</p>
      <ul id="plugin-list"></ul>
      <button type="button" id="catalog-tool-settings">管理启用状态</button>
      <details id="plugin-guidance" class="sub-details">
        <summary>如何接入插件</summary>
        <ol>
          <li>在 <code>src/tools</code> 实现 <code>CodecPluginV2</code>。使用严格 TypeScript，不使用 any；公共接口写 JSDoc。</li>
          <li>提供唯一的小写 ID、名称、API 版本 2 和纯函数 convert。声明 operations、binaryOperations、repairs 与 streaming: false。仅可逆工具可提供严格 detect。旧版 transform 仅处理文本。</li>
          <li>手动输入最多 256 KiB，输出最多 768 KiB，悬浮最多 4 KiB。返回 text、bytes、partial 或 error。部分结果标明原文 UTF-16 偏移及未解码起点，错误不回显输入。</li>
          <li>在 builtins.ts 的 BUILTIN_CODECS 注册，并更新设置中的 ID 列表。补齐正常、畸形、超限和误识别测试，运行 npm test，重新构建扩展。</li>
        </ol>
        <p>只接入经审查的内置源码，不加载第三方脚本。工具不得访问网络、文件、凭据、日志或 VS Code API。</p>
      </details>
    </details>
  </section>

  <section id="file-tools" class="sidebar-pane" role="tabpanel" aria-labelledby="sidebar-tab-files" hidden>
    <p class="panel-hint">本地文件上限 100 MiB，结果另存为文件。解码需无空白标准 Base64 或连续 Hex。</p>
    <div class="file-actions">
      <button type="button" id="file-pick" class="primary">选择文件…</button>
      <button type="button" id="file-md5" disabled>计算 MD5</button>
      <button type="button" id="file-cancel" hidden>取消</button>
    </div>
    <div class="file-meta">
      <strong id="file-name">未选择文件</strong>
      <span id="file-size" class="muted"></span>
      <small id="file-summary" class="screen-reader">未选择文件</small>
    </div>
    <div class="file-ops" id="file-operations"></div>
    <progress aria-label="文件读取进度" id="file-progress" value="0" max="1"></progress>
    <p id="file-status" role="status"></p>
    <label id="file-digest" hidden>MD5 摘要<textarea id="file-result" readonly rows="1" spellcheck="false"></textarea></label>
  </section>
</main>
<script nonce="${nonce}" src="${resource('sidebar.js')}"></script></body></html>`;
    }
  });
}
