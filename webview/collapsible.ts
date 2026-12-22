/** Adds per-view fold controls and session-only disclosure preferences. */
export function installCollapsible(root: HTMLElement, controlId: string, storageKey: string): void {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary';
  const sections = Array.from(root.querySelectorAll<HTMLDetailsElement>('details[data-collapsible]'));
  const stateKey = `vscpost.fold.${storageKey}`;
  let saved: Record<string, boolean> = {};
  try {
    const parsed: unknown = JSON.parse(sessionStorage.getItem(stateKey) ?? '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const key of Reflect.ownKeys(parsed)) {
        if (typeof key !== 'string') continue;
        const open: unknown = Reflect.get(parsed, key);
        if (typeof open === 'boolean') saved[key] = open;
      }
    }
  } catch {saved = {};}
  for (const section of sections) {
    if (!section.id) continue;
    if (section.id in saved) section.open = saved[section.id];
    section.addEventListener('toggle', () => {
      if (!section.id) return;
      saved[section.id] = section.open;
      try {sessionStorage.setItem(stateKey, JSON.stringify(saved));} catch { /* Session storage can be unavailable in managed hosts. */ }
      update();
    });
  }
  const host = document.getElementById(controlId);
  if (!host) return;
  host.replaceChildren(button);
  function update(): void {
    const allOpen = sections.length > 0 && sections.every(section => section.open);
    button.textContent = allOpen ? '全部折叠' : '全部展开';
    button.setAttribute('aria-label', button.textContent);
  }
  button.addEventListener('click', () => {
    const open = !sections.every(section => section.open);
    for (const section of sections) section.open = open;
    update();
  });
  update();
}
