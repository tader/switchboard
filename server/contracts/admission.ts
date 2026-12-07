import { HttpError } from '../http.ts';

const calls = new Map<string, number>();
const uploads = new Map<string, number>();
const fenced = new Set<string>();
const uploadIdleMs = 30 * 60_000;

function unavailable(id: string) {
  return Object.assign(new HttpError(409, `Contract binding for ${id} is busy. Retry after active calls or upload sessions finish.`),
    { code: 'contract_binding_busy' });
}

// Older providers cannot enumerate sessions. Retain the binding for a full
// idle lifetime after the last upload interaction, including a lost reply.
export function retainUploadBinding(id: string) {
  uploads.set(id, Date.now() + uploadIdleMs);
}

export function admitContract(id: string) {
  if (fenced.has(id)) throw unavailable(id);
  calls.set(id, (calls.get(id) ?? 0) + 1);
  return () => {
    const remaining = calls.get(id)! - 1;
    if (remaining) calls.set(id, remaining);
    else calls.delete(id);
  };
}

export async function fenceContracts<T>(ids: Iterable<string>, fn: () => Promise<T>): Promise<T> {
  const newlyFenced = [...ids].filter(id => !fenced.has(id));
  for (const id of newlyFenced) {
    if (calls.has(id) || (uploads.get(id) ?? 0) > Date.now()) throw unavailable(id);
    uploads.delete(id);
  }
  for (const id of newlyFenced) fenced.add(id);
  try { return await fn(); }
  finally { for (const id of newlyFenced) fenced.delete(id); }
}
