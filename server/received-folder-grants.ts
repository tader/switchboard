import { randomToken } from './crypto.ts';
import { one, now, run } from './db.ts';
import { badRequest, HttpError, notFound } from './http.ts';
import { pinContractPeer } from './peers.ts';
import { OWNER_FOLDER_GRANTS_FEATURE } from './peer-protocol.ts';

type ReceivedConnection = { id: string; user_id: string; peer_id: string; remote_connection_id: string };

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
    const revision = peer.entry.ownerFolderRevision;
    if (!peer.entry.ownerFolderGrant || !revision || peer.entry.route.length !== 1 || !peer.features.includes(OWNER_FOLDER_GRANTS_FEATURE))
      throw new HttpError(403, 'operation_not_available');
    run(`INSERT INTO received_folder_token_grants(connection_id,token_id,upstream_revision,incarnation) VALUES(?,?,?,?)
      ON CONFLICT(connection_id,token_id) DO UPDATE SET upstream_revision = excluded.upstream_revision, incarnation = excluded.incarnation
      WHERE received_folder_token_grants.upstream_revision != excluded.upstream_revision`,
      connection.id, tokenId, revision, randomToken());
  }
  return { mode };
}
