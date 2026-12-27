import { createHash } from 'node:crypto';
import { decrypt } from '../crypto.ts';
import { all, one } from '../db.ts';
import type { PlanChange } from './github.ts';
import type { PluginRecord } from './manager.ts';
import { connectionStamp, recoveryKey } from './upgrade-settings.ts';

type Action = 'review' | 'local' | 'host' | 'reconnect' | 'blocked';
type Impact = {
  plugin: string;
  service: string;
  count: number;
  owners: number;
  ownerNames: string[];
  action: Action;
  reason: string;
};
export type Migration = { services: Impact[]; blocked: boolean };

export function upgradeImpact(changes: PlanChange[], dependents: string[], installed: Map<string, PluginRecord>) {
  const updates = changes.filter((c) => c.action === 'update' && !c.contract);
  const services: Impact[] = [];
  const local = new Map<string, string[]>();
  const hash = createHash('sha256');
  const seen = new Set<string>();
  for (const plugin of new Set([...updates.map((c) => c.id), ...dependents])) {
    const previous = installed.get(plugin);
    if (!previous) continue;
    const change = updates.find((c) => c.id === plugin);
    const next = change?.permissions;
    const isolation = next && !previous.manifest.permissions;
    for (const service of new Set([...previous.services.map((s) => s.id), plugin])) {
      if (
        seen.has(service) ||
        (service === plugin &&
          !previous.services.some((s) => s.id === service) &&
          [...installed.values()].some((p) => p.id !== plugin && p.services.some((s) => s.id === service)))
      )
        continue;
      seen.add(service);
      const rows = all(
        'SELECT c.*,u.username FROM connections c JOIN users u ON u.id=c.user_id WHERE c.service_id=? AND c.peer_id IS NULL ORDER BY c.id',
        service,
      );
      if (!rows.length) continue;
      for (const row of rows)
        hash.update(JSON.stringify([plugin, connectionStamp(row), row.status, row.username, row.policy_identity_enc]));
      let action: Action = 'review';
      let reason = change
        ? 'Verify saved calls after updating.'
        : 'Uses an updated dependency. Verify access after updating.';
      // A later commit would invalidate the exact destination required by the offline tool.
      const archive =
        previous.manifest.permissions && change && previous.source?.commit !== change.source.commit
          ? decrypt(one('SELECT settings_enc FROM plugins WHERE id=?', plugin)?.settings_enc)?.[recoveryKey]?.at(-1)
          : undefined;
      if (
        archive &&
        archive.destination?.commit === previous.source?.commit &&
        rows.some((row) => archive.connections?.includes(connectionStamp(row)))
      ) {
        action = 'blocked';
        reason = 'Finish the previous migration first. Changing versions would invalidate the reviewed destination.';
      } else if (change?.accessChanges?.sourceChanged) {
        action = 'blocked';
        reason = 'The source changed. Verify the replacement separately before moving existing connections.';
      } else if (isolation && next.required.length === 1 && next.required[0].type === 'storage' && !next.optional.length) {
        if (
          service !== plugin ||
          change?.dependencies?.length ||
          !previous.enabled ||
          rows.some((r) => r.status !== 'ok' || r.credential_id || r.browser_profile_id || !r.account_id)
        ) {
          action = 'blocked';
          reason = 'Local data needs an offline review. Keep the original database and connection.';
        } else {
          action = 'local';
          reason =
            'The approved importer will read a copy of each connection database. A failed conversion cancels this update.';
          local.set(
            plugin,
            rows.map((r) => r.id),
          );
        }
      } else if (isolation) {
        action = 'host';
        reason =
          'Keep the original connections. Check the plugin guide for offline transfer support before signing in again.';
      } else if (change?.upgradeNotice) {
        action = 'reconnect';
        reason = 'Settings or permissions change. Owners may need to authorize access again.';
      }
      services.push({
        plugin,
        service,
        count: rows.length,
        owners: new Set(rows.map((r) => r.user_id)).size,
        ownerNames: [...new Set<string>(rows.map((r) => r.username))].sort(),
        action,
        reason,
      });
    }
  }
  const view: Migration | undefined = updates.length
    ? { services, blocked: services.some((s) => s.action === 'blocked') }
    : undefined;
  return { view, local, fingerprint: hash.update(JSON.stringify(services)).digest('hex') };
}
