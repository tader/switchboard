import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { fork, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

const repo = path.resolve(import.meta.dirname, '..');
async function until<T>(check: () => T | Promise<T>): Promise<NonNullable<T>> {
  const end = Date.now() + 10000;
  while (Date.now() < end) { const result = await check(); if (result) return result as NonNullable<T>; await new Promise(r => setTimeout(r, 20)); }
  throw Error('Fixture deadline');
}
async function port() { const s = net.createServer(); await new Promise<void>(r => s.listen(0, '127.0.0.1', r)); const p = (s.address() as net.AddressInfo).port; await new Promise<void>(r => s.close(() => r())); return p; }

test('production proxy: authenticated absolute targets, peer serialization, prompt live-SSE rejection, Stable incremental streaming, and reconnect isolation', { timeout: 25000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'public-proxy-'));
  const processes: ReturnType<typeof fork>[] = [];
  const wireFile = path.join(root, 'peer-wire.json');
  const preload = path.join(root, 'capture.mjs');
  fs.writeFileSync(preload, `import fs from 'node:fs'; import WebSocket from ${JSON.stringify(pathToFileURL(path.join(repo, 'node_modules/ws/wrapper.mjs')).href)};
const send=WebSocket.prototype.send;WebSocket.prototype.send=function(data,...args){try{const m=JSON.parse(String(data));if(m.type==='request'&&m.operation==='call')fs.writeFileSync(${JSON.stringify(wireFile)},JSON.stringify(m.payload));}catch{}return send.call(this,data,...args);};`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=ingress.fixture', '-keyout', path.join(root, 'key.pem'), '-out', path.join(root, 'cert.pem')], { stdio: 'ignore' });
  const cert = fs.readFileSync(path.join(root, 'cert.pem'), 'utf8'), key = fs.readFileSync(path.join(root, 'key.pem'), 'utf8');
  let streamClosed = 0;
  const upstream = http.createServer((req, res) => {
    if (req.url === '/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: first\n\n');
      const timer = setInterval(() => res.write('data: next\n\n'), 30);
      res.on('close', () => { clearInterval(timer); streamClosed++; }); return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ headers: req.headers, path: req.url }));
  });
  await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}`;
  const launch = async (name: string) => {
    const data = path.join(root, name); fs.mkdirSync(data, { recursive: true });
    const redirect = path.join(data, 'plugins/redirect-fixture'); fs.mkdirSync(redirect, { recursive: true });
    fs.writeFileSync(path.join(redirect, 'plugin.json'), JSON.stringify({ id: 'redirect-fixture', name: 'Redirect fixture', version: '1.0.0' }));
    fs.writeFileSync(path.join(redirect, 'index.ts'), `export const setup=()=>({services:[{id:'redirect-fixture',name:'Redirect fixture',baseUrl:'https://api.example.test',authMethods:[{id:'redirect',name:'Redirect',connect:args=>({redirect:'https://provider.example.test/authorize?callback='+encodeURIComponent(args.callbackUrl),pending:{}}),callback:args=>({credentials:{value:'synthetic'},account:{id:'synthetic-provider-account',label:args.callbackUrl}}),authorize(){}}]}]});`);
    const listenPort = await port(), base = `http://127.0.0.1:${listenPort}`;
    const child = fork(path.join(repo, 'test/support/fixture-main.ts'), [], { cwd: repo, execArgv: name === 'central' ? ['--import', preload] : [],
      env: { ...process.env, SWITCHBOARD_DATA_DIR: data, SWITCHBOARD_HOST: '127.0.0.1', SWITCHBOARD_PORT: String(listenPort), SWITCHBOARD_PUBLIC_URL: base, SWITCHBOARD_INSTALL_MODE: 'runtime', SWITCHBOARD_WATCH_PLUGINS: 'false', SWITCHBOARD_UPDATE_CHECKS: 'false' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    processes.push(child); let output = ''; child.stdout!.on('data', x => output += x); child.stderr!.on('data', x => output += x);
    let seq = 0;
    const ipc = (action: string, payload?: unknown) => new Promise<any>((resolve, reject) => {
      const id = ++seq; const timer = setTimeout(() => reject(Error('IPC timeout: ' + output)), 5000);
      const receive = (m: any) => { if (m.id !== id) return; clearTimeout(timer); child.off('message', receive); if (m.error) reject(Error(m.error)); else resolve(m.result); };
      child.on('message', receive); child.send({ kind: 'local-manager', id, action, payload });
    });
    await until(() => { assert.equal(child.exitCode, null, output); return output.includes('Switchboard listening'); });
    let cookie = '';
    const local = async (method: string, route: string, body?: unknown) => {
      const r = await fetch(base + route, { method, headers: { 'content-type': 'application/json', origin: base, cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
      if (r.headers.get('set-cookie')) cookie = r.headers.get('set-cookie')!.split(';')[0];
      const text = await r.text(); return { status: r.status, data: text ? JSON.parse(text) : undefined };
    };
    const bootstrap = await ipc('bootstrap');
    assert.equal((await local('POST', '/api/auth/invite', { token: bootstrap.setupUrl.split('#')[1], password: 'fixture-password' })).status, 200);
    return { ipc, local, base };
  };
  let central: Awaited<ReturnType<typeof launch>>;
  try {
    central = await launch('central'); const peer = await launch('peer');
    const me = (await central.local('GET', '/api/me')).data;
    const enrollment = (await central.local('POST', '/api/admin/peers', { name: 'Fixture peer', ownerUserId: me.id })).data;
    assert.equal((await peer.local('POST', '/api/admin/peers', { direction: 'outgoing', name: 'Fixture central', url: central.base, token: enrollment.token })).status, 201);
    const remote = (await peer.local('POST', '/api/connections', { service: 'http', method: 'token', name: 'shared-fixture', config: { baseUrl: upstreamUrl, token: 'provider-only-secret' } })).data.connection;
    const peerLink = await until(async () => (await peer.local('GET', '/api/admin/peers')).data.find((p: any) => p.state === 'online'));
    assert.equal((await peer.local('PUT', `/api/connections/${remote.id}/shares`, { peerIds: [peerLink.id] })).status, 200);
    const shared = await until(async () => (await central.local('GET', '/api/connections')).data.find((c: any) => c.name === 'shared-fixture'));
    const direct = (await central.local('POST', '/api/connections', { service: 'http', method: 'token', name: 'direct-fixture', config: { baseUrl: upstreamUrl, token: 'provider-only-secret' } })).data.connection;
    const general = (await central.local('POST', '/api/tokens', { name: 'General' })).data.secret;
    const limited = (await central.local('POST', '/api/tokens', { name: 'Limited', connectionIds: [direct.id] })).data.secret;
    const identity = { protocol: 2, instance: (await central.ipc('status')).sharing.instance };
    const sharing = (operation: string, extra: object = {}) => central.ipc('public-sharing', { ...identity, operation, ...extra });
    let current: any, host = 'first.trycloudflare.com';
    const open = (route: string, options: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) => new Promise<http.IncomingMessage>((resolve, reject) => {
      const body = options.body === undefined ? undefined : JSON.stringify(options.body);
      const req = https.request(current.ingressUrl + route, { ca: cert, servername: 'ingress.fixture', agent: false, method: options.method ?? 'GET', headers: { host, 'content-type': 'application/json', ...options.headers } }, resolve);
      req.on('error', reject); req.setTimeout(3000, () => req.destroy(Error('Public deadline'))); req.end(body);
    });
    const request = async (route: string, options: Parameters<typeof open>[1] = {}) => {
      const r = await open(route, options); let text = ''; for await (const chunk of r) text += chunk;
      return { status: r.statusCode!, headers: r.headers, text, data: () => JSON.parse(text) };
    };
    const activate = async (mode: string, hostname: string) => {
      current = await sharing('prepare', { mode, cert, key }); host = hostname;
      const proof = await sharing('stage', { generation: current.generation, origin: 'https://' + host }); const u = new URL(proof.probeUrl);
      assert.equal((await request(u.pathname + u.search)).text, proof.expectedResponse);
      await sharing('commit', { generation: current.generation, proof: proof.expectedResponse });
    };
    await activate('instant', host);
    const auth = { authorization: 'Bearer ' + general, 'x-hub-token': 'hub_private-fixture', 'x-switchboard-token': 'swb_private-fixture', cookie: 'switchboard_session=private-fixture', 'x-fixture-service': 'intended' };
    for (const id of [direct.id, shared.id]) {
      const absolute = `/proxy/${id}/${upstreamUrl}/ok`;
      assert.equal((await request(absolute)).status, 401);
      const ok = await request(absolute, { headers: auth }); assert.equal(ok.status, 200, ok.text);
      assert.equal(ok.data().headers.authorization, 'Bearer provider-only-secret');
      assert.equal(ok.data().headers.cookie, undefined); assert.equal(ok.data().headers['x-fixture-service'], 'intended');
      const wrongHost = await request(`/proxy/${id}/http://localhost:${new URL(upstreamUrl).port}/ok`, { headers: auth }); assert.equal(wrongHost.status, 400);
    }
    const captured = JSON.parse(fs.readFileSync(wireFile, 'utf8'));
    assert.equal(captured.transport.sse, false);
    for (const [name] of captured.input.headers) assert.ok(!/^(cookie|authorization|x-hub-|x-switchboard-)/i.test(name), name);
    assert.ok(captured.input.headers.some(([k, v]: string[]) => k === 'x-fixture-service' && v === 'intended'));
    assert.equal((await request(`/proxy/${shared.id}/ok`, { headers: { authorization: 'Bearer ' + limited } })).status, 403);
    const login = await request('/api/auth/login', { method: 'POST', headers: { origin: 'https://' + host }, body: { username: 'admin', password: 'fixture-password' } });
    const publicCookie = String(login.headers['set-cookie']).split(';')[0];
    assert.equal((await request(`/proxy/${shared.id}/${upstreamUrl}/ok`, { headers: { cookie: publicCookie } })).status, 200);
    const cookieWire = JSON.parse(fs.readFileSync(wireFile, 'utf8'));
    assert.ok(!cookieWire.input.headers.some(([k]: string[]) => /cookie|authorization/i.test(k)));
    for (const id of [direct.id, shared.id]) {
      for (const envelope of [false, true]) {
        const started = Date.now();
        const response = envelope ? await request('/api/call', { method: 'POST', headers: auth, body: { connection: id, url: '/stream' } }) : await request(`/proxy/${id}/stream`, { headers: auth });
        assert.equal(response.status, 409, response.text); assert.equal(response.data().code, 'unsupported_transport'); assert.equal(response.data().transport, 'sse');
        assert.equal(response.data().error, 'Live event streams require Stable Link or local access'); assert.ok(Date.now() - started < 2000);
      }
    }
    await until(() => streamClosed >= 4);
    // Real reconnect HTTP forms: only explicit overrides persist; cancellation is origin bound.
    const startFlow = (headers: Record<string, string>, extra: object = {}) => request('/api/connections', { method: 'POST', headers, body: { service: 'redirect-fixture', method: 'redirect', ...extra } });
    const complete = (flow: any) => request(`/api/connect/${flow.flowId}/complete`, { method: 'POST', headers: auth, body: { url: 'code' } });
    const flow = (await startFlow(auth, { name: 'default-callback' })).data(); const connection = (await complete(flow)).data().connection;
    assert.equal(connection.redirectUri, null); assert.equal(connection.account.label, 'https://' + host + '/oauth/callback');
    const localFlow = (await central.local('POST', '/api/connections', { service: 'redirect-fixture', method: 'redirect', name: 'local-cancel' })).data;
    assert.equal((await request(`/api/connect/${localFlow.flowId}`, { method: 'DELETE', headers: auth })).status, 404);
    assert.equal((await central.local('POST', `/api/connect/${localFlow.flowId}/complete`, { url: 'code' })).status, 200);
    const publicFlow = (await startFlow(auth, { name: 'public-cancel' })).data();
    assert.equal((await central.local('DELETE', `/api/connect/${publicFlow.flowId}`)).status, 404);
    assert.equal((await complete(publicFlow)).status, 200);
    const cancelled = (await startFlow(auth, { name: 'cancel-owned' })).data();
    assert.equal((await request(`/api/connect/${cancelled.flowId}`, { method: 'DELETE', headers: auth })).status, 200);
    assert.equal((await complete(cancelled)).status, 400);
    await sharing('stop'); await activate('instant', 'replacement.trycloudflare.com');
    const reconnect = (await request(`/api/connections/${connection.id}/reconnect`, { method: 'POST', headers: auth, body: { service: 'redirect-fixture', method: 'redirect', redirectUri: connection.redirectUri ?? '' } })).data();
    assert.equal(new URL(reconnect.url).searchParams.get('callback'), 'https://' + host + '/oauth/callback');
    const reconnectResponse = await complete(reconnect);
    assert.equal(reconnectResponse.status, 200, reconnectResponse.text);
    const reconnected = reconnectResponse.data().connection;
    assert.equal(reconnected.id, connection.id);
    assert.equal(reconnected.redirectUri, null);
    const manual = (await startFlow(auth, { name: 'manual', redirectUri: 'http://localhost:9876/manual' })).data();
    assert.equal(new URL(manual.url).searchParams.get('callback'), 'http://localhost:9876/manual');
    assert.equal((await complete(manual)).data().connection.redirectUri, 'http://localhost:9876/manual');
    await sharing('stop'); await activate('stable', 'stable.example.test');
    const stream = await open(`/proxy/${direct.id}/stream`, { headers: auth }); assert.equal(stream.statusCode, 200);
    const [first] = await once(stream, 'data'); assert.match(String(first), /first/);
    const [second] = await once(stream, 'data'); assert.match(String(second), /next/);
    stream.destroy(); await sharing('stop');
  } finally {
    for (const child of processes) if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.disconnect(); await exited; }
    upstream.closeAllConnections(); await new Promise<void>(r => upstream.close(() => r())); fs.rmSync(root, { recursive: true, force: true });
  }
});
