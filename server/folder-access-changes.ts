import { randomToken } from './crypto.ts';
import { all, now, one, run } from './db.ts';
import { HttpError } from './http.ts';

const disconnecting = new Set<string>();

export function assertFolderConnected(connectionId: string) {
  if (disconnecting.has(connectionId) || one(`SELECT 1 FROM folder_access_changes
    WHERE connection_id = ? AND kind = 'disconnect' AND confirmed_at IS NULL`, connectionId)) {
    throw new HttpError(409, 'folder_disconnect_pending');
  }
}

export async function reserveFolderDisconnect<T>(connectionId: string, operation: () => Promise<T>) {
  if (disconnecting.has(connectionId)) throw new HttpError(409, 'folder_disconnect_pending');
  disconnecting.add(connectionId);
  try { return await operation(); }
  finally { disconnecting.delete(connectionId); }
}

type AccessChangeKind = 'reduce' | 'replace' | 'disconnect';

/** Record within the same transaction as the settings change or removal. */
export function recordFolderAccessChange(userId: string, connectionId: string, label: string, kind: AccessChangeKind) {
  const id = randomToken();
  const createdAt = now();
  run('INSERT INTO folder_access_changes(id,user_id,connection_id,label,kind,created_at) VALUES(?,?,?,?,?,?)',
    id, userId, connectionId, label, kind, createdAt);
  return { id, connectionId, label, kind, createdAt, state: 'pending' as const };
}

type AccessChangeRow = { id: string; connectionId: string; label: string; kind: AccessChangeKind; createdAt: number; confirmedAt: number | null };
const select = `SELECT id, connection_id AS connectionId, label, kind, created_at AS createdAt, confirmed_at AS confirmedAt
  FROM folder_access_changes WHERE user_id = ?`;
const toStatus = (change: AccessChangeRow) => ({ ...change, state: change.confirmedAt === null ? 'pending' : 'confirmed' });

export function listFolderAccessChanges(userId: string) {
  return all<AccessChangeRow>(`${select} ORDER BY confirmed_at IS NOT NULL, created_at DESC, id LIMIT 200`, userId).map(toStatus);
}

export function getFolderAccessChange(userId: string, id: string) {
  const change = one<AccessChangeRow>(`${select} AND id = ?`, userId, id);
  return change && toStatus(change);
}

/** A failed or interrupted disconnect retries the existing access-change record. */
export function beginFolderDisconnect(userId: string, connectionId: string, label: string) {
  const change = one<AccessChangeRow>(`${select}
    AND connection_id = ? AND kind = 'disconnect' AND confirmed_at IS NULL ORDER BY created_at DESC LIMIT 1`,
    userId, connectionId);
  return change ? { ...change, state: 'pending' as const } : recordFolderAccessChange(userId, connectionId, label, 'disconnect');
}
