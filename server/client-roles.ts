import { accessChanged } from './access-events.ts';
import { randomId } from './crypto.ts';
import { all, db, one, run } from './db.ts';
import { badRequest, HttpError, notFound } from './http.ts';

function roleConnections(userId: string, roleId: string): string[] {
  return all(
    `SELECT c.id FROM client_role_connections m JOIN connections c ON c.id = m.connection_id
     JOIN client_roles r ON r.id = m.role_id
     WHERE r.id = ? AND r.user_id = ? AND c.user_id = r.user_id ORDER BY m.rowid`, roleId, userId,
  ).map(row => row.id);
}

// Resolve live membership for requests and long-lived access checks alike.
// Only an explicitly unrestricted token returns null. An empty role grants nothing.
export function tokenConnectionIds(row: { user_id: string; role_id: string | null; connection_ids: string | null }): string[] | null {
  if (row.role_id !== null) return roleConnections(row.user_id, row.role_id);
  return row.connection_ids === null ? null : JSON.parse(row.connection_ids);
}

export function listClientRoles(userId: string) {
  return all('SELECT id, name FROM client_roles WHERE user_id = ? ORDER BY name', userId)
    .map(role => ({ ...role, connectionIds: roleConnections(userId, role.id) }));
}

function checkedIds(userId: string, ids: unknown, allowEmpty = false): string[] {
  if (!Array.isArray(ids) || (!allowEmpty && !ids.length)) throw badRequest('Choose at least one connection');
  const own = new Set(all('SELECT id FROM connections WHERE user_id = ?', userId).map(row => row.id));
  for (const id of ids) if (!own.has(id)) throw badRequest('Unknown connection');
  return [...new Set(ids)];
}

export interface AccessInput {
  connectionIds?: string[] | null;
  roleId?: string;
}

export function checkAccess(userId: string, input: AccessInput) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('Invalid token access');
  if ('roleId' in input) {
    if ('connectionIds' in input) throw badRequest('Choose a role or individual connections');
    const { roleId } = input;
    if (typeof roleId !== 'string' || !one('SELECT 1 FROM client_roles WHERE id = ? AND user_id = ?', roleId, userId)) {
      throw badRequest('Unknown client role');
    }
    // Never store the full-access sentinel on a role grant.
    return { roleId, connectionIds: [] };
  }
  return { roleId: null, connectionIds: input.connectionIds == null ? null : checkedIds(userId, input.connectionIds) };
}

export function saveClientRole(userId: string, input: { name: string; connectionIds: string[] }, id?: string) {
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 80) throw badRequest('Give the role a name of up to 80 characters');
  if (id && !one('SELECT 1 FROM client_roles WHERE id = ? AND user_id = ?', id, userId)) throw notFound();
  const connectionIds = checkedIds(userId, input.connectionIds, !!id);
  const roleId = id ?? randomId('role');
  if (one('SELECT 1 FROM client_roles WHERE user_id = ? AND name = ? AND id != ?', userId, name, roleId)) {
    throw new HttpError(409, 'You already have a role with this name');
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    if (id) {
      run('UPDATE client_roles SET name = ? WHERE id = ? AND user_id = ?', name, id, userId);
      run('DELETE FROM client_role_connections WHERE role_id = ? AND connection_id NOT IN (SELECT value FROM json_each(?))',
        id, JSON.stringify(connectionIds));
    } else {
      run('INSERT INTO client_roles (id, user_id, name) VALUES (?, ?, ?)', roleId, userId, name);
    }
    for (const connectionId of connectionIds) {
      run('INSERT OR IGNORE INTO client_role_connections (role_id, connection_id) VALUES (?, ?)', roleId, connectionId);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  if (id) accessChanged();
  return { id: roleId, name, connectionIds };
}

export function deleteClientRole(userId: string, id: string) {
  if (one('SELECT 1 FROM api_tokens WHERE user_id = ? AND role_id = ?', userId, id)) {
    throw new HttpError(409, 'Reassign or revoke all tokens using this role first');
  }
  if (!run('DELETE FROM client_roles WHERE user_id = ? AND id = ?', userId, id).changes) throw notFound();
}
