import { db, now, one, run } from './db.ts';
import { randomToken, sha256 } from './crypto.ts';
import { createToken, deleteToken, getUser, TOKEN_PREFIX } from './users.ts';
import { assertOriginActive, originKey } from './request-origin.ts';
import { accessChanged } from './access-events.ts';

const ACCESS_SECONDS = 3600;
const REFRESH_MS = 90 * 86400_000;

function transaction<T>(action: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try { const result = action(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}

function newRefresh(tokenId: string, clientId: string, resource: string) {
  const secret = `swbr_${randomToken(32)}`;
  run('INSERT INTO oauth_refresh_tokens (token_hash, token_id, client_id, resource, expires_at) VALUES (?, ?, ?, ?, ?)',
    sha256(secret), tokenId, clientId, resource, now() + REFRESH_MS);
  return secret;
}

function response(access: string, refresh: string, id: string, scoped: boolean) {
  return { access_token: access, token_type: 'bearer', expires_in: ACCESS_SECONDS,
    refresh_token: refresh, token_id: id, scope: scoped ? 'connections' : 'full' };
}

export function issueOAuthToken(userId: string, name: string, connectionIds: string[] | null,
  opts: { roleId: string | null; audience: string | null; clientName: string | null; clientId: string; resource: string }) {
  return transaction(() => {
    const { token, secret } = createToken(userId, name, connectionIds, ACCESS_SECONDS / 86400,
      { roleId: opts.roleId, audience: opts.audience, clientName: opts.clientName, originKey: originKey() });
    return response(secret, newRefresh(token.id, opts.clientId, opts.resource), token.id, token.connectionIds !== null);
  });
}

export function refreshOAuthToken(p: Record<string, string>) {
  assertOriginActive();
  const fail = (error: string, error_description: string) => ({ error, error_description });
  return transaction(() => {
    const row = typeof p.refresh_token === 'string' && p.refresh_token && one(`SELECT r.*, t.user_id, t.connection_ids, t.origin_key
      FROM oauth_refresh_tokens r JOIN api_tokens t ON t.id = r.token_id WHERE r.token_hash = ?`, sha256(p.refresh_token));
    if (!row || row.client_id !== p.client_id || row.origin_key !== originKey())
      return fail('invalid_grant', 'The refresh token is invalid');
    const user = getUser(row.user_id);
    if (!user || user.disabled) return fail('invalid_grant', 'The user is not active');
    // Reusing an already rotated credential revokes the entire authorization.
    if (row.consumed) {
      deleteToken(row.user_id, row.token_id);
      return fail('invalid_grant', 'Refresh token reuse detected; sign in again');
    }
    if (row.expires_at <= now()) return fail('invalid_grant', 'The refresh token has expired; sign in again');
    if (p.resource !== undefined && p.resource !== row.resource)
      return fail('invalid_target', 'resource does not match the authorization request');
    const scope = row.connection_ids === null ? 'full' : 'connections';
    if (p.scope !== undefined && p.scope !== scope)
      return fail('invalid_scope', 'scope does not match the authorization');
    const access = `${TOKEN_PREFIX}${randomToken(24)}`;
    run('UPDATE oauth_refresh_tokens SET consumed = 1 WHERE token_hash = ?', row.token_hash);
    run('UPDATE api_tokens SET token_hash = ?, prefix = ?, expires_at = ? WHERE id = ?',
      sha256(access), access.slice(0, 10), now() + ACCESS_SECONDS * 1000, row.token_id);
    const refresh = newRefresh(row.token_id, row.client_id, row.resource);
    accessChanged();
    return response(access, refresh, row.token_id, row.connection_ids !== null);
  });
}
