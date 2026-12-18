import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AuthMethod } from '../server/plugins/api.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-credential-health-'));
process.env.SWITCHBOARD_DATA_DIR = dir;
const database = await import('../server/db.ts');
const { initDb, run } = database;
initDb();
const { initKey, encrypt } = await import('../server/crypto.ts');
initKey();
const { createUser } = await import('../server/users.ts');
const { plugins } = await import('../server/plugins/manager.ts');
const { obtainCredentials, provideCredentials } = await import('../server/credential-providers.ts');
const { execute } = await import('../server/proxy.ts');
const { listConnections } = await import('../server/connections.ts');
const { HttpError } = await import('../server/http.ts');
const upstream = http.createServer((_req, res) => res.end('ok'));
await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
after(async () => { await new Promise<void>(resolve => upstream.close(() => resolve())); database.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
const user = createUser('fixture', 'admin');
let failure: Error | undefined;
const format = 'fixture/health/v1';
const provider: AuthMethod = {
  id: 'source', name: 'Source', connect: () => ({ credentials: {} }), authorize() {},
  credentialProvider: { format, async provide() {
    if (failure) throw failure;
    return { bundle: { synthetic: true }, account: { id: 'fixture', label: 'Fixture' } };
  } },
};
const consumer: AuthMethod = {
  id: 'consumer', name: 'Consumer', connect: () => ({ credentials: {} }), credentialConsumer: { field: 'source', format },
  async authorize() { await obtainCredentials('source', { format }); },
};
for (const [id, method] of [['source', provider], ['consumer', consumer]] as const) {
  plugins.services.set(id, { pluginId: 'fixture', service: { id, name: id, baseUrl: endpoint, authMethods: [method] } });
  run('INSERT INTO connections(id,user_id,name,service_id,method_id,config_enc,credentials_enc,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)', id, user.id, id, id, method.id, encrypt({ source: 'source' }), encrypt({}), Date.now(), Date.now());
}
const view = (id: string) => listConnections(user.id).find(c => c.id === id)!;
const call = () => execute(user, 'consumer', { method: 'GET', url: '/' });

test('confirmed provider sign-in failures mark the consumer and recover on the next success', async () => {
  for (const code of ['signin_required', 'authentication_required']) {
    failure = Object.assign(new Error('Synthetic sign-in failure'), { code });
    await assert.rejects(call, (error: any) => error.status === 503 && error.code === 'authentication_required' && error.message === 'Sign in to the authentication source on its device');
    for (const id of ['source', 'consumer']) assert.equal(view(id).status, 'error');
    assert.equal(view('consumer').statusMessage, 'Sign in to the authentication source on its device');
    failure = undefined;
    const result = await call();
    assert.equal(await result.response.text(), 'ok');
    for (const id of ['source', 'consumer']) {
      assert.equal(view(id).status, 'ok');
      assert.equal(view(id).statusMessage, null);
    }
  }
});

test('successful local provision resolves a source prompt without a consumer request', async () => {
  failure = Object.assign(new Error('Synthetic sign-in failure'), { code: 'signin_required' });
  await assert.rejects(call, { code: 'authentication_required' });
  failure = undefined;
  await provideCredentials(user.id, 'source', format);
  assert.equal(view('consumer').status, 'ok');
  assert.equal(view('consumer').statusMessage, null);
  assert.equal(database.one('SELECT 1 FROM connection_attention WHERE connection_id = ?', 'consumer'), undefined);
});

test('typed consumer sign-in errors also mark health without a provider wrapper', async () => {
  const authorize = consumer.authorize;
  try {
    for (const code of ['signin_required', 'authentication_required']) {
      consumer.authorize = async () => { throw Object.assign(new HttpError(503, 'Sign in on the source device'), { code }); };
      await assert.rejects(call, (error: any) => error.status === 503 && error.code === 'authentication_required');
      assert.equal(view('consumer').status, 'error');
      consumer.authorize = authorize;
      await (await call()).response.text();
      assert.equal(view('consumer').status, 'ok');
    }
  } finally { consumer.authorize = authorize; }
});

test('untyped provider failures and transient consumer 503/504 errors do not mark health', async () => {
  failure = new Error('Temporary source failure');
  await assert.rejects(call, (error: any) => error.status === 503 && !error.code);
  assert.equal(view('source').status, 'ok');
  assert.equal(view('consumer').status, 'ok');
  failure = undefined;
  const authorize = consumer.authorize;
  try {
    for (const status of [503, 504]) {
      consumer.authorize = async () => { throw Object.assign(new HttpError(status, 'Temporary failure'), status === 504 ? { code: 'signin_required' } : {}); };
      await assert.rejects(call, (error: any) => error.status === status);
      assert.equal(view('consumer').status, 'ok');
    }
  } finally { consumer.authorize = authorize; }
});
