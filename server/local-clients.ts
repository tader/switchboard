import { all } from './db.ts';
import { sha256 } from './crypto.ts';
import type { LocalClient } from './plugins/api.ts';

export function bindingStorageKey(pluginId: string, row: { service_id: string; id: string; binding_revision: string }) {
  return sha256(JSON.stringify([pluginId, row.service_id, row.id, row.binding_revision]));
}

export function localClients(user: string, id: string, binding: string, token?: string): LocalClient[] {
  return all(
    `SELECT t.id, t.name, t.client_name, e.epoch FROM api_tokens t
      LEFT JOIN local_caller_epochs e ON t.id=e.token_id AND e.connection_id=?
      WHERE t.user_id=? AND (? IS NULL OR t.id=?)
      AND (t.connection_ids IS NULL OR EXISTS (SELECT 1 FROM json_each(t.connection_ids) WHERE value=?))
      AND (t.expires_at IS NULL OR t.expires_at>? OR EXISTS
        (SELECT 1 FROM oauth_refresh_tokens r WHERE r.token_id=t.id AND r.consumed=0 AND r.expires_at>?))
      ORDER BY t.name,t.id`,
    id,
    user,
    token ?? null,
    token ?? null,
    id,
    Date.now(),
    Date.now(),
  ).map((row) => {
    const key = sha256(JSON.stringify([binding, row.id, row.epoch]));
    return { key, label: String(row.name || row.client_name || 'Token').slice(0, 120) + ' · ' + key.slice(0, 10) };
  });
}
