/** Accessible horizontal tablist controller with roving tabindex and keyboard navigation. */
export interface TabController<Key extends string> {
  /** Returns the currently active tab key. */
  active(): Key;
  /** Activates a tab and optionally moves keyboard focus to its button. */
  select(key: Key, moveFocus?: boolean): void;
  /** Shows or hides a tab button; switches to an available tab if the active tab is hidden. */
  setVisible(key: Key, visible: boolean): void;
  /** Enables or disables a tab button; switches to an available tab if the active tab is disabled. */
  setDisabled(key: Key, disabled: boolean): void;
}

/** Configuration for one tab button and its controlled panel. */
export interface TabDefinition<Key extends string> {
  readonly key: Key;
  readonly tab: HTMLButtonElement;
  readonly panel: HTMLElement;
}

/**
 * Wires a WAI-ARIA tablist (`role="tablist"`, `role="tab"`, `role="tabpanel"`) with
 * ArrowLeft/ArrowRight/Home/End/Enter/Space keyboard navigation.
 */
export function createTabs<Key extends string>(
  tablist: HTMLElement,
  definitions: readonly TabDefinition<Key>[],
  initial: Key,
  onChange?: (key: Key) => void,
): TabController<Key> {
  const byKey = new Map<Key, TabDefinition<Key>>();
  for (const def of definitions) {
    byKey.set(def.key, def);
    def.tab.setAttribute('role', 'tab');
    def.panel.setAttribute('role', 'tabpanel');
    if (def.panel.id) def.tab.setAttribute('aria-controls', def.panel.id);
    if (def.tab.id) def.panel.setAttribute('aria-labelledby', def.tab.id);
  }

  let current: Key = initial;

  const isNavigable = (def: TabDefinition<Key>): boolean => !def.tab.hidden && !def.tab.disabled;

  function apply(next: Key, moveFocus: boolean, notify: boolean): void {
    const target = byKey.get(next);
    if (!target || target.tab.disabled) return;
    const changed = current !== next;
    current = next;
    for (const def of definitions) {
      const selected = def.key === current && !def.tab.hidden;
      def.tab.setAttribute('aria-selected', selected ? 'true' : 'false');
      def.tab.tabIndex = selected ? 0 : -1;
      def.panel.hidden = !selected;
    }
    if (moveFocus) target.tab.focus();
    if (notify && changed) onChange?.(current);
  }

  function ensureValidActive(): void {
    const activeDef = byKey.get(current);
    if (activeDef && isNavigable(activeDef)) {
      apply(current, false, false);
      return;
    }
    const fallback = definitions.find(isNavigable);
    if (fallback) {
      apply(fallback.key, false, true);
      return;
    }
    for (const def of definitions) {
      def.tab.setAttribute('aria-selected', 'false');
      def.tab.tabIndex = -1;
      def.panel.hidden = true;
    }
  }

  for (const def of definitions) {
    def.tab.addEventListener('click', () => {
      if (isNavigable(def)) apply(def.key, false, true);
    });
  }

  tablist.addEventListener('keydown', event => {
    const target = event.target;
    if (!(target instanceof HTMLButtonElement)) return;
    const visibleTabs = definitions.filter(isNavigable);
    if (!visibleTabs.length) return;
    const index = visibleTabs.findIndex(def => def.tab === target);
    if (index < 0) return;

    let nextIndex: number | undefined;
    switch (event.key) {
      case 'ArrowRight':
        nextIndex = (index + 1) % visibleTabs.length;
        break;
      case 'ArrowLeft':
        nextIndex = (index - 1 + visibleTabs.length) % visibleTabs.length;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = visibleTabs.length - 1;
        break;
      case 'Enter':
      case ' ':
        event.preventDefault();
        apply(visibleTabs[index].key, false, true);
        return;
      default:
        return;
    }
    event.preventDefault();
    apply(visibleTabs[nextIndex].key, true, true);
  });

  apply(initial, false, false);

  return {
    active: () => current,
    select(key: Key, moveFocus = false): void {
      apply(key, moveFocus, true);
    },
    setVisible(key: Key, visible: boolean): void {
      const def = byKey.get(key);
      if (!def) return;
      def.tab.hidden = !visible;
      if (!visible) def.panel.hidden = true;
      ensureValidActive();
    },
    setDisabled(key: Key, disabled: boolean): void {
      const def = byKey.get(key);
      if (!def) return;
      def.tab.disabled = disabled;
      ensureValidActive();
    },
  };
}
