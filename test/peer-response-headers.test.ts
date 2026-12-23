import { approveFixtures } from './support/approve-fixtures.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-peer-headers-'));
process.env.SWITCHBOARD_DATA_DIR = dir;
process.env.SWITCHBOARD_PUBLIC_URL = 'http://switchboard.example';
process.env.SWITCHBOARD_WATCH_PLUGINS = 'false';
const database = await import('../server/db.ts');
const { initDb } = database;
const { initKey } = await import('../server/crypto.ts');
const { plugins } = await import('../server/plugins/manager.ts');
const { startConnect } = await import('../server/connections.ts');
const { createUser } = await import('../server/users.ts');
const { createPeerLink, setConnectionShares } = await import('../server/peer-settings.ts');
const { handleSharedRequest } = await import('../server/peer-agent.ts');

test('peer HTTP wire results filter credential headers but retain challenges and ordinary headers', async () => {
  initKey(); initDb();
  const upstream = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer synthetic-provider-secret');
    if (req.url === '/a/me') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'synthetic-account', label: 'Test account' }));
      return;
    }
    res.writeHead(200, {
      'Set-Cookie': 'session=synthetic-secret', 'Set-Cookie2': 'session=synthetic-secret',
      'Authorization': 'Bearer synthetic-secret', 'Proxy-Authorization': 'Basic synthetic-secret',
      'WWW-Authenticate': 'Bearer realm=service', 'X-Result': 'retained', 'Content-Type': 'text/plain',
    });
    res.end('ok');
  });
  try {
    fs.cpSync(path.join(import.meta.dirname, 'fixtures/reusable-plugin'), path.join(dir, 'plugins/reusable-test'), { recursive: true });
    await approveFixtures();
    await plugins.start();
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    const user = createUser('owner', 'admin');
    const flow = await startConnect(user, { service: 'reuse-a', method: 'token', config: { baseUrl: origin, token: 'synthetic-provider-secret' } });
    assert.equal(flow.status, 'connected');
    if (flow.status !== 'connected') throw new Error('Expected connection');
    const peer = createPeerLink({ name: 'Test peer', url: 'http://peer.example', token: 'synthetic-peer-token' }, user.id);
    setConnectionShares(user.id, flow.connection.id, { peerIds: [peer] });
    const result = await handleSharedRequest(peer, 'remote-user', 'call', { connection: flow.connection.id, input: { method: 'GET', url: '/a/resource' } });
    const headers = new Headers(result.headers);
    for (const name of ['set-cookie', 'set-cookie2', 'authorization', 'proxy-authorization']) assert.equal(headers.get(name), null, name);
    assert.equal(headers.get('www-authenticate'), 'Bearer realm=service');
    assert.equal(headers.get('x-result'), 'retained');
    assert.equal(Buffer.from(result.body, 'base64').toString(), 'ok');
  } finally {
    await plugins.stop();
    upstream.close();
    database.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
