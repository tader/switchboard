import { filesystemRejection } from './contracts/filesystem-schema.ts';
import { randomBytes } from 'node:crypto';
import { decrypt, randomToken, sha256 } from './crypto.ts';
import { all, db, now, one, run } from './db.ts';
import { assertFolderConnected, recordFolderAccessChange } from './folder-access-changes.ts';
import { peersChanged } from './peer-settings.ts';
import { HttpError, badRequest, notFound } from './http.ts';
import { plugins } from './plugins/manager.ts';
import type { WebSocketAccess } from './websocket-access.ts';

type Folder = { root_id: string | null; provider_id: string | null; allow_write: number; revision: string; display_label: string | null; owner_write_incarnation: string | null };
type Mode = 'read-only' | 'read-write';

export function managedFolder(connectionId: string) {
  return one<Folder>('SELECT root_id,provider_id,allow_write,revision,display_label,owner_write_incarnation FROM folder_connection_settings WHERE connection_id = ?', connectionId);
}

function activeFolder(connectionId: string, userId: string) {
  const row = one<{ service_id: string; method_id: string }>('SELECT service_id,method_id FROM connections WHERE id = ? AND user_id = ? AND peer_id IS NULL', connectionId, userId);
  if (!row) throw notFound('Connection not found');
  const folder = managedFolder(connectionId);
  const installed = plugins.serviceOwner(row.service_id);
  if (!folder?.root_id || !folder.provider_id || installed?.pluginId !== folder.provider_id ||
      !installed.service.authMethods.some(method => method.id === row.method_id && method.folderDataPlane === true)) {
    throw new HttpError(403, 'operation_not_available');
  }
  assertFolderConnected(connectionId);
  return { ...folder, rootId: folder.root_id };
}

/** Approval for a directly authenticated token only. Relays need owner-issued route proof. */
export function approveFolderToken(userId: string, connectionId: string, tokenId: string, requested: unknown) {
  const folder = activeFolder(connectionId, userId);
  if (requested !== 'read-only' && requested !== 'read-write' && requested !== null) throw badRequest('Invalid folder grant');
  const token = one<{ connection_ids: string | null }>(
    'SELECT connection_ids FROM api_tokens WHERE id = ? AND user_id = ? AND (expires_at IS NULL OR expires_at > ?)',
    tokenId, userId, now(),
  );
  if (!token || (token.connection_ids && !JSON.parse(token.connection_ids).includes(connectionId))) throw notFound('Token not found');
  if (requested === 'read-write' && !folder.allow_write) throw new HttpError(403, 'read_only');
  const previous = one<{ read_incarnation: string; write_incarnation: string | null }>(
    'SELECT read_incarnation,write_incarnation FROM folder_root_token_grants WHERE connection_id = ? AND root_id = ? AND token_id = ?',
    connectionId, folder.rootId, tokenId,
  );
  db.exec('BEGIN IMMEDIATE');
  try {
    let accessChange: ReturnType<typeof recordFolderAccessChange> | undefined;
    if (previous && (requested === null || (previous.write_incarnation && requested === 'read-only'))) {
      run('UPDATE folder_connection_settings SET revision = ? WHERE connection_id = ?', randomToken(), connectionId);
      accessChange = recordFolderAccessChange(userId, connectionId, folder.display_label ?? 'Local folder', 'reduce', folder.revision, true, 'token:' + tokenId);
    }
    if (requested === null) {
      run('DELETE FROM folder_root_token_grants WHERE connection_id = ? AND root_id = ? AND token_id = ?', connectionId, folder.rootId, tokenId);
    } else {
      run(`INSERT INTO folder_root_token_grants(connection_id,root_id,token_id,read_incarnation,write_incarnation)
        VALUES(?,?,?,?,?) ON CONFLICT(connection_id,root_id,token_id) DO UPDATE SET write_incarnation = excluded.write_incarnation`,
        connectionId, folder.rootId, tokenId, previous?.read_incarnation ?? randomToken(),
        requested === 'read-write' ? previous?.write_incarnation ?? randomToken() : null);
    }
    db.exec('COMMIT');
    return { mode: requested, accessChange };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Approve the authenticated, directly connected peer for this root. */
export function approveFolderPeer(userId: string, connectionId: string, peerId: string, mode: unknown) {
  if (mode !== 'read-only' && mode !== null) throw badRequest('Invalid folder peer grant');
  if (mode === null) {
    if (!one(`SELECT 1 FROM connections c JOIN folder_connection_settings f ON f.connection_id = c.id
      WHERE c.id = ? AND c.user_id = ? AND c.peer_id IS NULL`, connectionId, userId)) throw notFound('Connection not found');
    run('DELETE FROM folder_root_peer_grants WHERE connection_id = ? AND peer_id = ?', connectionId, peerId);
  } else {
    const folder = activeFolder(connectionId, userId);
    if (!one(`SELECT 1 FROM connection_peer_shares s JOIN peers p ON p.id = s.peer_id
      WHERE s.connection_id = ? AND s.peer_id = ? AND p.disabled = 0 AND p.removed = 0`, connectionId, peerId))
      throw notFound('Peer share not found');
    run(`INSERT INTO folder_root_peer_grants(connection_id,peer_id,root_id,read_incarnation)
      VALUES(?,?,?,?) ON CONFLICT(connection_id,peer_id) DO NOTHING`,
      connectionId, peerId, folder.rootId, randomToken());
  }
  peersChanged();
  return { mode };
}

export function folderPeerGrantRevision(connectionId: string, peerId: string) {
  const grant = one<{ root_id: string; read_incarnation: string }>(`SELECT g.root_id,g.read_incarnation FROM folder_root_peer_grants g
    JOIN folder_connection_settings f ON f.connection_id = g.connection_id AND f.root_id = g.root_id
    WHERE g.connection_id = ? AND g.peer_id = ?`, connectionId, peerId);
  return grant && sha256(JSON.stringify([grant.root_id, grant.read_incarnation]));
}

export function proveFolderAccess(access: WebSocketAccess, connectionId: string, root: unknown, write: boolean, listing = false) {
  access.check(connectionId);
  if (access.peerId && !access.ownerFolderEdge) throw new HttpError(501, 'contract_peer_upgrade_required');
  const folder = activeFolder(connectionId, access.user.id);
  if (!listing && root !== folder.rootId) throw new HttpError(403, 'operation_not_available');
  let writable = !!folder.allow_write;
  let incarnation = write ? folder.owner_write_incarnation ?? folder.rootId : 'owner';
  if (access.peerId) {
    const grant = one<{ read_incarnation: string }>(
      'SELECT read_incarnation FROM folder_root_peer_grants WHERE connection_id = ? AND peer_id = ? AND root_id = ?',
      connectionId, access.peerId, folder.rootId);
    if (!grant) throw new HttpError(403, 'operation_not_available');
    writable = false;
    incarnation = grant.read_incarnation;
  } else if (access.principal.startsWith('token:')) {
    const grant = one<{ read_incarnation: string; write_incarnation: string | null }>(
      'SELECT read_incarnation,write_incarnation FROM folder_root_token_grants WHERE connection_id = ? AND root_id = ? AND token_id = ?',
      connectionId, folder.rootId, access.principal.slice(6),
    );
    if (!grant) throw new HttpError(403, 'operation_not_available');
    writable = writable && !!grant.write_incarnation;
    incarnation = write ? grant.write_incarnation ?? '' : grant.read_incarnation;
  } else if (!access.principal.startsWith('session:')) {
    throw new HttpError(403, 'operation_not_available');
  }
  if (write && !writable) throw new HttpError(403, 'read_only');
  return {
    rootId: folder.rootId, label: folder.display_label ?? 'Local folder', revision: folder.revision,
    mode: (writable ? 'read-write' : 'read-only') as Mode, incarnation,
  };
}

/** Insert before invoking native work. Ambiguous publication deliberately keeps its record. */
export function beginFolderPublication(connectionId: string, proof: ReturnType<typeof proveFolderAccess>, principal: string, operation: string, receiptKey?: string) {
  assertFolderConnected(connectionId);
  const id = randomBytes(32).toString('hex');
  const folder = managedFolder(connectionId);
  const generation = folder?.provider_id ? plugins.folderGeneration(folder.provider_id) : undefined;
  const inserted = run(`INSERT INTO folder_publication_admissions
      (id,connection_id,revision,principal,operation,receipt_key,root_id,incarnation,provider_id,binding_enc,provider_generation,dispatch_authorized)
    SELECT ?, c.id, f.revision, ?, ?, ?, f.root_id, ?, f.provider_id, c.credentials_enc, ?, 0
    FROM connections c JOIN folder_connection_settings f ON f.connection_id = c.id
    WHERE c.id = ? AND f.root_id = ? AND f.revision = ?`,
    id, principal, operation, receiptKey ?? null, proof.incarnation, generation ?? null, connectionId, proof.rootId, proof.revision);
  if (!inserted.changes) throw new HttpError(409, 'folder_settings_conflict');
  return {
    id,
    authorizeDispatch: () => {
      if (!run('UPDATE folder_publication_admissions SET dispatch_authorized = 1 WHERE id = ?', id).changes)
        throw new HttpError(409, 'folder_settings_conflict');
    },
    finish: () => run('DELETE FROM folder_publication_admissions WHERE id = ?', id),
  };
}

type Admission = {
  id: string; provider_id: string; provider_generation: string; binding_enc: string;
  dispatch_authorized: number | null; connection_id: string; receipt_key: string | null;
};

/** An authorized retry may settle its original admission without disconnecting. */
export async function recoverFolderReceipt(connectionId: string, key: string, assertLive: () => void) {
  const pending = all<Admission>(`SELECT * FROM folder_publication_admissions
    WHERE connection_id = ? AND receipt_key = ? AND provider_generation IS NOT NULL AND binding_enc IS NOT NULL`, connectionId, key);
  for (const admission of pending) await recoverAdmission(admission, assertLive);
}

async function recoverAdmission(admission: Admission, assertLive: () => void) {
  assertLive();
  let currentBinding: unknown;
  try { currentBinding = decrypt(admission.binding_enc); }
  catch { return; }
  const evidence = await plugins.recoverFolderPublication(admission.provider_id, admission.provider_generation, {
    publicationId: admission.id, currentBinding,
  }, admission.dispatch_authorized === 0);
  assertLive();
  if (!evidence) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    // Recovery awaits native work. Never settle a phase that changed meanwhile.
    const current = one(`SELECT 1 FROM folder_publication_admissions
      WHERE id = ? AND provider_generation = ? AND dispatch_authorized IS ?`,
      admission.id, admission.provider_generation, admission.dispatch_authorized);
    if (current) {
      if (evidence !== 'not-dispatched') {
        run('DELETE FROM folder_publication_admissions WHERE id = ? AND provider_generation = ? AND dispatch_authorized IS ?',
          admission.id, admission.provider_generation, admission.dispatch_authorized);
        run('INSERT INTO folder_publication_settlements(id,state,settled_at) VALUES(?,?,?)', admission.id, evidence, now());
      }
      // Keep unresolved cleanup durable in the original admission. Only a native
      // fence or completion proves it can be removed, even after rejection.
      if ((evidence === 'fenced' || evidence === 'not-dispatched') && admission.receipt_key) {
        const rejection = filesystemRejection({ definitive: true, code: 'source_unavailable' });
        run('UPDATE contract_receipts SET result = ? WHERE connection = ? AND key = ? AND result = ?',
          JSON.stringify(rejection), admission.connection_id, admission.receipt_key, JSON.stringify({ status: 'uncertain' }));
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function recoverFolderAccessChange(userId: string, changeId: string, affectedRevision: string, assertLive: () => void) {
  const change = one<{ affected_revision: string | null; direct_only: number; recovery_after: string | null }>(
    'SELECT affected_revision,direct_only,recovery_after FROM folder_access_changes WHERE id = ? AND user_id = ?', changeId, userId);
  if (!change) throw notFound('Access change not found');
  if (change.affected_revision !== affectedRevision) throw new HttpError(409, 'folder_settings_conflict');
  if (!change.direct_only) throw new HttpError(409, 'folder_confirmation_unavailable');
  const pending = all<Admission>(
    `SELECT a.id, a.provider_id, a.provider_generation, a.binding_enc, a.dispatch_authorized, a.connection_id, a.receipt_key FROM folder_publication_admissions a
     JOIN folder_access_change_admissions link ON link.admission_id = a.id
     WHERE link.change_id = ? AND a.id > ? AND a.provider_generation IS NOT NULL AND a.binding_enc IS NOT NULL
     ORDER BY a.id LIMIT 32`, changeId, change.recovery_after ?? '');
  for (const admission of pending) {
    await recoverAdmission(admission, assertLive);
    run('UPDATE folder_access_changes SET recovery_after = ? WHERE id = ?', admission.id, changeId);
  }
  assertLive();
  if (pending.length < 32) run('UPDATE folder_access_changes SET recovery_after = NULL WHERE id = ?', changeId);
  return confirmFolderAccessChange(userId, changeId, affectedRevision);
}

export function confirmFolderAccessChange(userId: string, id: string, affectedRevision: string) {
  const change = one<{ connection_id: string; affected_revision: string | null; confirmed_at: number | null; direct_only: number; kind: string }>(
    'SELECT connection_id,affected_revision,confirmed_at,direct_only,kind FROM folder_access_changes WHERE id = ? AND user_id = ?', id, userId,
  );
  if (!change) throw notFound('Access change not found');
  if (!change.direct_only) throw new HttpError(409, 'folder_confirmation_unavailable');
  if (change.affected_revision !== affectedRevision) throw new HttpError(409, 'folder_settings_conflict');
  if ((change.kind === 'disconnect' && (one('SELECT 1 FROM connections WHERE id = ?', change.connection_id) ||
      one('SELECT 1 FROM folder_publication_admissions WHERE connection_id = ?', change.connection_id))) ||
      managedFolder(change.connection_id)?.revision === affectedRevision ||
      one('SELECT 1 FROM folder_access_change_admissions WHERE change_id = ?', id)) {
    return { state: 'pending' as const };
  }
  if (change.confirmed_at === null) run('UPDATE folder_access_changes SET confirmed_at = ? WHERE id = ?', now(), id);
  return { state: 'confirmed' as const };
}
