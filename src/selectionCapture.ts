import * as vscode from 'vscode';
import {isSensitiveText} from './tools/hoverPolicy';
import {Scratchpad} from './scratchpad';
import type {Shelf} from './scratchpadProtocol';

const MAX_CAPTURE_BYTES = 256 * 1024;
const MAX_CAPTURE_COUNT = 50;
const encoder = new TextEncoder();

/** Safe rejection reasons for user-visible selection capture feedback. */
export class CaptureError extends Error {
  constructor(readonly code: 'empty' | 'sensitive' | 'size' | 'count') {super(code);}
}

/** Captures only explicit foreground selections or explicit clipboard commands. */
export class SelectionCapture {
  constructor(private readonly scratchpad: Scratchpad) {}

  /** Save the active text editor's non-empty selections in document order. */
  async fromActiveEditor(shelf: Shelf): Promise<number> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || !editor.selections.length) throw new CaptureError('empty');
    const ranges = editor.selections.filter(selection => !selection.isEmpty)
      .slice().sort((left, right) => left.start.compareTo(right.start));
    if (!ranges.length) throw new CaptureError('empty');
    return this.save(shelf, ranges.map(range => editor.document.getText(range)));
  }

  /** Save one selection from an owned Webview after credential and size checks. */
  async fromWebview(shelf: Shelf, text: string): Promise<number> {return this.save(shelf, [text]);}

  /** Read the clipboard only after the user explicitly invokes this command. */
  async fromClipboard(shelf: Shelf): Promise<number> {
    const text = await vscode.env.clipboard.readText();
    if (!text) throw new CaptureError('empty');
    return this.save(shelf, [text]);
  }

  private async save(shelf: Shelf, texts: readonly string[]): Promise<number> {
    if (texts.length > MAX_CAPTURE_COUNT) throw new CaptureError('count');
    let byteLength = 0;
    for (const text of texts) {
      byteLength += encoder.encode(text).length;
      if (!text || isSensitiveText(text)) throw new CaptureError('sensitive');
      if (byteLength > MAX_CAPTURE_BYTES) throw new CaptureError('size');
    }
    return this.scratchpad.saveSelections(shelf, texts);
  }
}
