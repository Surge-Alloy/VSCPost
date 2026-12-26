import './sidebar.css';
import {FieldHover} from './fieldHover';
import {bindLibrary} from './libraryView';
import type {LibraryAction} from '../src/libraryProtocol';
import {CODEC_REGISTRY} from '../src/tools/registry';
import {isToolPreferences, type ToolPreferences} from '../src/tools/hoverPolicy';
import {bindTools} from './toolView';
import {bindFileTools} from './fileToolView';
import type {FileToolClientMessage} from '../src/fileToolProtocol';
import type {SelectionCaptureMessage} from '../src/scratchpadProtocol';
import {installSelectionCapture} from './selectionCapture';
import {DEFAULT_HIGHLIGHT_PREFERENCES, isHighlightPreferences, type HighlightPreferences} from '../src/highlight';
import {createTabs} from './tabs';

type SidebarTabKey = 'history' | 'tools' | 'files';

declare function acquireVsCodeApi(): {postMessage(message: 'newRequest' | 'openCapture' | 'layout' | 'toolSettings' | 'ready' | LibraryAction | FileToolClientMessage | SelectionCaptureMessage): void};
const host = acquireVsCodeApi();
const hover = new FieldHover();
const receiveLibrary = bindLibrary(message => host.postMessage(message));

function control<Key extends keyof HTMLElementTagNameMap>(tag: Key, id: string): HTMLElementTagNameMap[Key] {
  const element = document.getElementsByTagName(tag).namedItem(id);
  if (!element) throw new Error(`Missing sidebar control #${id}`);
  return element;
}

createTabs<SidebarTabKey>(
  control('div', 'sidebar-tabs'),
  [
    {key: 'history', tab: control('button', 'sidebar-tab-history'), panel: control('section', 'history-panel')},
    {key: 'tools', tab: control('button', 'sidebar-tab-tools'), panel: control('section', 'tools-panel')},
    {key: 'files', tab: control('button', 'sidebar-tab-files'), panel: control('section', 'file-tools')},
  ],
  'history',
  () => hover.dismiss(),
);

const settingsToggle = control('button', 'sidebar-settings-toggle');
const settingsPanel = control('div', 'sidebar-settings-panel');

function setSettingsOpen(open: boolean): void {
  settingsPanel.hidden = !open;
  settingsToggle.setAttribute('aria-expanded', String(open));
}

settingsToggle.onclick = () => setSettingsOpen(settingsPanel.hidden);
settingsPanel.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    event.preventDefault();
    setSettingsOpen(false);
    settingsToggle.focus();
  }
});

const configureTools = bindTools(CODEC_REGISTRY);
let currentTools: ToolPreferences | undefined;
let currentHighlights: HighlightPreferences = DEFAULT_HIGHLIGHT_PREFERENCES;

window.addEventListener('message', (event: MessageEvent<unknown>) => {
  const message = event.data;
  if (isToolPreferences(message)) {
    hover.configure(message);
    currentTools = message;
    configureTools(currentTools, currentHighlights);
    return;
  }
  if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'highlights' &&
      'preferences' in message && isHighlightPreferences(message.preferences)) {
    currentHighlights = message.preferences;
    if (currentTools) configureTools(currentTools, currentHighlights);
    return;
  }
  receiveLibrary(message);
});

control('button', 'new').onclick = () => host.postMessage('newRequest');
control('button', 'open-capture').onclick = () => host.postMessage('openCapture');
control('button', 'tool-settings').onclick = () => host.postMessage('toolSettings');
control('button', 'catalog-tool-settings').onclick = () => host.postMessage('toolSettings');
control('button', 'layout').onclick = () => host.postMessage('layout');
installSelectionCapture((shelf, text) => host.postMessage({type: 'captureSelection', shelf, text}));
host.postMessage('ready');
// Keep independent file controls outside the library startup path.
bindFileTools(host);
