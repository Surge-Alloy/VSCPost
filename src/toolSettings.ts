import * as vscode from 'vscode';
import {isToolPreferences, type ToolPreferences} from './tools/hoverPolicy';

/** Reads application preferences only; a workspace cannot opt a user into inspecting values. */
export function toolSettings(): ToolPreferences {
  const config = vscode.workspace.getConfiguration('vscpost.tools');
  const candidate = {enabled: config.get<unknown>('hover.enabled'), delayMs: config.get<unknown>('hover.delayMs'), disabledTools: config.get<unknown>('disabled')};
  return isToolPreferences(candidate) ? candidate : {enabled: false, delayMs: 400, disabledTools: ['base64', 'url', 'hex', 'radix', 'morse', 'rc4', 'md5']};
}
