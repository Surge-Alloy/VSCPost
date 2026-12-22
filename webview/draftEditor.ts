import {parseDraft, type RequestDraft} from '../src/protocol';
import {requestUrl} from '../src/query';
import type {editPairs} from './fieldViews';
import type {bodyEditor} from './bodyEditor';
import type {authFields} from './authFields';

/** Reads independent controls without rewriting the URL or rebuilding rows during input. */
export function draftEditor(url: HTMLInputElement, method: HTMLSelectElement, custom: HTMLInputElement,
    query: ReturnType<typeof editPairs>, headers: ReturnType<typeof editPairs>, body: ReturnType<typeof bodyEditor>,
    auth: ReturnType<typeof authFields>, syncMethod: () => void, refresh: () => void) {
  let composing = false;
  url.form?.addEventListener('compositionstart', () => {composing = true; refresh();});
  url.form?.addEventListener('compositionend', () => {composing = false; refresh();});

  function read(): RequestDraft | undefined {
    if (composing || !url.value.trim()) return;
    try {
      // The v2 snapshot owns the complete query. Never assign the composed URL back to the tab.
      const address = requestUrl({url: url.value.trim(), query: query.read()});
      return parseDraft({...auth.read(), version: 2, method: method.value || custom.value.trim(), url: address,
        query: [], headers: headers.read(), ...body.read()});
    } catch {return;}
  }

  function restore(draft: RequestDraft): void {
    url.value = draft.url;
    // V1 may contain separate rows. V2 has already folded them into the URL.
    query.restore(draft.query);
    method.value = draft.method;
    custom.value = method.value ? '' : draft.method;
    syncMethod();
    auth.restore(draft.environment, draft.auth);
    headers.restore(draft.headers);
    body.restore(draft.body, draft.payload);
  }
  return {read, restore, blocked: () => composing};
}
