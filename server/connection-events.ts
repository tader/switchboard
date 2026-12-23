/** In-flight work must stop when its connection or providing plugin changes. */
type Listener = (connectionId?: string, reason?: 'provider-health') => void;
const listeners = new Set<Listener>();
export function onConnectionChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function connectionChanged(id?: string, reason?: 'provider-health') {
  for (const listener of listeners) listener(id, reason);
}

const credentialListeners = new Set<(id: string, changed: boolean) => void>();
export function onCredentialsChange(listener: (id: string, changed: boolean) => void) { credentialListeners.add(listener); return () => { credentialListeners.delete(listener); }; }
/** Replacement still interrupts protocol sessions even when it preserves the same value. */
export function credentialsChanged(id: string, changed = true) { for (const listener of credentialListeners) listener(id, changed); }

/** Publish status changes without cancelling in-flight requests on the connection. */
const healthListeners = new Set<() => void>();
export function onConnectionHealthChange(listener: () => void) {
  healthListeners.add(listener);
  return () => { healthListeners.delete(listener); };
}
let pendingHealthChange = false;
export function connectionHealthChanged() {
  if (pendingHealthChange || !healthListeners.size) return;
  // Let the triggering peer request send its result before advertising the new status.
  pendingHealthChange = true;
  setImmediate(() => {
    pendingHealthChange = false;
    for (const listener of healthListeners) listener();
  });
}
