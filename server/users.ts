import { recordFolderAccessChange } from './folder-access-changes.ts';
import { assertOriginActive, originKey, requestOrigin } from './request-origin.ts';
import { accessChanged } from './access-events.ts';
import { all, db, now, one, run } from './db.ts';
import { hashPassword, randomId, randomToken, sha256, verifyPassword } from './crypto.ts';
import { config } from './config.ts';
import { badRequest, notFound } from './http.ts';
import { connectionChanged } from './connection-events.ts';

export type Role = 'admin' | 'user';

export interface User {
  id: string;
  username: string;
  role: Role;
  disabled: boolean;
  hasPassword: boolean;
  createdAt: number;
}

/** Prefix of API tokens. Tokens from before the rename to Switchboard start with "hub_". */
export const TOKEN_PREFIX = 'swb_';
export const isApiToken = (s: string | undefined): s is string => !!s && (s.startsWith(TOKEN_PREFIX) || s.startsWith('hub_'));

export interface ApiToken {
  id: string;
  name: string;
  prefix: string;
  connectionIds: string[] | null;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  /** "mcp" for tokens an MCP client got through OAuth: only valid at /mcp. */
  audience: string | null;
  /** The app that got the token through OAuth, if any. */
  clientName: string | null;
}

const toUser = (r: any): User => ({
  id: r.id,
  username: r.username,
  role: r.role,
  disabled: !!r.disabled,
  hasPassword: !!r.password_hash,
  createdAt: r.created_at,
});

const USERNAME = /^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,63}$/;

export function listUsers(): (User & { connections: number })[] {
  return all(
    `SELECT u.*, (SELECT COUNT(*) FROM connections c WHERE c.user_id = u.id) AS connections
     FROM users u WHERE COALESCE(u.peer_shadow, 0) = 0 ORDER BY u.username COLLATE NOCASE`,
  ).map((r) => ({ ...toUser(r), connections: r.connections }));
}


export function getUser(id: string): User | undefined {
  const r = one('SELECT * FROM users WHERE id = ?', id);
  return r && toUser(r);
}

export function createUser(username: string, role: Role): User {
  username = username.trim();
  if (!USERNAME.test(username)) throw badRequest('Usernames may contain letters, digits, ".", "_", "@" and "-"');
  if (one('SELECT 1 FROM users WHERE username = ?', username)) throw badRequest('That username is taken');
  const id = randomId('u');
  run('INSERT INTO users (id, username, role, created_at) VALUES (?, ?, ?, ?)', id, username, role, now());
  return getUser(id)!;
}

export function updateUser(id: string, patch: { role?: Role; disabled?: boolean; username?: string }) {
  const user = getUser(id);
  if (!user) throw notFound();
  if (patch.username !== undefined && patch.username !== user.username) {
    if (!USERNAME.test(patch.username)) throw badRequest('Invalid username');
    if (one('SELECT 1 FROM users WHERE username = ? AND id != ?', patch.username, id)) throw badRequest('That username is taken');
    run('UPDATE users SET username = ? WHERE id = ?', patch.username, id);
  }
  const demoting = (patch.role === 'user' || patch.disabled) && user.role === 'admin';
  if (demoting && activeAdminCount(id) === 0) throw badRequest('At least one active administrator is required');
  if (patch.role) run('UPDATE users SET role = ? WHERE id = ?', patch.role, id);
  if (patch.disabled !== undefined) {
    run('UPDATE users SET disabled = ? WHERE id = ?', patch.disabled ? 1 : 0, id);
    if (patch.disabled) { run('DELETE FROM sessions WHERE user_id = ?', id); connectionChanged(); }
  }
  return getUser(id)!;
}

function activeAdminCount(excludeId: string) {
  return one<{ n: number }>(
    `SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0 AND password_hash IS NOT NULL AND id != ?`,
    excludeId,
  )!.n;
}

export async function deleteUser(id: string) {
  const user = getUser(id);
  if (!user) throw notFound();
  if (user.role === 'admin' && activeAdminCount(id) === 0) throw badRequest('At least one active administrator is required');
  connectionChanged();
  const { cancelFlow, deleteConnection } = await import('./connections.ts');
  const { collectBrowserProfile } = await import('./browser-profiles.ts');
  for (const flow of all('SELECT id FROM connect_flows WHERE user_id = ?', id)) await cancelFlow(flow.id, user, true);
  for (const row of all('SELECT id FROM connections WHERE user_id = ? AND peer_id IS NULL', id)) await deleteConnection(id, row.id);
  run('DELETE FROM connections WHERE user_id = ?', id);
  for (const row of all('SELECT id FROM browser_profiles WHERE user_id = ?', id)) await collectBrowserProfile(row.id);
  run('DELETE FROM credentials WHERE user_id = ?', id);
  run('DELETE FROM users WHERE id = ?', id);
}

// --- passwords & sessions ---

export function setPassword(userId: string, password: string) {
  if (password.length < 8) throw badRequest('Use at least 8 characters');
  run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(password), userId);
}

export function checkLogin(username: string, password: string): User | undefined {
  const r = one('SELECT * FROM users WHERE username = ?', username.trim());
  // Hash anyway so timing does not reveal whether the user exists.
  const ok = verifyPassword(password, r?.password_hash ?? 'scrypt$AAAAAAAAAAAAAAAAAAAAAA==$' + 'A'.repeat(86) + '==');
  if (!r || !ok || r.disabled) return undefined;
  return toUser(r);
}

export function createSession(userId: string): string {
  assertOriginActive();
  const token = randomToken();
  run(
    'INSERT INTO sessions (token_hash, user_id, expires_at, created_at, origin_key) VALUES (?, ?, ?, ?, ?)',
    sha256(token), userId, now() + config.sessionTtlSecs * 1000, now(), originKey(),
  );
  return token;
}

export function sessionUser(token: string): User | undefined {
  if (requestOrigin.getStore()?.signal.aborted) return;
  const r = one(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ? AND u.disabled = 0 AND COALESCE(s.origin_key, 'local') = ?`,
    sha256(token), now(), originKey(),
  );
  return r && toUser(r);
}

export function deleteSession(token: string) {
  run("DELETE FROM sessions WHERE token_hash = ? AND COALESCE(origin_key, 'local') = ?", sha256(token), originKey());
  accessChanged();
}

export function deleteOtherSessions(userId: string, keepToken?: string) {
  run('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?', userId, keepToken ? sha256(keepToken) : '');
  accessChanged();
}

// --- invites (one-time links to set a password) ---

export function createInvite(userId: string, validHours = 72, purpose: 'invite' | 'initial-setup' | 'local-recovery' = 'invite'): { url: string; expiresAt: number } {
  const token = randomToken();
  const expiresAt = now() + validHours * 3600_000;
  run('DELETE FROM invites WHERE user_id = ?', userId);
  run('INSERT INTO invites (token_hash, user_id, expires_at, created_at, purpose) VALUES (?, ?, ?, ?, ?)', sha256(token), userId, expiresAt, now(), purpose);
  return { url: `${config.publicUrl}/invite#${token}`, expiresAt };
}

/** Recovery never resurrects disabled users or permits peer-shadow accounts. */
function eligibleInvite(token: string): { user: User; purpose: string } | undefined {
  const r = one(
    `SELECT u.*, i.purpose AS invite_purpose FROM invites i JOIN users u ON u.id = i.user_id
     WHERE i.token_hash = ? AND i.expires_at > ?`, sha256(token), now(),
  );
  if (!r) return;
  if (requestOrigin.getStore() && r.invite_purpose !== 'invite') return;
  if (r.invite_purpose === 'local-recovery' && (r.disabled || r.peer_shadow)) return;
  if (r.invite_purpose === 'initial-setup' && one('SELECT 1 FROM users WHERE password_hash IS NOT NULL')) return;
  return { user: toUser(r), purpose: r.invite_purpose };
}
export function inviteUser(token: string): User | undefined { return eligibleInvite(token)?.user; }
export function inviteAllowsUsername(token: string): boolean { return eligibleInvite(token)?.purpose === 'initial-setup'; }

export function acceptInvite(token: string, password: string, username?: string): User {
  // Consume and modify atomically; failures leave the invite and account unchanged.
  db.exec('BEGIN IMMEDIATE');
  let accepted: User;
  try {
    const invite = eligibleInvite(token);
    if (!invite) throw badRequest('This link is invalid or has expired');
    const { user, purpose } = invite;
    if (typeof password !== 'string' || password.length < 8) throw badRequest('Use at least 8 characters');
    if (username !== undefined) {
      if (purpose !== 'initial-setup' || typeof username !== 'string') throw badRequest('Username cannot be changed with this link');
      updateUser(user.id, { username: username.trim() });
    }
    setPassword(user.id, password);
    run('DELETE FROM invites WHERE user_id = ?', user.id);
    run('DELETE FROM sessions WHERE user_id = ?', user.id);
    if (purpose !== 'local-recovery') run('UPDATE users SET disabled = 0 WHERE id = ?', user.id);
    if (purpose === 'local-recovery') recordLocalRecovery(user.id, 'local-recovery-completed');
    accepted = getUser(user.id)!;
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  accessChanged();
  return accepted;
}
function recordLocalRecovery(userId: string, event: 'local-recovery-requested' | 'local-recovery-completed') {
  run('INSERT INTO account_security_events(user_id, event, created_at) VALUES (?, ?, ?)', userId, event, now());
}
/** Caller must enforce the private managed-runtime IPC boundary. No HTTP route calls this. */
export function createLocalRecoveryInvite(userId: string): { url: string; expiresAt: number } {
  db.exec('BEGIN IMMEDIATE');
  try {
    const user = getUser(userId);
    if (!user || user.disabled || !listUsers().some(u => u.id === userId)) throw badRequest('Account unavailable');
    const invite = createInvite(userId, 1 / 6, 'local-recovery');
    recordLocalRecovery(userId, 'local-recovery-requested');
    db.exec('COMMIT'); return invite;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

export function pendingInvites(): Map<string, number> {
  return new Map(all('SELECT user_id, expires_at FROM invites WHERE expires_at > ?', now()).map((r) => [r.user_id, r.expires_at]));
}

/** On start: make sure an administrator can sign in, otherwise print a setup link. */
export function ensureAdmin(): string | undefined {
  const ready = one(`SELECT 1 FROM users WHERE role = 'admin' AND disabled = 0 AND password_hash IS NOT NULL`);
  if (ready) return;
  let admin = one('SELECT * FROM users WHERE username = ?', config.adminUsername);
  if (!admin) admin = { id: createUser(config.adminUsername, 'admin').id };
  run(`UPDATE users SET role = 'admin', disabled = 0 WHERE id = ?`, admin.id);
  return createInvite(admin.id, 24, one('SELECT 1 FROM users WHERE password_hash IS NOT NULL') ? 'local-recovery' : 'initial-setup').url;
}

// --- API tokens ---

const toToken = (r: any): ApiToken => ({
  id: r.id,
  name: r.name,
  prefix: r.prefix,
  connectionIds: r.connection_ids ? JSON.parse(r.connection_ids) : null,
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at,
  expiresAt: r.expires_at,
  audience: r.audience ?? null,
  clientName: r.client_name ?? null,
});

export function listTokens(userId: string): ApiToken[] {
  return all('SELECT * FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC', userId).map(toToken);
}

export function createToken(
  userId: string,
  name: string,
  connectionIds: string[] | null,
  expiresInDays?: number | null,
  opts: { audience?: string | null; clientName?: string | null; originKey?: string } = {},
) {
  assertOriginActive();
  name = name.trim();
  if (!name) throw badRequest('Give the token a name');
  const secret = `${TOKEN_PREFIX}${randomToken(24)}`;
  const id = randomId('t');
  const expiresAt = expiresInDays ? now() + expiresInDays * 86400_000 : null;
  run(
    `INSERT INTO api_tokens (id, user_id, name, token_hash, prefix, connection_ids, created_at, expires_at, audience, client_name, origin_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, userId, name, sha256(secret), secret.slice(0, 10), connectionIds ? JSON.stringify(connectionIds) : null, now(), expiresAt, opts.audience ?? null, opts.clientName ?? null, opts.originKey ?? (opts.audience === 'mcp' ? originKey() : null),
  );
  return { token: toToken(one('SELECT * FROM api_tokens WHERE id = ?', id)), secret };
}

export function updateToken(userId: string, id: string, patch: { name?: string; connectionIds?: string[] | null }) {
  if (!one('SELECT 1 FROM api_tokens WHERE id = ? AND user_id = ?', id, userId)) throw notFound();
  db.exec('BEGIN IMMEDIATE');
  try {
    if (patch.name !== undefined) run('UPDATE api_tokens SET name = ? WHERE id = ?', patch.name.trim(), id);
    if (patch.connectionIds !== undefined) {
      if (patch.connectionIds !== null) {
        retireTokenFolderGrants(userId, id, patch.connectionIds);
        run(`DELETE FROM received_folder_token_grants WHERE token_id = ?
          AND connection_id NOT IN (SELECT value FROM json_each(?))`, id, JSON.stringify(patch.connectionIds));
      }
      run('UPDATE api_tokens SET connection_ids = ? WHERE id = ?', patch.connectionIds ? JSON.stringify(patch.connectionIds) : null, id);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  accessChanged();
  return toToken(one('SELECT * FROM api_tokens WHERE id = ?', id));
}

function retireTokenFolderGrants(userId: string, id: string, retainedIds: string[]) {
  const retained = new Set(retainedIds);
  const grants = all<{ connection_id: string; revision: string; display_label: string | null }>(
    `SELECT g.connection_id, f.revision, f.display_label FROM folder_root_token_grants g
     JOIN api_tokens t ON t.id = g.token_id
     JOIN folder_connection_settings f ON f.connection_id = g.connection_id WHERE t.id = ? AND t.user_id = ?`, id, userId);
  for (const grant of grants) {
    if (retained.has(grant.connection_id)) continue;
    run('DELETE FROM folder_root_token_grants WHERE token_id = ? AND connection_id = ?', id, grant.connection_id);
    run('UPDATE folder_connection_settings SET revision = ? WHERE connection_id = ?', randomToken(), grant.connection_id);
    recordFolderAccessChange(userId, grant.connection_id, grant.display_label ?? 'Local folder',
      'reduce', grant.revision, true, 'token:' + id);
  }
}

export function deleteToken(userId: string, id: string) {
  db.exec('BEGIN IMMEDIATE');
  try {
    retireTokenFolderGrants(userId, id, []);
    run('DELETE FROM api_tokens WHERE id = ? AND user_id = ?', id, userId);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  accessChanged();
}

export function retireOriginTokens(origin: string) {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const token of all<{ id: string; user_id: string }>('SELECT id,user_id FROM api_tokens WHERE origin_key = ?', origin)) {
      retireTokenFolderGrants(token.user_id, token.id, []);
    }
    run('DELETE FROM api_tokens WHERE origin_key = ?', origin);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function tokenUser(secret: string): { user: User; token: ApiToken } | undefined {
  const r = one('SELECT * FROM api_tokens WHERE token_hash = ?', sha256(secret));
  if (!r || (r.expires_at && r.expires_at < now())) return;
  if ((r.origin_key || r.audience === 'mcp') && (r.origin_key ?? 'local') !== originKey()) return;
  if (requestOrigin.getStore()?.signal.aborted) return;
  const user = getUser(r.user_id);
  if (!user || user.disabled) return;
  // Avoid a write per request.
  if (!r.last_used_at || now() - r.last_used_at > 60_000) run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', now(), r.id);
  return { user, token: toToken(r) };
}
