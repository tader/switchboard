import { AsyncLocalStorage } from 'node:async_hooks';
import { randomId } from './crypto.ts';
import { one, run } from './db.ts';
import { HttpError } from './http.ts';

export const PEER_PROTOCOL = 3;
export const PEER_MAX_MESSAGE = 2 * 1024 * 1024;
export const PEER_OPERATIONS = new Set(['call', 'mcp', 'openapi', 'websocket', 'credentials', 'contracts']);
export const MAX_PEER_HOPS = 8;
export interface PeerRoute { path: string[]; deadline: number }
export const peerRoute = new AsyncLocalStorage<PeerRoute>();
export function instanceId(): string {
  let id = one('SELECT value FROM instance_settings WHERE key = ?', 'instance-id')?.value;
  if (!id) { id = randomId('instance'); run('INSERT INTO instance_settings (key, value) VALUES (?, ?)', 'instance-id', id); }
  return id;
}
export function acceptRoute(path: unknown, deadline: unknown): PeerRoute {
  if (!Array.isArray(path) || path.length < 1 || path.length > MAX_PEER_HOPS || path.some(id => typeof id !== 'string' || !id || id.length > 100) || new Set(path).size !== path.length || path.includes(instanceId())) {
    throw new HttpError(508, 'Peer route contains a loop or exceeds eight hops');
  }
  if (typeof deadline !== 'number' || !Number.isFinite(deadline) || deadline <= Date.now()) throw new HttpError(504, 'Peer request deadline expired');
  return { path, deadline: Math.min(deadline, Date.now() + 120_000) };
}
export function forwardingRoute(timeoutMs: number): PeerRoute {
  const previous = peerRoute.getStore();
  const path = [...(previous?.path ?? []), instanceId()];
  if (path.length > MAX_PEER_HOPS || new Set(path).size !== path.length) throw new HttpError(508, 'Peer route contains a loop or exceeds eight hops');
  return { path, deadline: Math.min(previous?.deadline ?? Infinity, Date.now() + Math.min(Math.max(timeoutMs, 1), 120_000)) };
}

export const OWNER_FOLDER_GRANTS_FEATURE = 'contracts.filesystem.owner-grants.v1';
export const FILESYSTEM_PEER_FEATURE = 'contracts.filesystem.v1';
export function contractPeerOperation(payload: any, features: readonly string[]): string | undefined {
  const action = payload?.action;
  const call = action === 'call';
  const describe = action === 'describe';
  const authorize = action === 'authorize';
  const operation = call ? payload.input?.operation : payload?.operation;
  if ((call && payload.operation !== undefined) || (!call && payload?.input !== undefined) ||
      (!(call || describe || authorize) && operation !== undefined) ||
      ((call || authorize || operation !== undefined) && (typeof operation !== 'string' || !operation)))
    throw new HttpError(400, 'invalid_request');
  if (operation?.startsWith('filesystem.') && !features.includes(FILESYSTEM_PEER_FEATURE))
    throw new HttpError(501, 'contract_peer_upgrade_required');
  return operation;
}
export const CONTRACT_PEER_FEATURE = 'contracts.v1';
export const CONTRACT_BINDINGS_FEATURE = 'contracts.bindings.v1';
export const HTTP_TRANSPORT_FEATURE = 'http.transport-policy.v1';
export function peerFeatures(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 32 || value.some(x => typeof x !== 'string' || !x || x.length > 100)) throw Error('Invalid peer features');
  return [...new Set(value)] as string[];
}
