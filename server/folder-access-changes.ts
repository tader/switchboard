import { randomToken } from './crypto.ts';
import { all, db, now, one, run } from './db.ts';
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
export function recordFolderAccessChange(userId: string, connectionId: string, label: string, kind: AccessChangeKind, affectedRevision: string, directOnly = false, principal?: string) {
  const id = randomToken();
  const createdAt = now();
  run('INSERT INTO folder_access_changes(id,user_id,connection_id,label,kind,created_at,affected_revision,direct_only) VALUES(?,?,?,?,?,?,?,?)',
    id, userId, connectionId, label, kind, createdAt, affectedRevision, +directOnly);
  run(`INSERT INTO folder_access_change_admissions(change_id,admission_id)
    SELECT ?, id FROM folder_publication_admissions
    WHERE connection_id = ? AND (? IS NULL OR principal IS NULL OR principal = ?)`,
    id, connectionId, principal ?? null, principal ?? null);
  return { id, connectionId, label, kind, createdAt, affectedRevision, state: 'pending' as const };
}

type AccessChangeRow = { id: string; connectionId: string; label: string; kind: AccessChangeKind; createdAt: number; confirmedAt: number | null; affectedRevision: string | null };
const select = `SELECT id, connection_id AS connectionId, label, kind, created_at AS createdAt, confirmed_at AS confirmedAt, affected_revision AS affectedRevision
  FROM folder_access_changes WHERE user_id = ?`;
const toStatus = (change: AccessChangeRow) => ({ ...change, state: change.confirmedAt === null ? 'pending' : 'confirmed' });

export function listFolderAccessChanges(userId: string, cursor?: string) {
  const after = cursor ? one<AccessChangeRow>(`${select} AND id = ?`, userId, cursor) : undefined;
  if (cursor && !after) throw new HttpError(404, 'Access change cursor not found');
  const rows = all<AccessChangeRow>(
    `${select}${after ? ' AND (created_at, id) < (?, ?)' : ''}
     ORDER BY created_at DESC, id DESC LIMIT 201`, userId, ...(after ? [after.createdAt, after.id] : []),
  );
  const changes = rows.slice(0, 200).map(toStatus);
  return { changes, nextCursor: rows.length > 200 ? changes.at(-1)?.id : undefined };
}

export function getFolderAccessChange(userId: string, id: string) {
  const change = one<AccessChangeRow>(`${select} AND id = ?`, userId, id);
  return change && toStatus(change);
}

/** A failed or interrupted disconnect retries the existing access-change record. */
export function beginFolderDisconnect(userId: string, connectionId: string, label: string, affectedRevision: string, directOnly = false) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const change = one<AccessChangeRow>(`${select}
      AND connection_id = ? AND kind = 'disconnect' AND confirmed_at IS NULL ORDER BY created_at DESC LIMIT 1`,
      userId, connectionId);
    if (change && directOnly)
      run('UPDATE folder_access_changes SET direct_only = 1 WHERE id = ?', change.id);
    const result = change
      ? { ...change, state: 'pending' as const }
      : recordFolderAccessChange(userId, connectionId, label, 'disconnect', affectedRevision, directOnly);
    if (change) {
      // Recover snapshots from older builds that could commit the marker alone.
      run(`INSERT OR IGNORE INTO folder_access_change_admissions(change_id,admission_id)
        SELECT ?, id FROM folder_publication_admissions WHERE connection_id = ?`, change.id, connectionId);
    }
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
