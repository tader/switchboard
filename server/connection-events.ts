/** In-flight work must stop when its connection or providing plugin changes. */
type Listener = (connectionId?: string) => void;
const listeners = new Set<Listener>();
export function onConnectionChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function connectionChanged(id?: string) {
  for (const listener of listeners) listener(id);
}

const catalogueListeners = new Set<() => void>();
export function onConnectionCatalogueChange(listener: () => void) {
  catalogueListeners.add(listener);
  return () => { catalogueListeners.delete(listener); };
}
export function connectionCatalogueChanged() {
  for (const listener of catalogueListeners) listener();
}

const credentialListeners = new Set<(id: string, changed: boolean) => void>();
export function onCredentialsChange(listener: (id: string, changed: boolean) => void) { credentialListeners.add(listener); return () => { credentialListeners.delete(listener); }; }
/** Replacement still interrupts protocol sessions even when it preserves the same value. */
export function credentialsChanged(id: string, changed = true) { for (const listener of credentialListeners) listener(id, changed); }
