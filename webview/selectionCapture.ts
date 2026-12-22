import type {Shelf} from '../src/scratchpadProtocol';

type Capture = (shelf: Shelf, text: string) => void;
type TextControl = HTMLInputElement | HTMLTextAreaElement;

function isTextControl(element: Element | null): element is TextControl {
  return element instanceof HTMLTextAreaElement ||
    (element instanceof HTMLInputElement && ['text', 'search', 'url'].includes(element.type));
}

/** Read the current Webview selection without visiting another control or document. */
export function selectedText(): string | undefined {
  const active = document.activeElement;
  if (active?.closest('#auth-panel, [data-private]')) return;
  if (active instanceof HTMLInputElement && active.type === 'password') return;
  if (isTextControl(active)) {
    const {selectionStart, selectionEnd} = active;
    if (selectionStart === null || selectionEnd === null || selectionStart === selectionEnd) return;
    return active.value.slice(selectionStart, selectionEnd);
  }
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return;
  const anchor = selection.anchorNode instanceof Element ? selection.anchorNode : selection.anchorNode?.parentElement;
  if (anchor?.closest('#auth-panel, [data-private], [aria-hidden="true"]')) return;
  return selection.toString();
}

/** Installs local key chords without reading or modifying the system clipboard. */
export function installSelectionCapture(capture: Capture): void {
  let armed = false;
  let timer = 0;
  document.addEventListener('keydown', event => {
    const modifier = event.ctrlKey || event.metaKey;
    if (armed) {
      armed = false;
      window.clearTimeout(timer);
      if (event.key.toLowerCase() === 'g' && modifier && !event.altKey) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const text = selectedText();
        if (text) capture(event.shiftKey ? 'workspace' : 'session', text);
      }
      return;
    }
    if (modifier && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'k') {
      armed = true;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {armed = false;}, 1200);
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
}

