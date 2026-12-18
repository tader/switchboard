import { accessChanged } from './access-events.ts';
import { randomId } from './crypto.ts';
import { all, one, run } from './db.ts';
import { badRequest, HttpError, notFound } from './http.ts';

export function roleConnections(userId: string, roleId: string): string[] {
  const role = one('SELECT connection_ids FROM client_roles WHERE id = ? AND user_id = ?', roleId, userId);
  if (!role) throw badRequest('Unknown client role');
  return JSON.parse(role.connection_ids);
}

export function listClientRoles(userId: string) {
  return all('SELECT id, name, connection_ids FROM client_roles WHERE user_id = ? ORDER BY name', userId)
    .map(row => ({ id: row.id, name: row.name, connectionIds: JSON.parse(row.connection_ids) }));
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
    if (typeof roleId !== 'string' || !roleId) throw badRequest('Unknown client role');
    return { roleId, connectionIds: roleConnections(userId, roleId) };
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
  if (id) {
    // The database updates all associated tokens atomically, including an empty scope.
    run('UPDATE client_roles SET name = ?, connection_ids = ? WHERE id = ? AND user_id = ?', name, JSON.stringify(connectionIds), id, userId);
    accessChanged();
  } else {
    run('INSERT INTO client_roles (id, user_id, name, connection_ids) VALUES (?, ?, ?, ?)', roleId, userId, name, JSON.stringify(connectionIds));
  }
  return { id: roleId, name, connectionIds };
}

export function deleteClientRole(userId: string, id: string) {
  if (one('SELECT 1 FROM api_tokens WHERE user_id = ? AND role_id = ?', userId, id)) {
    throw new HttpError(409, 'Reassign or revoke all tokens using this role first');
  }
  if (!run('DELETE FROM client_roles WHERE user_id = ? AND id = ?', userId, id).changes) throw notFound();
}
