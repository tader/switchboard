import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns/promises';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { Hono } from 'hono';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-redirects-'));
process.env.SWITCHBOARD_DATA_DIR = dir;
process.env.SWITCHBOARD_WATCH_PLUGINS = 'false';
process.env.SWITCHBOARD_PUBLIC_URL = 'https://switchboard.example';
const database = await import('../server/db.ts');
const { initKey } = await import('../server/crypto.ts');
const { plugins } = await import('../server/plugins/manager.ts');
const { startConnect } = await import('../server/connections.ts');
const { createUser, createToken } = await import('../server/users.ts');
initKey(); database.initDb();
const owner = createUser('owner', 'admin');
const app = new Hono().route('/mcp', (await import('../server/mcp.ts')).mcp);
const secret = createToken(owner.id, 'redirect-tests', null).secret;
let connection = '';

before(async () => {
  const pluginDir = path.join(dir, 'plugins/redirect-fixture');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify({ id: 'redirect-fixture', name: 'Redirect fixture', version: '1.0.0' }));
  fs.writeFileSync(path.join(pluginDir, 'index.ts'), `export const setup = () => ({ services: [{
    id: 'redirect-fixture', name: 'Redirect fixture', baseUrl: 'https://api.example.test',
    allowedHosts: ['api.example.test', 'other.example.test'],
    downloadHosts: () => ['*.downloads.example.test', '127.0.0.1'],
    openapi: { openapi: '3.0.0', info: { title: 'Fixture', version: '1' },
      servers: [{url: 'https://api.example.test'}], paths: {'/start': { get: {operationId: 'download', responses: {'200': {description: 'Download'}}} }} },
    authMethods: [{id: 'fixture', name: 'Fixture', connect: () => ({credentials: {token: 'fixture-secret'}}),
      authorize: req => { req.headers.set('authorization', 'Bearer fixture-secret'); req.headers.set('x-plugin-secret', 'plugin-secret'); req.headers.set('cookie', 'session=secret'); }}]
  }] });`);
  await (await import('./support/approve-fixtures.ts')).approveFixtures();
  await plugins.start();
  const result = await startConnect(owner, { service: 'redirect-fixture', method: 'fixture', config: {}, name: 'fixture' });
  assert.equal(result.status, 'connected');
  if (result.status === 'connected') connection = result.connection.id;
});
after(async () => { await plugins.stop(); database.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

async function invoke(args: Record<string, unknown> = {}, tool = 'call') {
  const response = await app.request('/mcp', {
    method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: tool, arguments: { connection, ...(tool === 'call' ? { path: '/start' } : { operationId: 'download' }), ...args },
    } }),
  });
  const payload = await response.json() as any;
  assert.equal(payload.error, undefined, JSON.stringify(payload));
  return payload.result.content[0].text as string;
}

const redirect = (location: string, status = 302) => new Response('redirect body', { status, headers: { location } });

test('redirects stay manual by default, including explicit false and non-boolean input', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => redirect('https://other.example.test/final'));
  for (const follow_redirects of [undefined, false, 'true']) {
    const text = await invoke({ follow_redirects });
    assert.match(text, /^HTTP 302/);
    assert.match(text, /redirect body/);
    assert.doesNotMatch(text, /Redirect chain/);
  }
  assert.equal(fetch.mock.callCount(), 3);
});

test('allowed redirects use proxy authentication, resolve relative paths, and log each request', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer fixture-secret');
    assert.equal(init.redirect, 'manual');
    if (url.pathname === '/start') return redirect('/next');
    if (url.pathname === '/next') return redirect('https://other.example.test/final');
    return new Response('final body', { headers: { 'content-type': 'text/plain' } });
  });
  const before = database.one('SELECT COUNT(*) AS n FROM audit_log')!.n;
  const text = await invoke({ follow_redirects: true, query: { initial: 'only' } });
  assert.match(text, /^Redirect chain: api.example.test → api.example.test → other.example.test\nHTTP 200/);
  assert.match(text, /final body/);
  assert.equal(fetch.mock.callCount(), 3);
  assert.equal((fetch.mock.calls[1].arguments[0] as URL).search, '');
  assert.equal(database.one('SELECT COUNT(*) AS n FROM audit_log')!.n - before, 3);
});

test('redirect methods: 301/302/303 become GET; 307/308 preserve method and body', async t => {
  for (const status of [301, 302, 303, 307, 308]) {
    const fetch = t.mock.method(globalThis, 'fetch', async (url: URL) => url.pathname === '/start'
      ? redirect('/final', status) : new Response('done'));
    await invoke({ follow_redirects: true, method: 'POST', body: 'payload' });
    const init = fetch.mock.calls[1].arguments[1] as RequestInit;
    assert.equal(init.method, status >= 307 ? 'POST' : 'GET');
    assert.equal(init.body, status >= 307 ? 'payload' : undefined);
    fetch.mock.restore();
  }
});

test('call_operation follows download redirects with only Accept, using pinned public DNS', async t => {
  t.mock.method(globalThis, 'fetch', async () => redirect('https://file.downloads.example.test/archive?signature=synthetic', 307));
  t.mock.method(dns, 'lookup', async () => [{ address: '203.0.113.1', family: 4 }]);
  const requests: { url: URL; options: any; body: unknown }[] = [];
  t.mock.method(https, 'request', ((url: URL, options: any, callback: (res: any) => void) => {
    const request = new EventEmitter() as any;
    request.end = (body: unknown) => {
      requests.push({ url, options, body });
      const response = Readable.from([Buffer.from('download body')]) as any;
      response.statusCode = 200;
      response.rawHeaders = ['content-type', 'text/plain'];
      callback(response);
    };
    return request;
  }) as any);
  // The documented operation has no header inputs; call exercises caller header filtering too.
  for (const tool of ['call_operation', 'call']) {
    const text = await invoke({ follow_redirects: true, ...(tool === 'call' ? {
      method: 'POST', body: 'private body', headers: { Accept: 'text/plain', 'X-Caller-Secret': 'caller-secret', Cookie: 'private', Authorization: 'private' },
    } : {}) }, tool);
    assert.match(text, /^Redirect chain: api.example.test → file.downloads.example.test\nHTTP 200/);
    assert.match(text, /download body/);
  }
  assert.equal(requests.length, 2);
  for (const { options, body } of requests) {
    assert.equal(options.method, 'GET');
    assert.equal(body, undefined);
    assert.equal(options.headers.authorization, undefined);
    assert.equal(options.headers.cookie, undefined);
    assert.equal(options.headers['x-plugin-secret'], undefined);
    assert.equal(options.headers['x-caller-secret'], undefined);
    assert.ok(options.signal instanceof AbortSignal);
    let pinned = '';
    options.lookup('file.downloads.example.test', {}, (_error: unknown, address: string) => { pinned = address; });
    assert.equal(pinned, '203.0.113.1');
  }
  assert.equal(requests[1].options.headers.accept, 'text/plain');
  assert.deepEqual(Object.keys(requests[1].options.headers).sort(), ['accept', 'accept-encoding']);
});

test('download follow-ups are manual and recheck host policy and the shared hop limit', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => redirect('https://file.downloads.example.test/start'));
  t.mock.method(dns, 'lookup', async () => [{ address: '203.0.113.1', family: 4 }]);
  let location = 'https://unlisted.example.test/file';
  const request = t.mock.method(https, 'request', ((_url: URL, options: any, callback: (res: any) => void) => {
    assert.deepEqual(Object.keys(options.headers), ['accept-encoding']);
    const request = new EventEmitter() as any;
    request.end = () => {
      const response = Readable.from([Buffer.from('download redirect')]) as any;
      response.statusCode = 302;
      response.rawHeaders = ['location', location];
      callback(response);
    };
    return request;
  }) as any);
  const refused = await invoke({ follow_redirects: true });
  assert.match(refused, /target host unlisted.example.test is not allowed/);
  assert.match(refused, /HTTP 302/);
  assert.match(refused, /download redirect/);
  assert.equal(request.mock.callCount(), 1);
  location = '/cycle';
  const limited = await invoke({ follow_redirects: true });
  assert.match(limited, /limit of 5 hops reached/);
  assert.match(limited, /HTTP 302/);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(request.mock.callCount(), 6, 'one refused-chain download plus five downloads in the cycle');
});

test('refuses unlisted hosts, unsafe schemes, URL credentials, and malformed locations', async t => {
  for (const [location, note] of [
    ['https://unlisted.example.test/file', /target host unlisted.example.test is not allowed/],
    ['http://other.example.test/file', /HTTPS/],
    ['https://user:password@other.example.test/file', /URL credentials/],
    ['file:///private/file', /HTTPS/],
    ['https://[invalid', /invalid location/],
  ] as const) {
    const fetch = t.mock.method(globalThis, 'fetch', async () => redirect(location));
    const text = await invoke({ follow_redirects: true });
    assert.match(text, note);
    assert.match(text, /HTTP 302/);
    assert.match(text, /redirect body/);
    assert.equal(fetch.mock.callCount(), 1);
    fetch.mock.restore();
  }
});

test('download targets block loopback and DNS answers containing private addresses', async t => {
  const request = t.mock.method(https, 'request', () => { throw Error('Must not contact a private address'); });
  t.mock.method(dns, 'lookup', async () => [{ address: '203.0.113.1', family: 4 }, { address: '10.0.0.1', family: 4 }]);
  for (const location of ['https://127.0.0.1/file', 'https://file.downloads.example.test/file']) {
    const fetch = t.mock.method(globalThis, 'fetch', async () => redirect(location));
    assert.match(await invoke({ follow_redirects: true }), /private or unresolved address/);
    fetch.mock.restore();
  }
  assert.equal(request.mock.callCount(), 0);
});

test('redirect cycles stop after five follow-ups and preserve the last redirect', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => redirect('/start'));
  const text = await invoke({ follow_redirects: true });
  assert.equal(fetch.mock.callCount(), 6);
  assert.match(text, /limit of 5 hops reached/);
  assert.match(text, /HTTP 302/);
  assert.match(text, /redirect body/);
});

test('non-redirect statuses and redirects without location are unchanged', async t => {
  for (const status of [200, 300, 302, 304, 400]) {
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status }));
    assert.match(await invoke({ follow_redirects: true }), new RegExp(`^HTTP ${status}`));
    assert.equal(fetch.mock.callCount(), 1);
    fetch.mock.restore();
  }
});
