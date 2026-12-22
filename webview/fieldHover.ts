import './fieldHover.css';
import {canInspect, textCandidate, type ToolPreferences} from '../src/tools/hoverPolicy';
import {CODEC_REGISTRY} from '../src/tools/registry';

type TextBox = HTMLInputElement | HTMLTextAreaElement;

function isTextBox(target: EventTarget | null): target is TextBox {
  return target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLInputElement && ['text', 'search', 'url'].includes(target.type));
}

function isReadOnlyText(target: HTMLElement): boolean {return target.dataset.hoverText === 'true';}

/** One delegated, local-only preview per Webview, including dynamically created controls. */
export class FieldHover {
  private prefs: ToolPreferences = {enabled: false, delayMs: 400, disabledTools: []};
  private readonly names = new WeakMap<TextBox, HTMLInputElement>();
  private readonly responses = new WeakMap<HTMLElement, () => readonly [string, string]>();
  private readonly tip = document.createElement('div');
  private active?: HTMLElement;
  private composing?: EventTarget;
  private timer?: number;

  /** Enables ordinary inputs by default. Credential panels and password controls are excluded. */
  constructor() {
    this.tip.id = 'decode-tip';
    this.tip.hidden = true;
    this.tip.setAttribute('role', 'tooltip');
    document.body.append(this.tip);
    const cancel = () => this.dismiss();
    window.addEventListener('scroll', cancel, true);
    window.addEventListener('resize', cancel);
    window.addEventListener('blur', cancel);
    document.addEventListener('visibilitychange', cancel);
    document.addEventListener('toggle', cancel, true);
    document.addEventListener('keydown', event => {if (event.key === 'Escape') cancel();});
    document.addEventListener('pointerenter', event => this.schedule(event.target, true), true);
    document.addEventListener('focus', event => this.schedule(event.target), true);
    for (const type of ['pointerleave', 'blur']) {
      document.addEventListener(type, event => {
        if (event.target === this.active) cancel();
        if (type === 'blur' && event.target === this.composing) this.composing = undefined;
      }, true);
    }
    document.addEventListener('compositionstart', event => {
      this.composing = event.target ?? undefined;
      cancel();
    }, true);
    document.addEventListener('compositionend', event => {
      this.composing = undefined;
      this.schedule(event.target);
    }, true);
    document.addEventListener('input', event => {
      cancel();
      if (!(event instanceof InputEvent && event.isComposing)) this.schedule(event.target);
    }, true);
    document.addEventListener('selectionchange', event => {
      const field = event.target === document ? document.activeElement : event.target;
      if (isTextBox(field) && field === document.activeElement) this.schedule(field);
    }, true);
    // Dynamic rows can disappear without a blur (e.g. a sidebar refresh).
    new MutationObserver(() => {
      if (this.active && (!this.active.isConnected || this.active.closest('[hidden], [disabled], [data-private]'))) cancel();
    }).observe(document.body, {childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'disabled', 'data-private']});
  }

  /** Associates row controls for sensitivity checks, not for form validity. */
  pair(name: HTMLInputElement, value?: TextBox): void {
    this.names.set(name, name);
    if (value) this.names.set(value, name);
  }

  /** Registers a structured response token without weakening its name requirement. */
  bind(target: HTMLElement, read: () => readonly [string, string]): void {
    this.responses.set(target, read);
  }

  /** Applies user settings immediately, including to an already visible preview. */
  configure(prefs: ToolPreferences): void {this.dismiss(); this.prefs = prefs;}

  /** Cancels pending work and removes only the description owned by this component. */
  dismiss(): void {
    window.clearTimeout(this.timer);
    const descriptions = this.active?.getAttribute('aria-describedby');
    if (this.active && descriptions) {
      const rest = descriptions.split(/\s+/).filter(id => id !== this.tip.id).join(' ');
      if (rest) this.active.setAttribute('aria-describedby', rest);
      else this.active.removeAttribute('aria-describedby');
    }
    this.active = undefined;
    this.tip.hidden = true;
    this.tip.replaceChildren();
  }

  private visible(target: HTMLElement): boolean {
    return target.isConnected && !document.hidden && !target.closest('[hidden], #auth-panel, [data-private]') &&
      !target.matches(':disabled, [autocomplete*="password"]') && target.getClientRects().length > 0;
  }

  private schedule(target: EventTarget | null, pointer = false): void {
    if (!(target instanceof HTMLElement) || (!isTextBox(target) && !isReadOnlyText(target) && !this.responses.has(target))) return;
    this.dismiss();
    // Avoid forcing layout on each keystroke. Check visibility once, after the dwell.
    if (!this.prefs.enabled || target === this.composing || target.closest('#auth-panel, [data-private]')) return;
    this.active = target;
    this.timer = window.setTimeout(() => {
      if (this.active !== target || !this.visible(target)) return;
      const candidate = this.read(target, pointer);
      if (candidate) this.show(target, candidate);
    }, this.prefs.delayMs);
  }

  private read(target: HTMLElement, pointer: boolean): string | undefined {
    if (!isTextBox(target)) {
      const field = this.responses.get(target)?.();
      if (field) return canInspect(field[0], field[1]) ? field[1] : undefined;
      return isReadOnlyText(target) ? textCandidate({kind: 'plain'}, target.textContent ?? '') : undefined;
    }
    const key = this.names.get(target);
    const start = target.selectionStart;
    const end = target.selectionEnd;
    const useRange = start !== null && end !== null && target === document.activeElement && (!pointer || start !== end);
    return textCandidate(key ? {kind: 'pair', key: key.value} : {kind: 'plain'}, target.value,
      useRange ? [start, end] : undefined);
  }

  private show(target: HTMLElement, candidate: string): void {
    const matches = CODEC_REGISTRY.detect(candidate, new Set(this.prefs.disabledTools));
    if (!matches.length) return;
    for (const match of matches) {
      const label = document.createElement('strong');
      label.textContent = `可能是 ${match.label}${match.truncated ? '（预览已截断）' : ''}`;
      const preview = document.createElement('pre');
      preview.textContent = match.preview;
      this.tip.append(label, preview);
    }
    const rect = target.getBoundingClientRect();
    this.tip.hidden = false;
    this.tip.style.left = `${Math.max(4, Math.min(rect.left, window.innerWidth - this.tip.offsetWidth - 4))}px`;
    const above = rect.top - this.tip.offsetHeight - 4;
    const below = rect.bottom + 4;
    const lastTop = window.innerHeight - this.tip.offsetHeight - 4;
    this.tip.style.top = `${Math.max(4, Math.min(lastTop, below <= lastTop ? below : above))}px`;
    target.setAttribute('aria-describedby', [target.getAttribute('aria-describedby'), this.tip.id].filter(Boolean).join(' '));
  }
}
