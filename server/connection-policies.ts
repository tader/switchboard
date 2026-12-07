import { all, db, one, run } from './db.ts';
import { decrypt, encrypt, randomToken } from './crypto.ts';
import { badRequest, HttpError, notFound } from './http.ts';
import { plugins } from './plugins/manager.ts';
import type { AuthMethod, Connection } from './plugins/api.ts';

/** Synchronous savepoints compose with connect and credential transactions. */
export function policyTransaction<T>(operation: () => T): T {
  db.exec('SAVEPOINT connection_policy_change');
  try { const result = operation(); db.exec('RELEASE connection_policy_change'); return result; }
  catch (error) { db.exec('ROLLBACK TO connection_policy_change; RELEASE connection_policy_change'); throw error; }
}

/** Must run in the same transaction as the account/target replacement. */
export function invalidateConnectionPolicies(id: string) {
  run('UPDATE connections SET binding_revision = ?, policy_identity_enc = NULL WHERE id = ?', randomToken(), id);
  run('DELETE FROM connection_policies WHERE connection_id = ?', id);
}

function connectionPolicyIdentity(next: Connection, method: AuthMethod): string | undefined {
  if (!next.account?.id) return undefined;
  try {
    const target = method.connectionPolicyTarget?.(next);
    if (typeof target !== 'string' || !target.trim()) return undefined;
    return JSON.stringify([next.serviceId, next.methodId, next.account.id, target]);
  } catch { return undefined; }
}

/** Record fresh evidence separately from display account fields, which may be retained
 * with COALESCE after an uncertain reconnect. Must share the rebind transaction. */
export function bindConnectionPolicies(id: string, previous: any | undefined, next: Connection, method: AuthMethod) {
  const identity = connectionPolicyIdentity(next, method);
  let prior: unknown;
  try { prior = previous?.policy_identity_enc ? decrypt(previous.policy_identity_enc) : undefined; } catch {}
  if (previous && (!identity || prior !== identity)) invalidateConnectionPolicies(id);
  run('UPDATE connections SET policy_identity_enc = ? WHERE id = ?', identity ? encrypt(identity) : null, id);
}

function eligible(id: string) {
  const row = one('SELECT * FROM connections WHERE id = ? AND peer_id IS NULL', id);
  if (!row) throw notFound('Local connection not found');
  const service = plugins.service(row.service_id);
  if (!service?.connectionPolicies?.length) throw new HttpError(503, 'Connection policies are unavailable');
  return { row, service };
}

export function effectiveConnectionPolicies(row: any): Record<string, boolean> {
  return Object.fromEntries((plugins.service(row.service_id)?.connectionPolicies ?? []).map(policy => [policy.key,
    !row.peer_id && one('SELECT value FROM connection_policies WHERE connection_id = ? AND key = ? AND binding_revision = ?', row.id, policy.key, row.binding_revision)?.value === 'true',
  ]));
}

export function pluginConnectionPolicies(pluginId: string) {
  const isCurrent = (serviceId: string, connectionId: string, revision: string): boolean => {
    try {
      const owner = plugins.services.get(serviceId);
      return owner?.pluginId === pluginId && !!owner.service.connectionPolicies?.length && typeof revision === 'string' && !!revision &&
        !!one('SELECT 1 FROM connections WHERE id = ? AND service_id = ? AND peer_id IS NULL AND binding_revision = ?', connectionId, serviceId, revision);
    } catch { return false; }
  };
  return { isCurrent, isEnabled(serviceId: string, connectionId: string, revision: string, key: string): boolean {
    try {
      if (!isCurrent(serviceId, connectionId, revision)) return false;
      const owner = plugins.services.get(serviceId);
      if (owner?.pluginId !== pluginId || !owner.service.connectionPolicies?.some(policy => policy.key === key)) return false;
      const row = one('SELECT * FROM connections WHERE id = ? AND service_id = ? AND peer_id IS NULL AND binding_revision = ?', connectionId, serviceId, revision);
      return !!row && !!revision && effectiveConnectionPolicies(row)[key] === true;
    } catch { return false; }
  } };
}

/** Safe identity only: never return config, credentials, or credential references. */
export function adminConnectionPolicies(serviceId: string) {
  const service = plugins.service(serviceId);
  if (!service?.connectionPolicies?.length) throw new HttpError(503, 'Connection policies are unavailable');
  return { serviceId, policies: service.connectionPolicies, connections: all(
    'SELECT c.*, u.username AS owner_label FROM connections c JOIN users u ON u.id = c.user_id WHERE c.service_id = ? AND c.peer_id IS NULL ORDER BY c.name, c.id', serviceId,
  ).map(row => ({ id: row.id, name: row.name, owner: row.owner_label, account: row.account_label ?? null,
    bindingRevision: row.binding_revision, policies: effectiveConnectionPolicies(row) })) };
}

export function setConnectionPolicy(id: string, key: string, value: unknown, revision: unknown) {
  if (typeof value !== 'boolean') throw badRequest('Policy value must be a JSON boolean');
  if (typeof revision !== 'string' || !revision) throw badRequest('Load the connection binding revision before saving');
  return policyTransaction(() => {
    const { row, service } = eligible(id);
    if (!service.connectionPolicies!.some(policy => policy.key === key)) throw notFound('Connection policy not found');
    if (revision !== row.binding_revision) throw new HttpError(409, 'Connection binding changed; reload and confirm again');
    run('INSERT INTO connection_policies(connection_id,key,binding_revision,value) VALUES(?,?,?,?) ON CONFLICT(connection_id,key) DO UPDATE SET binding_revision=excluded.binding_revision,value=excluded.value', id, key, revision, JSON.stringify(value));
    return { id, bindingRevision: row.binding_revision, policies: effectiveConnectionPolicies(row) };
  });
}
