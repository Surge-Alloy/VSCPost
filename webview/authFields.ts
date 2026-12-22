import {maskedAuthFragment, parseAuth, type AuthSpec} from '../src/authSpec';

function control<K extends keyof HTMLElementTagNameMap>(tag: K, id: string): HTMLElementTagNameMap[K] {
  const node = document.getElementsByTagName(tag).namedItem(id);
  if (!node) throw new Error('Missing auth control');
  return node;
}

/** Manages editable metadata. Secret values are entered in a native host prompt. */
export function authFields() {
  const environment = control('select', 'environment');
  const scheme = control('select', 'auth-kind');
  const ref = control('input', 'auth-ref');
  const user = control('input', 'auth-user');
  const key = control('input', 'auth-key');
  const placement = control('select', 'auth-place');
  let names: readonly string[] = [];
  function options(selected: string): void {
    environment.replaceChildren(new Option('无环境', ''), ...names.map(name => new Option(name, name)));
    if (selected && !names.includes(selected)) environment.add(new Option(`${selected}（配置缺失）`, selected));
    environment.value = selected;
  }
  const metadata = () => parseAuth({kind: scheme.value, ref: ref.value.trim(), user: user.value,
    key: key.value.trim(), placement: placement.value});
  function sync(): void {
    const auth = metadata();
    control('pre', 'auth-preview').textContent = auth ? maskedAuthFragment(auth) : '';
    control('button', 'copy-auth').disabled = !auth;
    control('div', 'credential-fields').hidden = !scheme.value;
    control('label', 'basic-fields').hidden = scheme.value !== 'basic';
    control('div', 'api-fields').hidden = scheme.value !== 'apiKey';
    control('p', 'credential-status').textContent = '';
  }
  scheme.onchange = sync;
  for (const field of [ref, user, key, placement]) field.oninput = sync;
  return {
    read() {
      const auth = metadata();
      if (scheme.value && !auth) throw new Error('auth');
      return {auth, environment: environment.value || undefined};
    },
    restore(name?: string, auth?: AuthSpec) {
      options(name ?? ''); scheme.value = auth?.kind ?? ''; ref.value = auth?.ref ?? 'default';
      user.value = auth?.kind === 'basic' ? auth.user : '';
      key.value = auth?.kind === 'apiKey' ? auth.key : 'X-API-Key';
      placement.value = auth?.kind === 'apiKey' ? auth.placement : 'header'; sync();
    },
    updateNames(values: readonly string[]) {names = values; options(environment.value);}
  };
}
