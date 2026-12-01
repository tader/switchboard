import { AsyncLocalStorage } from 'node:async_hooks';
import { HttpError } from './http.ts';

/** Set by the dedicated listener, never by HTTP forwarding headers. */
export interface PublicOrigin {
  url: string;
  generation: string;
  mode: 'instant' | 'stable';
  signal: AbortSignal;
}
export const requestOrigin = new AsyncLocalStorage<PublicOrigin>();
export function assertOriginActive() {
  if (requestOrigin.getStore()?.signal.aborted) throw new HttpError(410, 'Public sharing generation retired');
}
export function originKey(): string {
  const origin = requestOrigin.getStore();
  return origin ? `${origin.url}#${origin.generation}` : 'local';
}
