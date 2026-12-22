import {createHash, randomUUID} from 'node:crypto';
import type {SecretStorage} from 'vscode';
import type {WorkspaceIndex} from './workspaceStore';
import type {AuthSpec} from './authSpec';

/** Isolates credential aliases by workspace, environment, scheme and destination origin. */
export class CredentialVault {
  private scope?: Promise<string>;

  constructor(private readonly state: WorkspaceIndex, private readonly secrets: Pick<SecretStorage, 'get' | 'store' | 'delete'>) {}

  /** Derives a private storage key. Concurrent first-time callers share the same workspace ID. */
  async key(origin: string, environment: string | undefined, auth: AuthSpec): Promise<string> {
    this.scope ??= this.workspaceId().catch(error => {this.scope = undefined; throw error;});
    const tuple = [await this.scope, environment ?? '', origin, auth.kind, auth.ref];
    return `vscpost.auth.${createHash('sha256').update(JSON.stringify(tuple)).digest('hex')}`;
  }

  /** Retrieves a credential only for a previously derived key. */
  get(key: string): PromiseLike<string | undefined> {return this.secrets.get(key);}

  /** Sets or removes a credential following an explicit user action. */
  update(key: string, value?: string): PromiseLike<void> {
    return value === undefined ? this.secrets.delete(key) : this.secrets.store(key, value);
  }

  private async workspaceId(): Promise<string> {
    const key = 'vscpost.credentialScope.v1';
    const existing = this.state.get(key);
    if (typeof existing === 'string' && /^[0-9a-f-]{36}$/.test(existing)) return existing;
    const scope = randomUUID();
    await this.state.update(key, scope);
    return scope;
  }
}
