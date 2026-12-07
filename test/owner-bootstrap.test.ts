import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { request } from 'node:http';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';

test('owner bootstrap stops at Connect without a profile, flow, connection or upstream request', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'owner-bootstrap-'));
  process.env.SWITCHBOARD_DATA_DIR = dir;
  process.env.SWITCHBOARD_PUBLIC_URL = 'http://127.0.0.1';
  process.env.SWITCHBOARD_WATCH_PLUGINS = 'false';
  process.env.SWITCHBOARD_BUILTIN_PLUGINS_DIR = path.join(dir, 'no-builtins');
  const fixture = path.join(dir, 'plugins/fixture');
  await fs.mkdir(fixture, { recursive: true });
  await fs.writeFile(path.join(fixture, 'plugin.json'), JSON.stringify({ id: 'fixture', name: 'Fixture', version: '1.0.0' }));
  await fs.writeFile(path.join(fixture, 'index.js'), `
    export default ctx => {
      if (!ctx.capabilities?.freshLocalBrowserProfiles || !ctx.capabilities?.ownerBootstrapPreflight) throw Error('Missing capability');
      const legacy = { id: 'legacy', name: 'Legacy', authorize() {}, connect: () => ({ credentials: {}, account: { id: 'fixture-account' } }) };
      const browser = {
        ...legacy, id: 'browser', browserProfile: { freshLocal: true },
        connect({ browserProfile }) {
          if (!browserProfile?.id) throw Error('Missing fresh profile');
          return { device: { browser: true, instructions: 'Browser fixture' }, pending: {} };
        },
      };
      const bootstrap = {
        ...browser, id: 'bootstrap', ownerBootstrap: { acknowledgementField: 'acknowledged' },
        fields: [{ key: 'acknowledged', label: 'Acknowledge', type: 'boolean', default: true }],
        async connect() { await fetch('https://resource.invalid'); },
      };
      const privateMethod = { ...legacy, id: 'private', privateManagement: true, beforeDelete() { throw Error('Unexpected delete'); } };
      return { services: [{ id: 'fixture', name: 'Fixture', baseUrl: 'https://resource.invalid',
        authMethods: [privateMethod, legacy, browser, bootstrap, { ...bootstrap, id: 'no-fresh-profile', browserProfile: {} }],
      }, { id: 'private-only', name: 'Private only', baseUrl: 'https://resource.invalid', authMethods: [privateMethod] }] };
    };
  `);
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('Outbound networking disabled'); });
  const { initKey } = await import('../server/crypto.ts');
  const database = await import('../server/db.ts');
  const { initDb, all, run } = database;
  const { createUser, createSession, createToken, deleteUser, setPassword, updateToken } = await import('../server/users.ts');
  const { plugins } = await import('../server/plugins/manager.ts');
  const { api } = await import('../server/routes/connections.ts');
  const { cancelFlow, classifyPrivateConnection, completeRedirect, deleteConnection, listServices, pollDevice } = await import('../server/connections.ts');
  const { setConnectionShares } = await import('../server/peer-settings.ts');
  const { encrypt } = await import('../server/crypto.ts');
  const { HttpError } = await import('../server/http.ts');
  const { requestOrigin } = await import('../server/request-origin.ts');
  const { createPeer, remoteServiceId } = await import('../server/peers.ts');
  initKey();
  initDb();
  t.after(async () => { await plugins.stop(); database.db.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await plugins.start();
  const user = createUser('owner', 'admin');
  setPassword(user.id, 'test password');
  const peer = createPeer('Synthetic peer', user.id);
  const cookie = 'switchboard_session=' + createSession(user.id);
  const bearer = 'Bearer ' + createToken(user.id, 'Full access', null).secret;
  const app = new Hono();
  app.onError((error, c) => c.json({ error: error.message }, error instanceof HttpError ? error.status as 400 : 500));
  app.route('/api', api);
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  const body = { service: 'fixture', method: 'bootstrap', config: { acknowledged: true } };
  function connect(input: object = body, headers = {}, route = '/api/connections', method = 'POST') {
    const payload = JSON.stringify(input);
    return new Promise<{ status: number; data: any }>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path: route, method,
        headers: { cookie, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...headers } }, res => {
        let data = '';
        res.setEncoding('utf8').on('data', chunk => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode!, data: JSON.parse(data) }));
        res.on('error', reject);
      });
      req.on('error', reject).end(payload);
    });
  }

  assert.deepEqual(await connect(), { status: 503, data: { stage: 'handoff_unavailable' } });
  const denied = { status: 403, data: { stage: 'denied' } };
  assert.deepEqual(await connect(body, { authorization: bearer }), denied);
  assert.deepEqual(await connect(body, { host: 'public.invalid' }), denied);
  assert.equal((await connect(body, { 'sec-fetch-site': 'cross-site' })).status, 403);
  const publicOrigin = { url: 'https://public.invalid', generation: 'fixture', mode: 'stable' as const, signal: new AbortController().signal };
  const publicCookie = requestOrigin.run(publicOrigin, () => '__Host-switchboard_session=' + createSession(user.id));
  const publicResponse = await requestOrigin.run(publicOrigin, () => app.request('http://127.0.0.1/api/connections', {
    method: 'POST',
    headers: { cookie: publicCookie, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }, { incoming: { socket: { remoteAddress: '127.0.0.1' } } }));
  assert.equal(publicResponse.status, denied.status);
  assert.deepEqual(await publicResponse.json(), denied.data);
  assert.equal((await connect(body, { cookie: '', authorization: 'Bearer ' + peer.token })).status, 401);
  assert.equal((await connect({ ...body, service: remoteServiceId(peer.peer.id, 'fixture') })).status, 403);
  assert.deepEqual(await connect({ ...body, config: {} }), denied);
  assert.deepEqual(await connect({ ...body, method: 'no-fresh-profile' }), denied);
  for (const reuse of [{ browserProfileId: 'old' }, { browserProfileName: 'old' }, { credentialId: 'old' }]) {
    assert.deepEqual(await connect({ ...body, ...reuse }), denied);
  }
  for (const table of ['browser_profiles', 'connect_flows', 'connections']) assert.deepEqual(all('SELECT id FROM ' + table), []);
  assert.equal(fetch.mock.callCount(), 0);

  const forbidden = { status: 403, data: { error: 'Manage this connection in the private owner console' } };
  assert.deepEqual(listServices().map(service => service.id), ['fixture']);
  assert.ok(listServices()[0].methods.some(method => method.id === 'legacy'));
  assert.ok(!listServices()[0].methods.some(method => method.id === 'private'));
  const privateSetup = { service: 'fixture', method: 'private', privateManagement: true };
  for (const headers of [{}, { authorization: bearer }]) {
    assert.deepEqual(await connect(privateSetup, headers), forbidden);
  }
  assert.equal((await connect(privateSetup, { cookie: '', authorization: 'Bearer ' + peer.token })).status, 401);
  const publicPrivateSetup = await requestOrigin.run(publicOrigin, () => app.request('http://127.0.0.1/api/connections', {
    method: 'POST',
    headers: { cookie: publicCookie, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    body: JSON.stringify(privateSetup),
  }));
  assert.equal(publicPrivateSetup.status, forbidden.status);
  assert.deepEqual(await publicPrivateSetup.json(), forbidden.data);
  const ordinary = await connect({ service: 'fixture' }, { authorization: bearer });
  assert.equal(ordinary.data.connection.methodId, 'legacy');
  const id = ordinary.data.connection.id;
  run('UPDATE connections SET private_management = 1 WHERE id = ?', id);
  assert.deepEqual(await connect({ service: 'fixture', method: 'legacy' }), forbidden);
  run('UPDATE connections SET method_id = ?, private_management = 0 WHERE id = ?', 'private', id);
  const fixtureAuthority = { userId: user.id, signal: new AbortController().signal, assertActive() {} };
  classifyPrivateConnection(fixtureAuthority, id);
  assert.equal(all('SELECT private_management FROM connections WHERE id = ?', id)[0].private_management, 1);
  const target = '/api/connections/' + id;
  assert.deepEqual(await connect({ method: 'legacy' }, {}, target + '/reconnect'), forbidden);
  assert.deepEqual(await connect({ name: 'changed' }, {}, target, 'PATCH'), forbidden);
  assert.deepEqual(await connect({}, {}, target, 'DELETE'), forbidden);
  assert.throws(() => setConnectionShares(user.id, id, { peerIds: [peer.peer.id] }), /private owner console/);
  assert.throws(() => createToken(user.id, 'Private scope', [id]), /private owner console/);
  const scoped = createToken(user.id, 'Scoped', []);
  assert.throws(() => updateToken(user.id, scoped.token.id, { connectionIds: null }), /private owner console/);

  const stamp = Date.now();
  for (const kind of ['redirect', 'device']) {
    run(`INSERT INTO connect_flows(id, user_id, service_id, method_id, connection_id, config_enc, pending_enc, kind,
      expires_at, created_at, origin_key) VALUES (?, ?, 'fixture', 'legacy', ?, ?, ?, ?, ?, ?, 'local')`,
      kind, user.id, id, encrypt({}), encrypt({}), kind, stamp + 30_000, stamp);
  }
  await assert.rejects(completeRedirect('redirect', {}, user), /private owner console/);
  await assert.rejects(pollDevice('device', user), /private owner console/);
  await assert.rejects(cancelFlow('device', user), /private owner console/);
  assert.equal(all('SELECT id FROM connect_flows').length, 2);
  await cancelFlow('device', user, true);
  assert.deepEqual(all('SELECT id FROM connect_flows').map(row => row.id), ['redirect']);
  await cancelFlow('redirect', user, true);
  const otherAdmin = createUser('other-admin', 'admin');
  setPassword(otherAdmin.id, 'backup password');
  const otherCookie = 'switchboard_session=' + createSession(otherAdmin.id);
  assert.equal((await connect({}, { cookie: otherCookie }, target, 'DELETE')).status, 404);
  assert.equal(all('SELECT method_id FROM connections WHERE id = ?', id)[0].method_id, 'private');
  const legacy = await connect({ ...body, method: 'legacy' }, { authorization: bearer });
  assert.equal(legacy.data.status, 'connected');
  assert.deepEqual(await connect(body, {}, '/api/connections/' + legacy.data.connection.id + '/reconnect'), denied);
  assert.equal((await connect({ ...body, method: 'browser' })).data.status, 'device');
  const profiles = all('SELECT id FROM browser_profiles');
  assert.equal(profiles.length, 1);
  assert.deepEqual(await connect({ ...body, browserProfileId: profiles[0].id }), denied);
  assert.deepEqual(all('SELECT id FROM browser_profiles'), profiles);
  assert.equal(fetch.mock.callCount(), 0);
  const ordinaryId = legacy.data.connection.id;
  const liveMethod = plugins.service('fixture')!.authMethods.find(method => method.id === 'legacy')!;
  liveMethod.callback = async () => ({ credentials: {}, account: { id: 'redirect-b', label: 'Redirect target' } });
  liveMethod.poll = async () => ({ credentials: {}, account: { id: 'device-b', label: 'Device target' } });
  for (const kind of ['redirect', 'device']) {
    run(`INSERT INTO connect_flows(id, user_id, service_id, method_id, config_enc, pending_enc, kind,
      expires_at, created_at, origin_key) VALUES (?, ?, 'fixture', 'legacy', ?, ?, ?, ?, ?, 'local')`,
      kind + '-b', user.id, encrypt({}), encrypt({}), kind, Date.now() + 30_000, Date.now());
  }
  let releaseCleanup!: () => void;
  let markCleanupStarted!: () => void;
  const cleanupStarted = new Promise<void>(resolve => { markCleanupStarted = resolve; });
  const allowCleanup = new Promise<void>(resolve => { releaseCleanup = resolve; });
  liveMethod.beforeDelete = async () => { markCleanupStarted(); await allowCleanup; };
  const deleting = deleteConnection(user.id, ordinaryId);
  await cleanupStarted;
  try {
    assert.throws(() => classifyPrivateConnection(fixtureAuthority, ordinaryId), /cleanup is in progress/);
    await assert.rejects(deleteUser(user.id), /cleanup is in progress/);
    const redirected = await completeRedirect('redirect-b', {}, user);
    const polled = await pollDevice('device-b', user);
    assert.notEqual(redirected.id, ordinaryId);
    assert.equal(polled.status, 'connected');
    assert.equal(all('SELECT id FROM connections WHERE account_id IN (?, ?)', 'redirect-b', 'device-b').length, 2);
    await assert.rejects(completeRedirect('redirect-b', {}, user), /expired/);
    await assert.rejects(pollDevice('device-b', user), /expired/);
  } finally { releaseCleanup(); }
  await deleting;
  assert.equal(all('SELECT id FROM connections WHERE id = ?', ordinaryId).length, 0);
  await plugins.stop();
  assert.equal(plugins.service('fixture'), undefined);
  assert.deepEqual(await connect({}, {}, target, 'DELETE'), forbidden);
  const saved = all('SELECT id FROM connections WHERE user_id = ? ORDER BY id', user.id);
  await assert.rejects(deleteUser(user.id), /private owner console/);
  assert.deepEqual(all('SELECT id FROM connections WHERE user_id = ? ORDER BY id', user.id), saved);
});
