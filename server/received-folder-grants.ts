import type { WebSocketAccess } from './websocket-access.ts';
import { randomToken, sha256 } from './crypto.ts';
import { one, now, run } from './db.ts';
import { badRequest, HttpError, notFound } from './http.ts';
import { pinContractPeer, requestPeer } from './peers.ts';
import { MAX_PEER_HOPS, OWNER_FOLDER_GRANTS_FEATURE } from './peer-protocol.ts';

type ReceivedConnection = { id: string; user_id: string; peer_id: string; remote_connection_id: string };

export function receivedFolderBinding(entry: { ownerFolderRevision?: string; route: string[] }) {
  if (entry.ownerFolderRevision) return sha256(JSON.stringify([entry.ownerFolderRevision, entry.route]));
}

export function receivedFolderReadIncarnation(connectionId: string, principal: string | undefined, revision: string | undefined) {
  if (!revision) return;
  if (principal?.startsWith('session:')) return principal;
  if (!principal?.startsWith('token:')) return;
  return one<{ incarnation: string }>(
    'SELECT incarnation FROM received_folder_token_grants WHERE connection_id = ? AND token_id = ? AND upstream_revision = ?',
    connectionId, principal.slice(6), revision,
  )?.incarnation;
}

export function approveReceivedFolderToken(userId: string, connection: ReceivedConnection, tokenId: string, mode: unknown) {
  if (connection.user_id !== userId || !connection.peer_id) throw notFound('Received folder not found');
  if (mode !== 'read-only' && mode !== null) throw badRequest('Invalid received folder grant');
  const token = one<{ connection_ids: string | null }>(
    'SELECT connection_ids FROM api_tokens WHERE id = ? AND user_id = ? AND (expires_at IS NULL OR expires_at > ?)',
    tokenId, userId, now());
  if (!token) throw notFound('Token not found');
  if (mode === null) {
    run('DELETE FROM received_folder_token_grants WHERE connection_id = ? AND token_id = ?', connection.id, tokenId);
  } else {
    if (token.connection_ids && !JSON.parse(token.connection_ids).includes(connection.id)) throw notFound('Token not found');
    const peer = pinContractPeer(userId, connection.peer_id, connection.remote_connection_id);
    const revision = receivedFolderBinding(peer.entry);
    if (!peer.entry.ownerFolderGrant || !revision || !peer.features.includes(OWNER_FOLDER_GRANTS_FEATURE))
      throw new HttpError(403, 'operation_not_available');
    run(`INSERT INTO received_folder_token_grants(connection_id,token_id,upstream_revision,incarnation) VALUES(?,?,?,?)
      ON CONFLICT(connection_id,token_id) DO UPDATE SET upstream_revision = excluded.upstream_revision, incarnation = excluded.incarnation
      WHERE received_folder_token_grants.upstream_revision != excluded.upstream_revision`,
      connection.id, tokenId, revision, randomToken());
  }
  return { mode };
}

/** Catalogs identify the audience and revision; only the owner can release the current label. */
export function receivedFolderPeerRevision(connectionId: string, peerId: string, upstreamRevision?: string) {
  if (!upstreamRevision) return;
  const grant = one<{ incarnation: string }>(`SELECT incarnation FROM received_folder_peer_grants
    WHERE connection_id = ? AND peer_id = ? AND upstream_revision = ?`, connectionId, peerId, upstreamRevision);
  return grant && sha256(JSON.stringify([upstreamRevision, grant.incarnation]));
}

export function approveReceivedFolderPeer(userId: string, connection: ReceivedConnection, peerId: string, mode: unknown) {
  if (connection.user_id !== userId || !connection.peer_id) throw notFound('Received folder not found');
  if (mode !== 'read-only' && mode !== null) throw badRequest('Invalid received folder grant');
  if (mode === null) {
    run('DELETE FROM received_folder_peer_grants WHERE connection_id = ? AND peer_id = ?', connection.id, peerId);
  } else {
    if (!one(`SELECT 1 FROM connection_peer_shares s JOIN peers p ON p.id = s.peer_id
      WHERE s.connection_id = ? AND s.peer_id = ? AND p.disabled = 0 AND p.removed = 0`, connection.id, peerId))
      throw notFound('Peer share not found');
    const peer = pinContractPeer(userId, connection.peer_id, connection.remote_connection_id);
    const revision = receivedFolderBinding(peer.entry);
    if (!peer.entry.ownerFolderGrant || !revision || peer.entry.route.length >= MAX_PEER_HOPS ||
        !peer.features.includes(OWNER_FOLDER_GRANTS_FEATURE)) throw new HttpError(403, 'operation_not_available');
    run(`INSERT INTO received_folder_peer_grants(connection_id,peer_id,upstream_revision,incarnation) VALUES(?,?,?,?)
      ON CONFLICT(connection_id,peer_id) DO UPDATE SET upstream_revision = excluded.upstream_revision, incarnation = excluded.incarnation
      WHERE received_folder_peer_grants.upstream_revision != excluded.upstream_revision`,
      connection.id, peerId, revision, randomToken());
  }
  return { mode };
}

export function receivedFolderAuthority(access: Partial<Pick<WebSocketAccess, 'peerId' | 'ownerFolderEdge' | 'principal'>>, connectionId: string, upstreamRevision?: string) {
  if (access.peerId)
    return access.ownerFolderEdge && receivedFolderPeerRevision(connectionId, access.peerId, upstreamRevision);
  return receivedFolderReadIncarnation(connectionId, access.principal, upstreamRevision);
}

export async function receivedFolderLabel(access: WebSocketAccess, connection: ReceivedConnection, signal: AbortSignal) {
  try {
    access.check(connection.id);
    const peer = pinContractPeer(access.user.id, connection.peer_id, connection.remote_connection_id);
    const revision = peer.entry.ownerFolderRevision;
    if (!peer.entry.ownerFolderGrant || !peer.features.includes(OWNER_FOLDER_GRANTS_FEATURE)) return;
    const binding = receivedFolderBinding(peer.entry);
    const incarnation = receivedFolderAuthority(access, connection.id, binding);
    if (!incarnation) return;
    const result = await requestPeer<{ revision: string; label: string }>(
      connection.peer_id, access.user.id, 'contracts',
      { connection: connection.remote_connection_id, action: 'folder-metadata', ownerFolderRevision: revision }, 2000, signal);
    const current = () => {
      try {
        access.check(connection.id);
        peer.assertCurrent();
        return !signal.aborted && receivedFolderAuthority(access, connection.id, binding) === incarnation;
      } catch { return false; }
    };
    if (result?.revision === revision && typeof result.label === 'string' && result.label.trim() &&
        result.label.length <= 120 && !/[\p{Cc}]/u.test(result.label) && current())
      return { label: result.label, current };
  } catch { /* Without current owner authority the neutral connection stays visible. */ }
}
