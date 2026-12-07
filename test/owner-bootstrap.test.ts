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
      const legacy = { id: 'legacy', name: 'Legacy', authorize() {}, connect: () => ({ credentials: {} }) };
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
      return { services: [{ id: 'fixture', name: 'Fixture', baseUrl: 'https://resource.invalid',
        authMethods: [{ ...legacy, id: 'private', privateManagement: true }, legacy, browser, bootstrap, { ...bootstrap, id: 'no-fresh-profile', browserProfile: {} }],
      }] };
    };
  `);
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('Outbound networking disabled'); });
  const { initKey } = await import('../server/crypto.ts');
  const database = await import('../server/db.ts');
  const { initDb, all, run } = database;
  const { createUser, createSession, createToken } = await import('../server/users.ts');
  const { plugins } = await import('../server/plugins/manager.ts');
  const { api } = await import('../server/routes/connections.ts');
  const { HttpError } = await import('../server/http.ts');
  const { requestOrigin } = await import('../server/request-origin.ts');
  const { createPeer, remoteServiceId } = await import('../server/peers.ts');
  initKey();
  initDb();
  t.after(async () => { await plugins.stop(); database.db.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await plugins.start();
  const user = createUser('owner', 'admin');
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
  run('UPDATE connections SET method_id = ? WHERE id = ?', 'private', id);
  const target = '/api/connections/' + id;
  assert.deepEqual(await connect({ method: 'legacy' }, {}, target + '/reconnect'), forbidden);
  assert.deepEqual(await connect({ name: 'changed' }, {}, target, 'PATCH'), forbidden);
  assert.deepEqual(await connect({}, {}, target, 'DELETE'), forbidden);
  const otherAdmin = createUser('other-admin', 'admin');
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
});
