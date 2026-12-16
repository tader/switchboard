import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import dns from 'node:dns/promises';
import { execFileSync } from 'node:child_process';
import https from 'node:https';
import tls from 'node:tls';
import { Resolver } from 'node:dns/promises';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { certificates } from './fixtures/ca.ts';
import { Hono } from 'hono';

test('outbound CA review binds session, selection and acknowledgement. Changes fail closed and recover once', async (t) => {
  const dir = fs.mkdtempSync(os.tmpdir() + '/outbound-');
  process.env.SWITCHBOARD_DATA_DIR = dir;
  process.env.SWITCHBOARD_PUBLIC_URL = 'http://localhost:8770';
  for (const key of Object.keys(process.env)) if (/^(https?|all)_proxy$/i.test(key)) delete process.env[key];
  const { root, issuer, issue } = certificates(dir);
  const leaf = issue('host', 'issuer', false, 'DNS:fixture.example,IP:127.0.0.1');
  let hits = 0;
  const server = https.createServer({ key: leaf.key, cert: leaf.cert + issuer.cert + root.cert }, (_, res) => {
    hits++;
    res.end('ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const origin = 'https://127.0.0.1:' + port;
  const { initDb, one } = await import('../server/db.ts');
  initDb();
  const { db } = await import('../server/db.ts');
  const { createUser, createSession, createToken } = await import('../server/users.ts');
  const { refreshTrust } = await import('../server/outbound-store.ts');
  const { retire } = await import('../server/outbound-transport.ts');
  t.after(async () => {
    await retire();
    server.close();
    if (db.isOpen) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await refreshTrust();
  const { outbound } = await import('../server/routes/outbound.ts');
  const app = new Hono().route('/ca', outbound);
  app.onError((e: any, c) => c.json({ error: e.message }, e.status ?? 500));
  const admin = createUser('admin', 'admin');
  const cookie = createSession(admin.id);
  const flow = randomUUID();
  const call = async (
    path: string,
    body?: object,
    session = cookie,
    headers = {},
    method = body ? 'POST' : 'GET',
  ) => {
    const res = await app.request('/ca' + path, {
      method,
      headers: {
        cookie: 'switchboard_session=' + session,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        ...headers,
      },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, ...((await res.json()) as any) };
  };
  const inspect = { flow, url: 'https://fixture.example/ignored?secret=ignored' };
  let first = true;
  const resolve = t.mock.method(Resolver.prototype, 'resolve4', async () => {
    const answer = first ? '8.8.8.8' : '127.0.0.1';
    first = false;
    return [answer];
  });
  t.mock.method(Resolver.prototype, 'resolve6', async () => []);
  const connect = tls.connect;
  const dial = t.mock.method(tls, 'connect', (options: tls.ConnectionOptions) => {
    assert.equal(options.host, '8.8.8.8');
    assert.equal(options.port, 443);
    const socket = connect({ ...options, host: '127.0.0.1', port });
    Object.defineProperty(socket, 'remoteAddress', { get: () => options.host });
    return socket;
  });
  assert.equal((await call('/review', inspect, createSession(createUser('member', 'user').id))).status, 403);
  assert.equal((await call('/review', inspect, cookie, { 'sec-fetch-site': 'cross-site' })).status, 403);
  for (const scope of [null, ['fixture']]) {
    const token = createToken(admin.id, 'test', scope).secret;
    assert.equal((await call('/review', inspect, cookie, { authorization: 'Bearer ' + token })).status, 403);
  }
  for (const url of [
    'http://fixture.example',
    'https://localhost',
    'https://user@fixture.example',
    'https://fixture.example:444',
    'https://127.0.0.1',
  ])
    assert.equal((await call('/review', { flow, url })).status, 400);
  assert.equal(resolve.mock.callCount(), 0);
  assert.equal(dial.mock.callCount(), 0);
  const review = await call('/review', inspect);
  assert.equal(review.status, 200, review.error);
  assert.equal(resolve.mock.callCount(), 1);
  assert.equal(hits, 0);
  dial.mock.restore();
  const [_, intermediate, parent] = review.entries;
  const operation = randomUUID();
  const confirm = {
    flow,
    operation,
    review: review.review,
    token: review.token,
    fingerprint: intermediate.fingerprint,
    acknowledged: true,
  };
  const foreign = createSession(admin.id);
  for (const change of [{ acknowledged: false }, { acknowledged: undefined }, { fingerprint: parent.fingerprint }])
    assert.equal((await call('/confirm', { ...confirm, ...change })).status, 400);
  assert.equal((await call('/confirm', confirm, foreign)).status, 400);
  const select = (fingerprint: string) => call('/select', { flow, review: review.review, fingerprint });
  await select(parent.fingerprint);
  assert.equal((await call('/confirm', confirm)).status, 400);
  confirm.token = (await select(intermediate.fingerprint)).token;
  assert.equal(one('SELECT count(*) n FROM outbound_changes').n, 0);
  assert.equal((await call('/confirm', confirm)).status, 200);
  assert.equal((await call('/confirm', confirm)).revision, 1);
  assert.equal((await call('/confirm', { ...confirm, operation: randomUUID() })).status, 409);
  assert.equal((await call('')).entries[0].fingerprint, intermediate.fingerprint);
  await refreshTrust();
  assert.equal(await (await fetch(origin)).text(), 'ok');
  // Hold both an unfinished pinned lookup and an origin handshake across commit.
  const { publicOAuthFetch } = await import('../server/public-network.ts');
  let release!: (value: { address: string; family: number }[]) => void;
  const lookup = new Promise((resolve) => {
    release = resolve;
  });
  const dnsMock = t.mock.method(dns, 'lookup', () => lookup);
  const pending = assert.rejects(
    publicOAuthFetch(new URL('https://fixture.example:' + port), undefined, AbortSignal.timeout(5000), {
      allowPrivate: true,
      ca: [],
    }),
  );
  const stale = assert.rejects(fetch(origin + '/queued'));
  const fail = () =>
    db.exec(
      "CREATE TRIGGER fail BEFORE UPDATE ON outbound_changes WHEN NEW.activation='active' BEGIN SELECT RAISE(FAIL,'fixture'); END",
    );
  fail();
  const remove = { operation: randomUUID(), fingerprint: intermediate.fingerprint };
  const drop = () => call('', remove, cookie, {}, 'DELETE');
  const failed = await drop();
  release([{ address: '127.0.0.1', family: 4 }]);
  dnsMock.mock.restore();
  await Promise.all([pending, stale]);
  assert.equal(failed.status, 503);
  assert.equal(failed.committed, true);
  assert.equal((await drop()).revision, 2);
  const state = await call('');
  assert.equal(state.effective, null);
  assert.equal(state.entries.length, 0);
  assert.equal(state.change.activation, 'failed');
  await assert.rejects(fetch(origin));
  db.exec('DROP TRIGGER fail');
  assert.equal((await call('/retry', {})).effective, 2);
  await assert.rejects(fetch(origin));
  assert.equal(hits, 1);
  assert.equal(one("SELECT count(*) n FROM outbound_changes WHERE action='remove'").n, 1);
  const old = await call('/review', { flow, pem: issuer.cert });
  const clock = Date.now();
  const mockTime = t.mock.method(Date, 'now', () => clock + 301000);
  assert.equal(
    (await call('/confirm', { ...confirm, operation: randomUUID(), review: old.review, token: old.token })).status,
    400,
  );
  mockTime.mock.restore();
  const paste = await call('/review', { flow, pem: issuer.cert });
  const grant = { ...confirm, operation: randomUUID(), review: paste.review, token: paste.token };
  assert.equal((await call('/confirm', { ...grant, acknowledged: false })).status, 400);
  assert.equal((await call('/confirm', grant, foreign)).status, 400);
  fail();
  assert.equal((await call('/confirm', grant)).status, 503);
  await assert.rejects(fetch(origin));
  db.exec('DROP TRIGGER fail');
  // No in-memory transport or confirmation survives in the fresh process.
  await retire();
  db.close();
  const recovered = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
   import {initDb} from './server/db.ts';
   import {refreshTrust} from './server/outbound-store.ts';
   initDb();
   const state=await refreshTrust();
   console.log(state.effective,state.change.activation,state.entries.length);
 `,
    ],
    { env: process.env, encoding: 'utf8' },
  );
  assert.equal(recovered.trim(), '3 active 1');
});
