/** Authentication metadata that may cross the Webview boundary and be saved in a draft. */
export type AuthSpec = {kind: 'basic'; ref: string; user: string} | {kind: 'bearer'; ref: string} |
  {kind: 'apiKey'; ref: string; key: string; placement: 'header' | 'query'};

/** Identifiers used for credential aliases and variable names. */
export function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(value);
}

/** Projects input onto the supported reference-only credential shapes. */
export function parseAuth(value: unknown): AuthSpec | undefined {
  if (!value || typeof value !== 'object' || !('kind' in value) || !('ref' in value) || !isIdentifier(value.ref)) return;
  const ref = value.ref;
  if (value.kind === 'bearer') return {kind: 'bearer', ref};
  if (value.kind === 'basic' && 'user' in value && typeof value.user === 'string' && value.user.length > 0 &&
    value.user.length <= 256 && !/[:\x00-\x1f\x7f]/.test(value.user)) return {kind: 'basic', ref, user: value.user};
  if (value.kind === 'apiKey' && 'key' in value && isIdentifier(value.key) && 'placement' in value &&
    (value.placement === 'header' || value.placement === 'query')) return {kind: 'apiKey', ref, key: value.key, placement: value.placement};
}

/** Produces a shareable HTTP fragment from metadata alone, without resolving a credential. */
export function maskedAuthFragment(auth: AuthSpec): string {
  switch (auth.kind) {
    case 'basic': return 'Authorization: Basic <redacted>';
    case 'bearer': return 'Authorization: Bearer <redacted>';
    case 'apiKey': return auth.placement === 'header' ? `${auth.key}: <redacted>` : `${auth.key}=<redacted>`;
  }
}
