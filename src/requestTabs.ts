import * as vscode from 'vscode';
import type {RequestDraft} from './protocol';
import type {SavedRequest} from './requestLibrary';

/** History copies deliberately have no saved ID and can never update the source. */
export type TabSeed = SavedRequest | {draft: RequestDraft; name?: undefined; id?: undefined};

/** Owns independent request tabs and the new-request command. */
export function registerRequestTabs(create: (title: string, saved?: TabSeed) => vscode.WebviewPanel) {
  const panels = new Set<vscode.WebviewPanel>();
  let sequence = 0;
  function open(saved?: TabSeed): void {
    const panel = create(saved?.name ? `VSCPost ${saved.name}` : `VSCPost 请求 ${++sequence}`, saved);
    panels.add(panel);
    panel.onDidDispose(() => panels.delete(panel));
  }
  function saveActive(): void {
    const panel = [...panels].find(candidate => candidate.active);
    if (panel) void panel.webview.postMessage({type: 'saveRequest'});
  }
  const command = vscode.commands.registerCommand('vscpost.newRequest', () => open());
  return {open, saveActive, dispose() {command.dispose(); for (const panel of panels) panel.dispose();}};
}
