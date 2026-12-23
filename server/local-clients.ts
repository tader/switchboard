import { all } from './db.ts';
import { sha256 } from './crypto.ts';

export function bindingStorageKey(pluginId: string, row: { service_id: string; id: string; binding_revision: string }) {
  return sha256(JSON.stringify([pluginId, row.service_id, row.id, row.binding_revision]));
}

function roleKey(binding: string, roleId: string) {
  return sha256(JSON.stringify([binding, 'client-role', roleId]));
}

// Display pseudonyms keep account names and token labels inside the host.
export function localClientRoles(user: string, id: string, binding: string, labels?: Map<string,string>) {
  return all(
    'SELECT r.id,r.name FROM client_roles r JOIN client_role_connections m ON m.role_id=r.id WHERE r.user_id=? AND m.connection_id=? ORDER BY r.id',
    user, id,
  ).map(row => {
    const key = roleKey(binding, row.id);
    const label='Role ' + key.slice(0, 10);
    labels?.set(label,row.name);
    return { key, label };
  });
}

export function localClients(user: string, id: string, binding: string, token?: string, labels?: Map<string,string>) {
  return all(
    `SELECT t.id,t.name,t.role_id,e.epoch FROM api_tokens t
      LEFT JOIN local_caller_epochs e ON t.id=e.token_id AND e.connection_id=?
      WHERE t.user_id=? AND (? IS NULL OR t.id=?) AND (t.expires_at IS NULL OR t.expires_at>?)
      AND CASE WHEN t.role_id IS NULL THEN t.connection_ids IS NULL OR ? IN (SELECT value FROM json_each(t.connection_ids))
        ELSE EXISTS(SELECT 1 FROM client_role_connections m JOIN client_roles r ON r.id=m.role_id
          WHERE r.user_id=t.user_id AND m.role_id=t.role_id AND m.connection_id=?) END
      ORDER BY t.id`, id, user, token ?? null, token ?? null, Date.now(), id, id,
  ).map(row => {
    const key = sha256(JSON.stringify([binding, row.id, row.epoch]));
    const label='Client ' + key.slice(0, 10);
    labels?.set(label,row.name);
    return { key, ...(row.role_id ? { roleKey: roleKey(binding, row.role_id) } : {}), label };
  });
}
