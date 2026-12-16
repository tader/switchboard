import { api, hasEvidence, sessionScope, subscribeScope } from './api';

type Recovery = { connection?: string; independent: boolean };
let landing: { handle: string | null; result?: Promise<Recovery | null> } | undefined;

export function stripReturn() {
  const url = new URL(location.href);
  if (url.pathname !== '/connections' || !url.searchParams.has('error')) return;
  landing = { handle: new URLSearchParams(url.hash.slice(1)).get('recovery') };
  url.hash = '';
  for (const key of ['error', 'reconnect', 'connected', 'reconnected']) url.searchParams.delete(key);
  history.replaceState(history.state, '', url);
}

let session = sessionScope();
subscribeScope(() => {
  if (session !== sessionScope()) landing = undefined;
  session = sessionScope();
});

// StrictMode may mount twice. Both effects observe the same redemption.
export function recover() {
  if (!landing) return;
  const { handle } = landing;
  const scope = sessionScope();
  return (landing.result ??= handle
    ? api<Recovery | null>('/connect/recovery', { body: { handle }, cache: 'no-store', signal: AbortSignal.timeout(6000) })
        .then((value) => (scope === sessionScope() && value && hasEvidence(value) ? value : null))
        .catch(() => null)
    : Promise.resolve(null));
}
export function hasReturn() {
  return !!landing;
}
export function finishReturn() {
  landing = undefined;
}
