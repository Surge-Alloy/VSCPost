import type {ErrorCode} from './protocol';

/** Carries a display-safe failure code across the request pipeline. */
export class RequestError extends Error {
  constructor(readonly code: ErrorCode, readonly receivedStatus?: number) { super(code); }
}
