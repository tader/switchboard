import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-refresh-test-'));
process.env.SWITCHBOARD_DATA_DIR = root;
process.env.SWITCHBOARD_PUBLIC_URL = 'http://127.0.0.1:8779';
process.env.SWITCHBOARD_UPDATE_CHECKS = 'false';
const database = await import('../server/db.ts');
const { initDb, one, run } = database;
const users = await import('../server/users.ts');
const { sha256 } = await import('../server/crypto.ts');
const { tokenEndpoint, authorizationServerMetadata } = await import('../server/routes/provider.ts');
const { requestOrigin } = await import('../server/request-origin.ts');
initDb();
after(() => { database.db.close(); fs.rmSync(root, { recursive: true, force: true }); });
const resource = 'http://127.0.0.1:8779/mcp';
const client = 'https://client.example';
const post = async (data: Record<string, string>) => {
  const res = await tokenEndpoint.request('http://localhost/', { method: 'POST', body: new URLSearchParams(data) });
  return { status: res.status, data: await res.json(), cache: res.headers.get('cache-control') };
};
let counter = 0;
async function issue(ids: string[] | null = ['synthetic-connection']) {
  const user = users.createUser(`oauth-user-${++counter}`, 'user');
  const code = crypto.randomBytes(24).toString('hex');
  const verifier = crypto.randomBytes(32).toString('base64url');
  run(`INSERT INTO oauth_codes (code_hash, user_id, client_id, redirect_uri, code_challenge, token_name, connection_ids, expires_at, resource, client_name, origin_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, sha256(code), user.id, client, `${client}/callback`,
    crypto.createHash('sha256').update(verifier).digest('base64url'), 'Synthetic client', ids === null ? null : JSON.stringify(ids),
    Date.now() + 60000, resource, 'Synthetic client', 'local');
  const result = await post({ grant_type: 'authorization_code', client_id: client, redirect_uri: `${client}/callback`, code, code_verifier: verifier, resource });
  assert.equal(result.status, 200);
  assert.equal(result.cache, 'no-store');
  assert.equal(result.data.expires_in, 3600);
  assert.ok(result.data.refresh_token);
  return { ...result.data, user };
}
const renew = (token: any, extra: Record<string, string> = {}) => post({ grant_type: 'refresh_token', client_id: client, refresh_token: token.refresh_token, ...extra });

test('expiry and renewal preserve grant identity, current permissions and audience', async () => {
  const issued = await issue();
  assert.ok(users.tokenUser(issued.access_token));
  assert.equal(users.tokenUser(issued.refresh_token), undefined);
  const stored = one('SELECT * FROM oauth_refresh_tokens WHERE token_id = ?', issued.token_id);
  assert.equal(stored.token_hash, sha256(issued.refresh_token));
  assert.ok(!JSON.stringify(stored).includes(issued.refresh_token));
  run('UPDATE api_tokens SET expires_at = 1 WHERE id = ?', issued.token_id);
  assert.equal(users.tokenUser(issued.access_token), undefined);
  const [listed] = users.listTokens(issued.user.id);
  assert.equal(listed.expiresAt, 1);
  assert.equal(listed.refreshExpiresAt, stored.expires_at);
  assert.ok(!JSON.stringify(listed).includes(stored.token_hash));
  users.updateToken(issued.user.id, issued.token_id, { connectionIds: [] });
  const next = await renew(issued, { resource });
  assert.equal(next.status, 200);
  assert.equal(next.data.token_id, issued.token_id);
  assert.equal(next.data.expires_in, 3600);
  assert.notEqual(next.data.refresh_token, issued.refresh_token);
  const authenticated = users.tokenUser(next.data.access_token)!;
  assert.equal(authenticated.token.audience, 'mcp');
  assert.deepEqual(authenticated.token.connectionIds, []);
  assert.equal((await renew(next.data)).status, 200);
  run('UPDATE oauth_refresh_tokens SET expires_at = 123 WHERE token_id = ? AND consumed = 0', issued.token_id);
  const tokens = users.listTokens(issued.user.id);
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].refreshExpiresAt, 123, 'show the expired replacement and ignore consumed tokens');
});

test('client, resource, scope and origin cannot be changed during refresh', async () => {
  const issued = await issue();
  assert.equal((await renew(issued, { client_id: 'https://other.example' })).data.error, 'invalid_grant');
  assert.equal((await renew(issued, { resource: 'https://other.example/mcp' })).data.error, 'invalid_target');
  assert.equal((await renew(issued, { scope: 'full' })).data.error, 'invalid_scope');
  const origin = { url: 'https://shared.example', generation: 'another', mode: 'stable' as const, signal: new AbortController().signal };
  assert.equal((await requestOrigin.run(origin, () => renew(issued))).data.error, 'invalid_grant');
  assert.equal((await renew(issued)).status, 200, 'invalid attempts do not consume the credential');
});

test('rotation invalidates old access tokens; refresh replay revokes the grant', async () => {
  const issued = await issue(null);
  const next = await renew(issued);
  assert.equal(next.data.scope, 'full');
  assert.equal(users.tokenUser(issued.access_token), undefined);
  assert.ok(users.tokenUser(next.data.access_token));
  assert.equal((await renew(issued)).data.error, 'invalid_grant');
  assert.equal(users.tokenUser(next.data.access_token), undefined);
  assert.equal((await renew(next.data)).data.error, 'invalid_grant');
  assert.equal(one('SELECT count(*) AS n FROM oauth_refresh_tokens WHERE token_id = ?', issued.token_id).n, 0);
});

test('revoked, disabled, expired and deleted authorizations cannot renew', async () => {
  const revoked = await issue();
  users.deleteToken(revoked.user.id, revoked.token_id);
  assert.equal((await renew(revoked)).status, 400);
  const disabled = await issue();
  users.updateUser(disabled.user.id, { disabled: true });
  assert.equal((await renew(disabled)).status, 400);
  const expired = await issue();
  run('UPDATE oauth_refresh_tokens SET expires_at = 0 WHERE token_id = ?', expired.token_id);
  assert.equal((await renew(expired)).status, 400);
  const deleted = await issue();
  run('DELETE FROM users WHERE id = ?', deleted.user.id);
  assert.equal((await renew(deleted)).status, 400);
  assert.equal((await post({ grant_type: 'refresh_token', client_id: client })).status, 400);
});

test('upgrade preserves existing non-expiring tokens and adds refresh storage', () => {
  const user = users.createUser('legacy-token-user', 'user');
  const legacy = users.createToken(user.id, 'Existing authorization', null);
  const version = one('PRAGMA user_version').user_version;
  database.db.exec(`DROP TRIGGER client_role_disconnect; DROP TRIGGER client_role_scope;
    DROP INDEX token_role; ALTER TABLE api_tokens DROP COLUMN role_id; ALTER TABLE oauth_codes DROP COLUMN role_id; DROP TABLE client_roles;
    DROP TABLE plugin_approvals; DROP TRIGGER local_caller_revocation; DROP TABLE local_caller_epochs; DROP TABLE outbound_changes; DROP TABLE outbound_authorities; DROP TABLE oauth_refresh_tokens; PRAGMA user_version = ${version - 5}`);
  database.db.close();
  initDb();
  assert.equal(one('PRAGMA user_version').user_version, version);
  assert.equal(users.tokenUser(legacy.secret)!.token.expiresAt, null);
  assert.equal(users.listTokens(user.id)[0].refreshExpiresAt, null);
  assert.deepEqual(authorizationServerMetadata().grant_types_supported, ['authorization_code', 'refresh_token']);
});
