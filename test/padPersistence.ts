import * as vscode from 'vscode';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {verifyHistory} from './historyHost';
import {verifyScratchpad} from './scratchpadHost';

/** Test-only activation in an isolated, disk-backed development profile. */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const phase = process.env.VSCPOST_PAD_PHASE;
  const profile = process.env.VSCPOST_TEST_PROFILE;
  if (!profile || (phase !== 'first' && phase !== 'reopen' && phase !== 'deleted')) return;
  let result = 'passed';
  try {
    const port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0];
    if (process.env.VSCPOST_HISTORY_TEST === '1') await verifyHistory(port, phase);
    else await verifyScratchpad(port, phase);
  } catch (error) {result = error instanceof Error ? error.message : 'host test failed';}
  await writeFile(join(context.extensionPath, `${phase}.txt`), result);
  await vscode.commands.executeCommand('workbench.action.quit');
}
