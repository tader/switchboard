import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import type { AuthMethod, Connection } from '../server/plugins/api.ts';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'swb-policies-'));
process.env.SWITCHBOARD_DATA_DIR = dir;
process.env.SWITCHBOARD_PUBLIC_URL = 'http://localhost';
const database = await import('../server/db.ts');
const { initDb, one, all, run } = database;
const { initKey, encrypt } = await import('../server/crypto.ts');
const { createUser, createToken } = await import('../server/users.ts');
const { plugins } = await import('../server/plugins/manager.ts');
const core = await import('../server/connection-policies.ts');
const flows = await import('../server/connections.ts');
const { admin } = await import('../server/routes/admin.ts');
const { api } = await import('../server/routes/connections.ts');
const { replaceCredential, getCredential, promoteCredential, linkCredential } = await import('../server/credentials.ts');
const { HttpError } = await import('../server/http.ts');
const { createPeer } = await import('../server/peers.ts');
initKey(); initDb();
after(async () => { database.db.close(); await fs.rm(dir, { recursive: true, force: true }); });
const owner = createUser('policy-admin', 'admin'), member = createUser('policy-member', 'user');
const method: AuthMethod = {
  id: 'fixture', name: 'Fixture',
  fields: [{ key: 'subject', label: 'Subject' }, { key: 'target', label: 'Target' }, { key: 'omitAccount', label: 'Omit account', type: 'boolean' }],
  connect({ config }) { return { credentials: { synthetic: true }, account: config.omitAccount ? undefined : { id: config.subject || 'same-account', label: 'Synthetic account' } }; },
  authorize(_req, conn) { observed = conn; },
  connectionPolicyTarget(conn) { return conn.config.target; },
  reusable: { kind: 'static', format: 'fixture-v1', context: () => 'synthetic', validate: async conn => conn.account },
};
let observed: Connection | undefined;
plugins.services.set('fixture-policy', { pluginId: 'fixture-plugin', service: { id: 'fixture-policy', name: 'Fixture', connectionPolicies: [{ key: 'confirmedWrites', label: 'Confirmed writes' }], authMethods: [method] } });
plugins.services.set('fixture-other', { pluginId: 'other-plugin', service: { id: 'fixture-other', name: 'Other', connectionPolicies: [{ key: 'confirmedWrites', label: 'Confirmed writes' }], authMethods: [method] } });
const reader = core.pluginConnectionPolicies('fixture-plugin');
const app = new Hono();
app.onError((error, c) => c.json({ error: error.message }, error instanceof HttpError ? error.status as any : 500));
app.route('/admin', admin); app.route('/api', api);
const full = createToken(owner.id, 'admin', null).secret;
const ordinary = createToken(member.id, 'member', null).secret;
async function connect(name: string, input: any = {}, actor = owner) {
  const result = await flows.startConnect(actor, { service: 'fixture-policy', name, config: { target: 'https://synthetic.invalid' }, ...input });
  assert.equal(result.status, 'connected');
  if (result.status !== 'connected') throw Error('Expected connected');
  return result.connection;
}
const row = (id: string) => one('SELECT * FROM connections WHERE id = ?', id);
const enabled = (id: string, revision = row(id).binding_revision) => reader.isEnabled('fixture-policy', id, revision, 'confirmedWrites');
function approve(id: string) { core.setConnectionPolicy(id, 'confirmedWrites', true, row(id).binding_revision); }
function request(url: string, token = full, body?: any) {
  return app.request(url, { method: body === undefined ? 'GET' : 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

test('same-account grants are per local row, strict, live and plugin/service scoped', async () => {
  const a = await connect('isolation-a'), b = await connect('isolation-b');
  assert.equal(a.account!.id, b.account!.id);
  assert.equal(reader.isCurrent('fixture-policy', a.id, a.bindingRevision!), true);
  assert.equal(enabled(a.id), false); assert.equal(enabled(b.id), false);
  approve(a.id); assert.equal(enabled(a.id), true); assert.equal(enabled(b.id), false);
  for (const value of ['true', 1, null, {}, [], undefined]) {
    assert.throws(() => core.setConnectionPolicy(a.id, 'confirmedWrites', value, a.bindingRevision), /JSON boolean/);
    assert.equal(enabled(a.id), true);
  }
  for (const value of ['1', '"true"', '{}', 'null', 'TRUE', 'broken']) {
    run('UPDATE connection_policies SET value = ? WHERE connection_id = ?', value, a.id);
    assert.equal(enabled(a.id), false);
  }
  approve(a.id);
  assert.equal(core.pluginConnectionPolicies('other-plugin').isEnabled('fixture-policy', a.id, a.bindingRevision!, 'confirmedWrites'), false);
  assert.equal(reader.isEnabled('fixture-other', a.id, a.bindingRevision!, 'confirmedWrites'), false);
  assert.equal(reader.isEnabled('fixture-policy', a.id, a.bindingRevision!, 'undeclared'), false);
  assert.equal(enabled(a.id, 'stale'), false);
  assert.equal(reader.isCurrent('fixture-policy', a.id, 'stale'), false);
  core.setConnectionPolicy(a.id, 'confirmedWrites', false, a.bindingRevision);
  assert.equal(enabled(a.id, a.bindingRevision), false);
  approve(b.id); assert.equal(enabled(b.id), true); assert.equal(enabled(a.id), false);
  const loaded = flows.loadConnection(owner.id, a.id);
  await loaded.method.authorize({ method: 'GET', url: new URL('https://synthetic.invalid'), headers: new Headers() }, loaded.conn, {});
  assert.equal(observed!.bindingRevision, a.bindingRevision);
  assert.equal(observed!.id, a.id);
});

test('admin endpoints enforce role/token boundaries and visible status follows existing connection access', async () => {
  const a = await connect('visible-a'), b = await connect('visible-b');
  const other = await connect('member-row', {}, member);
  approve(other.id);
  const restricted = createToken(owner.id, 'restricted', [a.id]).secret;
  const endpoint = `/admin/connections/${a.id}/policies/confirmedWrites`;
  const body = { value: true, bindingRevision: a.bindingRevision };
  for (const token of [ordinary, restricted]) {
    assert.equal((await request('/admin/services/fixture-policy/connection-policies', token)).status, 403);
    assert.equal((await request(endpoint, token, body)).status, 403);
  }
  assert.equal((await request(endpoint, full, body)).status, 200);
  assert.equal((await request(endpoint, full, { ...body, bindingRevision: 'stale' })).status, 409);
  assert.equal((await request(endpoint, full, { ...body, value: 'true' })).status, 400);
  assert.equal((await request(endpoint, full, { value: true })).status, 400);
  assert.equal((await request('/admin/connections/missing/policies/confirmedWrites', full, body)).status, 404);
  const response = await request('/admin/services/fixture-policy/connection-policies');
  const data = await response.json() as any;
  assert.ok(data.connections.some((item: any) => item.id === other.id && item.owner === member.username));
  assert.ok(!/credentials|config|synthetic.invalid/.test(JSON.stringify(data)));
  const limited = await (await request('/api/connections', restricted)).json() as any[];
  assert.deepEqual(limited.map(item => item.id), [a.id]);
  assert.equal(limited[0].connectionPolicies.confirmedWrites, true);
  assert.equal((await request(`/api/connections/${b.id}`, restricted)).status, 403);
  const visible = await (await request('/api/connections', ordinary)).json() as any[];
  assert.ok(visible.every(item => item.id === other.id));
  assert.equal(visible[0].connectionPolicies.confirmedWrites, true);
});

test('rename, refresh and proven reconnect preserve; changed/uncertain account or target revoke with stale save rejection', async () => {
  const a = await connect('lifecycle'); approve(a.id);
  flows.renameConnection(owner.id, a.id, 'renamed');
  flows.saveCredentials(a.id, { refreshed: true });
  assert.equal(enabled(a.id, a.bindingRevision), true);
  await connect('renamed', { connection: a.id });
  assert.equal(enabled(a.id, a.bindingRevision), true);
  for (const config of [
    { target: 'https://changed.invalid' },
    { target: 'https://changed.invalid', subject: 'changed-account' },
    { target: 'https://changed.invalid', omitAccount: true },
  ]) {
    const old = row(a.id).binding_revision; approve(a.id);
    await connect('renamed', { connection: a.id, config });
    assert.notEqual(row(a.id).binding_revision, old);
    assert.equal(enabled(a.id), false); assert.equal(enabled(a.id, old), false);
    assert.throws(() => core.setConnectionPolicy(a.id, 'confirmedWrites', true, old), /binding changed/);
  }
  const uncertain = await connect('no-evidence'); approve(uncertain.id);
  const target = method.connectionPolicyTarget; delete method.connectionPolicyTarget;
  try { await connect('no-evidence', { connection: uncertain.id }); } finally { method.connectionPolicyTarget = target; }
  assert.equal(enabled(uncertain.id), false);
  // An omitted fresh account retains the old display ID, but is not continuity evidence.
  const retained = await connect('retained-display');
  await connect('retained-display', { connection: retained.id, config: { target: 'https://synthetic.invalid', omitAccount: true } });
  assert.equal(row(retained.id).account_id, 'same-account');
  approve(retained.id); const unverifiedRevision = row(retained.id).binding_revision;
  await connect('retained-display', { connection: retained.id });
  assert.equal(enabled(retained.id), false);
  assert.notEqual(row(retained.id).binding_revision, unverifiedRevision);
});

test('shared replacement revokes every linked row atomically; routine refresh preserves grants', async () => {
  const a = await connect('shared-a'), b = await connect('shared-b');
  const source = await promoteCredential(owner, a.id, 'Synthetic credential');
  await linkCredential(owner, b.id, source.id);
  approve(a.id); approve(b.id);
  const revision = row(a.id).binding_revision;
  replaceCredential(getCredential(owner.id, source.id), { refreshed: true });
  assert.equal(enabled(a.id), true); assert.equal(enabled(b.id), true);
  const before = getCredential(owner.id, source.id);
  database.db.exec("CREATE TRIGGER fixture_abort_policy_delete BEFORE DELETE ON connection_policies BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END");
  try { assert.throws(() => replaceCredential(before, { replacement: true }, undefined, undefined, true), /fixture rollback/); }
  finally { database.db.exec('DROP TRIGGER fixture_abort_policy_delete'); }
  assert.equal(getCredential(owner.id, source.id).version, before.version);
  assert.equal(row(a.id).binding_revision, revision); assert.equal(enabled(a.id), true);
  replaceCredential(before, { replacement: true }, undefined, undefined, true);
  assert.notEqual(row(a.id).binding_revision, revision);
  assert.equal(enabled(a.id), false); assert.equal(enabled(b.id), false);
  assert.equal(all('SELECT * FROM connection_policies WHERE connection_id IN (?,?)', a.id, b.id).length, 0);
});

test('a failed reconnect rolls back binding rotation and grant removal with the account/target update', async () => {
  const a = await connect('rollback-reconnect'); approve(a.id);
  database.db.exec(`CREATE TRIGGER fixture_abort_reconnect BEFORE UPDATE OF config_enc ON connections WHEN OLD.id = '${a.id}' BEGIN SELECT RAISE(ABORT, 'fixture reconnect rollback'); END`);
  try { await assert.rejects(connect('rollback-reconnect', { connection: a.id, config: { target: 'https://changed.invalid', subject: 'changed' } }), /fixture reconnect rollback/); }
  finally { database.db.exec('DROP TRIGGER fixture_abort_reconnect'); }
  assert.equal(enabled(a.id, a.bindingRevision), true);
  assert.equal(row(a.id).account_id, 'same-account');
  assert.equal(row(a.id).binding_revision, a.bindingRevision);
});

test('deletion/recreation cannot inherit a grant or accept the old revision, even with reused ID', async () => {
  const a = await connect('deleted'); approve(a.id);
  await flows.deleteConnection(owner.id, a.id);
  assert.equal(reader.isEnabled('fixture-policy', a.id, a.bindingRevision!, 'confirmedWrites'), false);
  assert.equal(one('SELECT * FROM connection_policies WHERE connection_id = ?', a.id), undefined);
  run('INSERT INTO connections(id,user_id,name,service_id,method_id,config_enc,credentials_enc,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)', a.id, owner.id, 'recreated', 'fixture-policy', 'fixture', encrypt({}), encrypt({}), Date.now(), Date.now());
  assert.notEqual(row(a.id).binding_revision, a.bindingRevision);
  assert.equal(enabled(a.id), false);
  assert.throws(() => core.setConnectionPolicy(a.id, 'confirmedWrites', true, a.bindingRevision), /binding changed/);
});

test('imported peer handles and unavailable support cannot authorize local dispatch', async () => {
  const a = await connect('peer-placeholder'); approve(a.id);
  const { peer } = createPeer('Synthetic peer', owner.id);
  run('UPDATE connections SET peer_id = ?, remote_connection_id = ? WHERE id = ?', peer.id, 'synthetic-remote', a.id);
  assert.equal(enabled(a.id), false);
  assert.equal(reader.isCurrent('fixture-policy', a.id, a.bindingRevision!), false);
  assert.ok(!core.adminConnectionPolicies('fixture-policy').connections.some(item => item.id === a.id));
  assert.throws(() => core.setConnectionPolicy(a.id, 'confirmedWrites', true, a.bindingRevision), /Local connection not found/);
  const b = await connect('support-unavailable'); approve(b.id);
  const service = plugins.services.get('fixture-policy')!;
  plugins.services.delete('fixture-policy');
  try { assert.equal(enabled(b.id), false); assert.equal(reader.isCurrent('fixture-policy', b.id, b.bindingRevision!), false); }
  finally { plugins.services.set('fixture-policy', service); }
});

test('captured bindings and live revocation gate each synthetic mutation release', async () => {
  const a = await connect('dispatch-a'), b = await connect('dispatch-b'); approve(a.id);
  let releases = 0;
  const release = (id: string, revision: string) => {
    if (!reader.isEnabled('fixture-policy', id, revision, 'confirmedWrites')) return false;
    releases++; return true;
  };
  assert.equal(release(b.id, b.bindingRevision!), false); assert.equal(releases, 0);
  assert.equal(release(a.id, a.bindingRevision!), true); assert.equal(releases, 1);
  core.setConnectionPolicy(a.id, 'confirmedWrites', false, a.bindingRevision);
  assert.equal(release(a.id, a.bindingRevision!), false); assert.equal(releases, 1);
  approve(a.id);
  await connect('dispatch-a', { connection: a.id, config: { target: 'https://rebound.invalid' } });
  approve(a.id);
  assert.equal(release(a.id, a.bindingRevision!), false); assert.equal(releases, 1);
  assert.equal(reader.isCurrent('fixture-policy', a.id, a.bindingRevision!), false);
});

test('additive migration starts legacy rows disabled; repeated startup preserves explicit grants and revocations', async () => {
  // Rehearse the preceding schema on this isolated synthetic database.
  const version = one('PRAGMA user_version').user_version;
  run('INSERT INTO plugins(id,settings_enc) VALUES(?,?)', 'fixture-plugin', encrypt({ legacyWrites: true }));
  database.db.exec(`DROP TRIGGER connection_binding_revision; DROP TABLE connection_policies; ALTER TABLE connections DROP COLUMN binding_revision; ALTER TABLE connections DROP COLUMN policy_identity_enc; PRAGMA user_version = ${version - 1}`);
  database.db.close(); initDb();
  const rows = all('SELECT * FROM connections');
  for (const item of rows) { assert.ok(item.binding_revision); assert.equal(enabled(item.id), false); }
  const a = rows[0], b = rows[1]; approve(a.id);
  core.setConnectionPolicy(b.id, 'confirmedWrites', false, b.binding_revision);
  database.db.close(); initDb();
  assert.equal(enabled(a.id), true); assert.equal(enabled(b.id), false);
  assert.equal(row(a.id).binding_revision, a.binding_revision);
});
