import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { WebSocket } from 'ws';
import { Hono } from 'hono';
import type { Env } from '../server/auth.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-ingress-'));
process.env.SWITCHBOARD_DATA_DIR = dir;
process.env.SWITCHBOARD_PUBLIC_URL = 'http://localhost:8770';
process.env.SWITCHBOARD_WATCH_PLUGINS = 'false';
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
  '-subj', '/CN=ingress.fixture', '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], { stdio: 'ignore' });
const key = fs.readFileSync(path.join(dir, 'key.pem'), 'utf8');
const cert = fs.readFileSync(path.join(dir, 'cert.pem'), 'utf8');
const database = await import('../server/db.ts');
const { initDb, run, one } = database; initDb();
const { initKey, sha256 } = await import('../server/crypto.ts'); initKey();
const users = await import('../server/users.ts');
const { config } = await import('../server/config.ts');
const { requestOrigin } = await import('../server/request-origin.ts');
const { PublicIngress, sharingOrigin } = await import('../server/public-ingress.ts');
const { requireUser, requireFullAccess, assertConnectionAccess } = await import('../server/auth.ts');
const { HttpError } = await import('../server/http.ts');
const { account } = await import('../server/routes/account.ts');
const { authorizeApi, tokenEndpoint, authorizationServerMetadata, protectedResourceMetadata } = await import('../server/routes/provider.ts');
const { mcp } = await import('../server/mcp.ts');
const { checkResponseTransport } = await import('../server/public-transport.ts');
const user = users.createUser('fixture', 'admin'); users.setPassword(user.id, 'fixture-password');
const general = users.createToken(user.id, 'general', null).secret;
const scoped = users.createToken(user.id, 'scoped', ['allowed']).secret;
for (const id of ['allowed', 'other']) run('INSERT INTO connections(id,user_id,service_id,method_id,name,created_at,updated_at) VALUES(?,?,?,?,?,0,0)', id, user.id, 'fixture', 'direct', id);
const localSession = users.createSession(user.id);
run('UPDATE sessions SET origin_key = NULL WHERE token_hash = ?', sha256(localSession));
const legacyMcp = users.createToken(user.id, 'legacy', null, null, { audience: 'mcp' }).secret;
run("UPDATE api_tokens SET origin_key = NULL WHERE audience = 'mcp'"); // Pre-feature grants remain local.
let cancelled = 0;
const app = new Hono<Env>();
app.onError((e, c) => c.json({ error: e.message, code: (e as any).code }, e instanceof HttpError ? e.status as any : 500));
app.route('/api', account);
app.route('/api/oauth/authorize', authorizeApi);
app.route('/oauth/token', tokenEndpoint);
app.route('/mcp', mcp);
app.get('/.well-known/oauth-authorization-server', c => c.json(authorizationServerMetadata()));
app.get('/.well-known/oauth-protected-resource/mcp', c => c.json(protectedResourceMetadata()));
app.get('/api/full', requireUser, requireFullAccess, c => c.json({ ok: true }));
app.get('/api/scoped/:id', requireUser, c => { assertConnectionAccess(c, c.req.param('id')); return c.json({ ok: true }); });
app.get('/api/stream', requireUser, c => new Response(new ReadableStream({
  start(controller) { controller.enqueue(new TextEncoder().encode('data: first\n\n')); },
  cancel() { cancelled++; },
}), { headers: { 'content-type': 'text/event-stream' } }));
app.get('/api/buffered-stream', requireUser, async c => {
  const response = new Response(new ReadableStream({ cancel() { cancelled++; } }), { headers: { 'content-type': 'text/event-stream' } });
  await checkResponseTransport(response); // Same gate as proxy execute, before envelope buffering.
  return c.text(await response.text());
});
app.get('*', c => c.json({ origin: config.publicUrl }));
let ready = true;
const ingress = new PublicIngress(r => app.fetch(r), () => ready);
const command = (operation: string, extra: object = {}) => ingress.action({ protocol: 2, instance: ingress.instance, operation, ...extra }) as Promise<any>;
async function prepare(mode = 'instant') { return command('prepare', { mode, cert, key }); }
async function stage(g: any, origin = 'https://first.trycloudflare.com') { return command('stage', { generation: g.generation, origin }); }
async function commit(g: any, proof: any) { return command('commit', { generation: g.generation, proof: proof.expectedResponse }); }
function open(g: any, route: string, options: { host?: string; method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  const body = options.body === undefined ? undefined : (typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
  return new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const req = https.request(g.ingressUrl + route, {
      ca: cert, servername: 'ingress.fixture', agent: false, method: options.method ?? 'GET',
      headers: { host: options.host ?? 'first.trycloudflare.com', ...(body ? { 'content-type': 'application/json' } : {}), ...options.headers },
    }, resolve);
    req.on('error', reject); req.setTimeout(3000, () => req.destroy(Error('Fixture request timed out')));
    req.end(body);
  });
}
async function request(g: any, route: string, options: Parameters<typeof open>[2] = {}) {
  const res = await open(g, route, options);
  const chunks: Buffer[] = []; try { for await (const chunk of res) chunks.push(chunk); } catch (e) { throw Error(route + ': response failed', { cause: e }); }
  const text = Buffer.concat(chunks).toString();
  return { status: res.statusCode!, headers: res.headers, text, json: () => JSON.parse(text) };
}
const auth = { authorization: 'Bearer ' + general };

after(() => { ingress.stop(); database.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('public origin parser rejects normalization tricks and Instant extra labels', () => {
  for (const candidate of ['https://x.trycloudflare.com:443', 'https://x.trycloudflare.com/a', 'https://x.trycloudflare.com?x',
    'https://x.trycloudflare.com#x', 'https://u@x.trycloudflare.com', 'https://x.y.trycloudflare.com',
    'http://x.trycloudflare.com', 'https://x.trycloudflare.com.', 'https://X.trycloudflare.com', 'https://-x.trycloudflare.com']) {
    assert.throws(() => sharingOrigin(candidate, 'instant'), candidate);
  }
  assert.equal(sharingOrigin('https://x.trycloudflare.com/', 'instant'), 'https://x.trycloudflare.com');
});

test('staging, auth, scopes, OAuth, streaming and retirement over verified loopback TLS', { timeout: 20000 }, async () => {
  await assert.rejects(ingress.action({ protocol: 99, instance: ingress.instance, operation: 'prepare' }));
  await assert.rejects(ingress.action({ protocol: 2, instance: 'wrong', operation: 'prepare' }));
  ready = false; await assert.rejects(prepare()); ready = true;
  const g = await prepare(); const proof = await stage(g);
  assert.equal((await request(g, '/api/info')).status, 503);
  assert.equal((await request(g, new URL(proof.probeUrl).pathname + '?challenge=wrong')).status, 503);
  assert.equal((await request(g, new URL(proof.probeUrl).pathname + new URL(proof.probeUrl).search)).text, proof.expectedResponse);
  assert.equal((await request(g, '/', { host: 'wrong.trycloudflare.com', headers: { 'x-forwarded-host': 'first.trycloudflare.com' } })).status, 421);
  await assert.rejects(command('commit', { generation: g.generation, proof: 'wrong' }));
  const online = await commit(g, proof); assert.equal(online.urls.api, 'https://first.trycloudflare.com/api');
  await assert.rejects(prepare(), /Retire/);
  for (const route of ['/healthz', '/readyz', '/api/admin/updates', '/api/updater/open', '/admin/updates', '/api/%75pdater/status', '/unknown']) {
    assert.equal((await request(g, route, { headers: auth })).status, 404, route);
  }
  const info = await request(g, '/api/info', { headers: { 'forwarded': 'host=attacker.invalid;proto=http', 'x-forwarded-host': 'attacker.invalid' } });
  assert.equal(info.json().callbackUrl, 'https://first.trycloudflare.com/oauth/callback');
  const discovery = (await request(g, '/.well-known/oauth-authorization-server')).json();
  assert.equal(discovery.issuer, 'https://first.trycloudflare.com');
  assert.equal((await request(g, '/.well-known/oauth-protected-resource/mcp')).json().resource, 'https://first.trycloudflare.com/mcp');
  assert.equal((await request(g, '/api/me')).status, 401);
  assert.equal((await request(g, '/api/me', { headers: { cookie: 'switchboard_session=' + localSession } })).status, 401);
  assert.equal((await request(g, '/api/me', { headers: { cookie: '__Host-switchboard_session=' + localSession } })).status, 401);
  assert.equal((await request(g, '/api/me', { headers: auth })).status, 200);
  assert.equal((await request(g, '/api/full', { headers: { authorization: 'Bearer ' + scoped } })).status, 403);
  assert.equal((await request(g, '/api/scoped/allowed', { headers: { authorization: 'Bearer ' + scoped } })).status, 200);
  assert.equal((await request(g, '/api/scoped/other', { headers: { authorization: 'Bearer ' + scoped } })).status, 403);
  const rpc = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } };
  const challenge = await request(g, '/mcp', { method: 'POST', body: rpc });
  assert.equal(challenge.status, 401);
  assert.match(String(challenge.headers['www-authenticate']), /https:\/\/first.trycloudflare.com/);
  assert.equal((await request(g, '/mcp', { method: 'POST', body: rpc, headers: { ...auth, accept: 'application/json, text/event-stream' } })).status, 200);
  assert.equal((await request(g, '/mcp', { method: 'POST', body: rpc, headers: { authorization: 'Bearer ' + legacyMcp } })).status, 401);
  const listRpc = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_connections', arguments: {} } };
  const mcpList = (await request(g, '/mcp', { method: 'POST', body: listRpc, headers: { authorization: 'Bearer ' + scoped } })).json();
  assert.deepEqual(mcpList.result.structuredContent.items.map((c: any) => c.id), ['allowed']);
  const deniedRpc = { ...listRpc, params: { name: 'call', arguments: { connection: 'other', path: '/' } } };
  assert.equal((await request(g, '/mcp', { method: 'POST', body: deniedRpc, headers: { authorization: 'Bearer ' + scoped } })).json().result.isError, true);
  const login = await request(g, '/api/auth/login', { method: 'POST', body: { username: 'fixture', password: 'fixture-password' },
    headers: { origin: 'https://first.trycloudflare.com', 'sec-fetch-site': 'same-origin' } });
  assert.equal(login.status, 200);
  const setCookie = String(login.headers['set-cookie']); assert.match(setCookie, /__Host-switchboard_session=/); assert.match(setCookie, /Secure/); assert.match(setCookie, /HttpOnly/); assert.doesNotMatch(setCookie, /Domain=/i);
  const cookie = setCookie.split(';')[0];
  const publicSession = cookie.split('=')[1]; assert.equal(users.sessionUser(publicSession), undefined);
  assert.equal((await request(g, '/api/me', { headers: { cookie } })).status, 200);
  assert.equal((await request(g, '/api/auth/logout', { method: 'POST', headers: { cookie, origin: 'http://localhost:8770', 'sec-fetch-site': 'same-origin' } })).status, 403);
  const invite = users.createLocalRecoveryInvite(user.id).url.split('#')[1];
  assert.equal((await request(g, '/api/auth/invite/' + invite)).status, 400);
  assert.equal((await request(g, '/api/auth/invite', { method: 'POST', headers: { origin: 'https://first.trycloudflare.com' }, body: { token: invite, password: 'new-password' } })).status, 400);
  const ordinary = users.createInvite(user.id).url.split('#')[1];
  assert.equal((await request(g, '/api/auth/invite/' + ordinary)).status, 200);
  const verifier = 'x'.repeat(43);
  const params = { response_type: 'code', client_id: 'fixture', redirect_uri: 'http://localhost:9876/cb',
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), resource: 'https://first.trycloudflare.com/mcp', approve: true };
  const consent = await request(g, '/api/oauth/authorize', { method: 'POST', headers: { cookie, origin: 'https://first.trycloudflare.com' }, body: params });
  assert.equal(consent.status, 200);
  const code = new URL(consent.json().redirect).searchParams.get('code');
  const exchange = { grant_type: 'authorization_code', client_id: params.client_id, redirect_uri: params.redirect_uri, code_verifier: verifier, code };
  const wrongOrigin = await tokenEndpoint.request('http://localhost:8770/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(exchange) });
  assert.equal((await wrongOrigin.json() as any).error, 'invalid_grant');
  assert.ok(one('SELECT 1 FROM oauth_codes WHERE code_hash = ?', sha256(code!)), 'wrong origin must not consume code');
  const secondConsent = await request(g, '/api/oauth/authorize', { method: 'POST', headers: { cookie, origin: 'https://first.trycloudflare.com' }, body: params });
  const secondCode = new URL(secondConsent.json().redirect).searchParams.get('code');
  const mismatchedResource = await request(g, '/oauth/token', { method: 'POST', body: { ...exchange, code: secondCode, resource: params.resource + '/' } });
  assert.equal(mismatchedResource.json().error, 'invalid_target');
  for (const resource of [null, false, 0, '', [], {}, ['https://first.trycloudflare.com/mcp']]) {
    const consent = (await request(g, '/api/oauth/authorize', { method: 'POST', headers: { cookie, origin: 'https://first.trycloudflare.com' }, body: params })).json();
    const code = new URL(consent.redirect).searchParams.get('code');
    const rejected = await request(g, '/oauth/token', { method: 'POST', body: { ...exchange, code, resource } });
    assert.equal(rejected.status, 400); assert.equal(rejected.json().access_token, undefined);
  }
  for (const resource of ['', 'https://first.trycloudflare.com', 'null', 'false']) {
    const consent = (await request(g, '/api/oauth/authorize', { method: 'POST', headers: { cookie, origin: 'https://first.trycloudflare.com' }, body: params })).json();
    const code = new URL(consent.redirect).searchParams.get('code');
    const rejected = await request(g, '/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...exchange, code: code!, resource }).toString() });
    assert.equal(rejected.status, 400); assert.equal(rejected.json().access_token, undefined);
  }
  const formConsent = (await request(g, '/api/oauth/authorize', { method: 'POST', headers: { cookie, origin: 'https://first.trycloudflare.com' }, body: params })).json();
  const formGrant = (await request(g, '/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...exchange, code: new URL(formConsent.redirect).searchParams.get('code')!, resource: params.resource }).toString() })).json();
  assert.ok(formGrant.access_token);
  assert.equal((await request(g, '/api/me', { headers: { authorization: 'Bearer ' + formGrant.access_token } })).status, 401);
  const token = (await request(g, '/oauth/token', { method: 'POST', body: exchange })).json().access_token;
  assert.ok(token);
  assert.equal((await request(g, '/mcp', { method: 'POST', body: rpc, headers: { authorization: 'Bearer ' + token } })).status, 200);
  assert.equal((await request(g, '/api/me', { headers: { authorization: 'Bearer ' + token } })).status, 401);
  assert.equal(users.tokenUser(token), undefined);
  assert.equal((await request(g, '/api/stream')).status, 401);
  assert.equal((await request(g, '/api/stream', { headers: auth })).json().code, 'unsupported_transport');
  assert.equal((await request(g, '/api/buffered-stream', { headers: auth })).json().code, 'unsupported_transport');
  assert.equal(cancelled, 2);
  await command('revoke', { generation: g.generation });
  assert.equal(ingress.status().state, 'off');
  assert.equal(one('SELECT 1 FROM sessions WHERE token_hash = ?', sha256(publicSession)), undefined);
  assert.equal(one('SELECT 1 FROM api_tokens WHERE token_hash = ?', sha256(token)), undefined);
  assert.ok(users.tokenUser(general)); assert.ok(users.sessionUser(localSession));
  await assert.rejects(request(g, '/api/info'));
  await assert.rejects(commit(g, proof), /Stale/);

  const stable = await prepare('stable'); const stableProof = await stage(stable, 'https://stable.example.com');
  await commit(stable, stableProof);
  const stableRequest = (route: string, extra: Parameters<typeof open>[2] = {}) => open(stable, route, { ...extra, host: 'stable.example.com' });
  const stream = await stableRequest('/api/stream', { headers: auth });
  assert.equal(stream.statusCode, 200); assert.equal(stream.headers['content-type'], 'text/event-stream');
  const [chunk] = await once(stream, 'data'); assert.match(String(chunk), /first/);
  const candidate = await prepare('stable'); const candidateProof = await stage(candidate, 'https://replacement.example.com');
  assert.equal((await request(stable, '/api/info', { host: 'stable.example.com' })).status, 200);
  assert.equal((await request(candidate, '/api/info', { host: 'replacement.example.com' })).status, 503);
  await command('revoke', { generation: candidate.generation }); // Failed rotation keeps old route.
  assert.equal((await request(stable, '/api/info', { host: 'stable.example.com' })).status, 200);
  await assert.rejects(commit(candidate, candidateProof));
  const next = await prepare('stable'); const nextProof = await stage(next, 'https://replacement.example.com');
  const closed = new Promise<void>(resolve => stream.once('close', resolve)); stream.on('error', () => {});
  await commit(next, nextProof); await closed;
  assert.equal((await request(stable, '/api/info', { host: 'stable.example.com' })).status, 421);
  await assert.rejects(command('revoke', { generation: stable.generation }));
  assert.equal(ingress.status().generation, next.generation);
  await command('revoke', { generation: next.generation });

  const restarted = await prepare('stable'); const restartedProof = await stage(restarted, 'https://replacement.example.com');
  await commit(restarted, restartedProof); // Stable reservation can restart, with a new session generation.
  await command('revoke', { generation: restarted.generation });
  assert.equal(requestOrigin.getStore(), undefined);
  assert.equal(config.publicUrl, 'http://localhost:8770');
});

test('owned runtime advertises the versioned IPC, requires setup, and revokes ingress on owner loss', { timeout: 20000 }, async () => {
  const { desktopOwnerConsoleProofPath } = await import('../server/desktop-owner-console.ts');
  const { ownerConsoleChannelPath } = await import('../server/owner-console.ts');
  const net = await import('node:net');
  const reserve = net.createServer();
  await new Promise<void>(resolve => reserve.listen(0, '127.0.0.1', resolve));
  const port = (reserve.address() as import('node:net').AddressInfo).port;
  await new Promise<void>(resolve => reserve.close(() => resolve()));
  const base = `http://127.0.0.1:${port}`;
  const emptyPlugins = path.join(dir, 'empty-plugins'); fs.mkdirSync(emptyPlugins, { recursive: true });
  const child = fork(path.resolve(import.meta.dirname, '../server/main.ts'), [], {
    env: { ...process.env, SWITCHBOARD_DATA_DIR: path.join(dir, 'owned-data'), SWITCHBOARD_PORT: String(port),
      SWITCHBOARD_HOST: '127.0.0.1', SWITCHBOARD_PUBLIC_URL: base, SWITCHBOARD_INSTALL_MODE: 'runtime',
      SWITCHBOARD_BUILTIN_PLUGINS_DIR: emptyPlugins, SWITCHBOARD_LOCAL_ACCOUNT_RECOVERY: '1', SWITCHBOARD_UPDATE_CHECKS: 'false' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let output = '';
  child.stdout?.on('data', chunk => { output += chunk; }); child.stderr?.on('data', chunk => { output += chunk; });
  let sequence = 0;
  let desktopSocket: WebSocket | undefined;
  const ipc = (action: string, payload?: unknown) => new Promise<any>((resolve, reject) => {
    const id = ++sequence;
    const timeout = setTimeout(() => { child.off('message', received); reject(Error('IPC timeout: ' + output)); }, 5000);
    const received = (m: any) => { if (m.kind !== 'local-manager' || m.id !== id) return; clearTimeout(timeout); child.off('message', received); resolve(m); };
    child.on('message', received); child.send({ kind: 'local-manager', id, action, payload });
  });
  try {
    const until = Date.now() + 10000;
    while (!output.includes('Switchboard listening') && Date.now() < until) {
      assert.equal(child.exitCode, null, output); await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.match(output, /Switchboard listening/);
    let status = (await ipc('status')).result;
    assert.equal(status.ready, false); assert.equal(status.sharing.protocol, 2);
    assert.equal(status.ownerConsoleV1, false);
    assert.ok((await ipc('openOwnerConsole')).error);
    const payload = { protocol: 2, instance: status.sharing.instance, operation: 'prepare', mode: 'instant', cert, key };
    assert.ok((await ipc('public-sharing', payload)).error);
    const setup = (await ipc('bootstrap')).result.setupUrl;
    assert.ok(setup);
    const setupResult = await fetch(base + '/api/auth/invite', { method: 'POST', headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ token: setup.split('#')[1], password: 'fixture-password' }) });
    assert.equal(setupResult.status, 200);
    const localCookie = setupResult.headers.get('set-cookie')!.split(';')[0];
    status = (await ipc('status')).result; assert.equal(status.ready, true);
    assert.equal(status.ownerConsoleV1, true);
    assert.equal((await ipc('bootstrap')).result.ownerConsoleV1, true);
    const window = (await ipc('openOwnerConsole')).result;
    assert.match(window.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const proofUrl = window.origin + desktopOwnerConsoleProofPath;
    assert.equal((await fetch(base + desktopOwnerConsoleProofPath, { method: 'POST', headers: { cookie: localCookie, origin: base } })).status, 404);
    assert.equal((await fetch(window.origin + '/api/me', { headers: { cookie: localCookie } })).status, 404);
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const socket = new WebSocket(window.origin.replace('http:', 'ws:') + ownerConsoleChannelPath, {
      origin: window.origin, headers: { cookie: localCookie },
    });
    desktopSocket = socket;
    const frame = async () => JSON.parse((await once(socket, 'message'))[0].toString());
    const signature = (nonce: string, operation: string, value: string) => sign('sha256',
      Buffer.from(JSON.stringify([window.origin, nonce, operation, value])),
      { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    const { nonce } = await frame();
    const username = 'admin';
    socket.send(JSON.stringify({
      type: 'login', username, password: 'fixture-password', payload: username,
      publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
      signature: signature(nonce, 'login', username),
    }));
    const required = await frame();
    assert.equal(required.type, 'desktop_proof_required');
    const proofHeaders = {
      origin: window.origin, 'sec-fetch-site': 'same-origin',
      'x-switchboard-owner-binding': required.binding, 'x-switchboard-owner-proof': window.challenge,
    };
    assert.equal((await fetch(proofUrl, { method: 'POST', headers: { ...proofHeaders, origin: base } })).status, 403);
    assert.equal((await fetch(proofUrl, { method: 'POST', headers: { ...proofHeaders, 'x-switchboard-owner-binding': 'wrong' } })).status, 403);
    const admitted = frame();
    assert.equal((await fetch(proofUrl, { method: 'POST', headers: proofHeaders })).status, 204);
    const identified = await admitted;
    assert.equal(identified.type, 'signed_in');
    assert.equal((await fetch(proofUrl, { method: 'POST', headers: proofHeaders })).status, 403);
    socket.send(JSON.stringify({ type: 'call', operation: 'status', payload: '{}',
      signature: signature(identified.nonce, 'status', '{}') }));
    assert.deepEqual((await frame()).result, { providerReady: false });
    const closed = once(socket, 'close');
    assert.deepEqual((await ipc('closeOwnerConsole', { windowId: window.windowId })).result, { closed: true });
    await closed;
    const abandonedWindow = (await ipc('openOwnerConsole')).result;

    const g = (await ipc('public-sharing', payload)).result; assert.ok(g.generation);
    const proof = (await ipc('public-sharing', { ...payload, operation: 'stage', generation: g.generation, origin: 'https://first.trycloudflare.com' })).result;
    assert.equal((await request(g, '/api/info')).status, 503);
    assert.equal((await request(g, new URL(proof.probeUrl).pathname + new URL(proof.probeUrl).search)).text, proof.expectedResponse);
    const committed = await ipc('public-sharing', { ...payload, operation: 'commit', generation: g.generation, proof: proof.expectedResponse });
    assert.equal(committed.result.state, 'online');
    const remoteInfo = (await request(g, '/api/info')).json();
    assert.equal(remoteInfo.publicUrl, 'https://first.trycloudflare.com');
    assert.equal(remoteInfo.localManagement, false);
    assert.equal((await fetch(base + '/api/info').then(r => r.json()) as any).localManagement, true);
    assert.equal((await request(g, '/api/admin/updates', { headers: { cookie: localCookie } })).status, 404);
    assert.equal((await request(g, '/api/me', { headers: { cookie: localCookie } })).status, 401);
    assert.equal((await fetch(base + '/api/me', { headers: { cookie: localCookie } })).status, 200);
    assert.equal((await request(g, '/api/auth/invite/' + setup.split('#')[1])).status, 400);
    const unknown = await ipc('unsupported-old-action'); assert.ok(unknown.error);
    assert.equal((await fetch(base + '/readyz')).status, 200, 'unsupported actions preserve local service');
    const exited = once(child, 'exit'); child.disconnect(); await exited;
    await assert.rejects(request(g, '/api/info'));
    await assert.rejects(fetch(abandonedWindow.origin));
  } finally {
    desktopSocket?.terminate();
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      if (child.connected) child.disconnect(); else child.kill();
      await exited;
    }
  }
});

test('plugin OAuth flows retain their initiating origin and exact callback and reject retired completions', async () => {
  const { plugins } = await import('../server/plugins/manager.ts');
  const { startConnect, completeRedirect } = await import('../server/connections.ts');
  const controller = new AbortController();
  const context = { url: 'https://flow.trycloudflare.com', generation: 'flow-generation', mode: 'instant' as const, signal: controller.signal };
  let callback = '';
  let finish: (() => void) | undefined;
  const service: import('../server/plugins/api.ts').ServiceDefinition = {
    id: 'origin-fixture', name: 'Origin fixture', baseUrl: 'https://api.example.com',
    authMethods: [{ id: 'redirect', name: 'Redirect',
      connect: args => ({ redirect: 'https://provider.example.com/authorize', pending: { callback: args.callbackUrl } }),
      callback: async args => {
        callback = args.callbackUrl;
        if (args.params.code === 'hold') await new Promise<void>(resolve => { finish = resolve; });
        return { credentials: { value: 'synthetic' } };
      },
      authorize() {},
    }],
  };
  plugins.services.set(service.id, { service, pluginId: 'origin-fixture' });
  try {
    const local = await startConnect(user, { service: service.id, name: 'local-flow' });
    assert.equal(local.status, 'redirect'); if (local.status !== 'redirect') throw Error('Expected redirect');
    assert.equal(one('SELECT redirect_uri FROM connect_flows WHERE id = ?', local.flowId)?.redirect_uri, 'http://localhost:8770/oauth/callback');
    await assert.rejects(requestOrigin.run(context, () => completeRedirect(local.flowId, { code: 'good' }, user)), /expired/);
    const flow = await requestOrigin.run(context, () => startConnect(user, { service: service.id, name: 'public-flow' }));
    assert.equal(flow.status, 'redirect'); if (flow.status !== 'redirect') throw Error('Expected redirect');
    await assert.rejects(completeRedirect(flow.flowId, { code: 'good' }, user), /expired/);
    const connected = await requestOrigin.run(context, () => completeRedirect(flow.flowId, { code: 'good' }, user));
    assert.equal(connected.name, 'public-flow');
    assert.equal(callback, 'https://flow.trycloudflare.com/oauth/callback');
    const pending = await requestOrigin.run(context, () => startConnect(user, { service: service.id, name: 'retired-flow' }));
    if (pending.status !== 'redirect') throw Error('Expected redirect');
    const completion = requestOrigin.run(context, () => completeRedirect(pending.flowId, { code: 'hold' }, user));
    // Attach rejection handler before simulating retirement.
    const rejected = assert.rejects(completion, /retired/);
    while (!finish) await new Promise(resolve => setImmediate(resolve));
    controller.abort(); finish(); await rejected;
    assert.equal(one("SELECT 1 FROM connections WHERE name = 'retired-flow'"), undefined);
    await assert.rejects(requestOrigin.run(context, () => startConnect(user, { service: service.id, name: 'late-start' })), /retired/);
  } finally { plugins.services.delete(service.id); }
});

test('public WebSocket proxy authenticates in its origin and closes established upgrades on retirement', { timeout: 10000 }, async () => {
  const { WebSocket, WebSocketServer } = await import('ws');
  const { plugins } = await import('../server/plugins/manager.ts');
  const { startConnect } = await import('../server/connections.ts');
  const { stopWebSockets } = await import('../server/websocket-transport.ts');
  const upstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(upstream, 'listening');
  upstream.on('connection', ws => ws.on('message', data => ws.send(data)));
  const port = (upstream.address() as import('node:net').AddressInfo).port;
  const service: import('../server/plugins/api.ts').ServiceDefinition = {
    id: 'public-ws-fixture', name: 'Public WS fixture', baseUrl: `http://127.0.0.1:${port}`,
    authMethods: [{ id: 'direct', name: 'Direct', connect: () => ({ credentials: {} }), authorize() {} }],
    websocket: { endpoint: `ws://127.0.0.1:${port}`, proxy: true, operations: [], createSession: () => ({ call: async () => ({}) }) },
  };
  plugins.services.set(service.id, { service, pluginId: service.id });
  let ws: InstanceType<typeof WebSocket> | undefined;
  try {
    const connected = await startConnect(user, { service: service.id, name: 'public-ws' });
    if (connected.status !== 'connected') throw Error('Expected connection');
    const g = await prepare(); const proof = await stage(g); await commit(g, proof);
    const target = g.ingressUrl.replace('https:', 'wss:') + `/api/connections/${connected.connection.id}/websocket/proxy`;
    const options = { ca: cert, servername: 'ingress.fixture', headers: { host: 'first.trycloudflare.com' } };
    const denied = new WebSocket(target, options);
    await assert.rejects(once(denied, 'open'), /401/);
    const wrongOrigin = new WebSocket(target, { ...options, headers: { ...options.headers, host: 'wrong.trycloudflare.com', ...auth } });
    await assert.rejects(once(wrongOrigin, 'open'));
    ws = new WebSocket(target, { ...options, headers: { ...options.headers, ...auth } });
    await once(ws, 'open');
    const received = once(ws, 'message'); ws.send('echo'); assert.equal(String((await received)[0]), 'echo');
    const closed = new Promise<void>(resolve => ws!.once('close', () => resolve()));
    await command('revoke', { generation: g.generation }); await closed;
  } finally {
    ws?.terminate(); stopWebSockets(); plugins.services.delete(service.id);
    for (const client of upstream.clients) client.terminate();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
});

test('Stable metadata: invalid existing values and creation races preserve exact bytes and require recovery', async () => {
  const file = path.join(dir, 'public-ingress.json');
  const original = fs.readFileSync(file), valid = JSON.parse(original.toString());
  const invalid = ['', 'null\n', ' false \r\n', '0', 'true', '""', '"endpoint"', '[]', '[{}]', '{}', '{',
    JSON.stringify({ ...valid, version: 0 }), JSON.stringify({ ...valid, port: '8770' }),
    JSON.stringify({ ...valid, port: 0 }), JSON.stringify({ ...valid, port: 65536 }), JSON.stringify({ ...valid, port: 1.5 }),
    JSON.stringify({ ...valid, fingerprint256: 'wrong' }), JSON.stringify({ ...valid, extra: true })];
  const recovery = (error: any) => error?.code === 'stable_endpoint_recovery_required' && /local recovery/.test(error.message);
  try {
    for (const raw of invalid) {
      const bytes = Buffer.from(raw); fs.writeFileSync(file, bytes);
      const core = new PublicIngress(r => app.fetch(r), () => true);
      try {
        await assert.rejects(core.action({ protocol: 2, instance: core.instance, operation: 'prepare', mode: 'stable', cert, key }), recovery);
        assert.deepEqual(fs.readFileSync(file), bytes); assert.equal(core.status().state, 'off');
      } finally { core.stop(); }
    }
    fs.unlinkSync(file);
    const core = new PublicIngress(r => app.fetch(r), () => true);
    try {
      const preparation = core.action({ protocol: 2, instance: core.instance, operation: 'prepare', mode: 'stable', cert, key });
      // A file introduced while the ephemeral listener is opening must not be replaced either.
      const bytes = Buffer.from(' null \r\n'); fs.writeFileSync(file, bytes);
      await assert.rejects(preparation, recovery); assert.deepEqual(fs.readFileSync(file), bytes);
    } finally { core.stop(); }
    const formatted = Buffer.from(JSON.stringify(valid, null, 2) + '\n'); fs.writeFileSync(file, formatted);
    const restarted = await prepare('stable');
    assert.equal(new URL(restarted.ingressUrl).port, String(valid.port));
    assert.deepEqual(fs.readFileSync(file), formatted); await command('revoke', { generation: restarted.generation });
  } finally { fs.writeFileSync(file, original); }
});
