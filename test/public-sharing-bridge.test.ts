import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import readline from 'node:readline';
import { spawn, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { beginDesktopOwnerLogin } from './support/desktop-owner-console.ts';
import { supportsPublicSharing } from '../shared/public-sharing.ts';
import { pathToFileURL } from 'node:url';

const repo = path.resolve(import.meta.dirname, '..');
async function freePort() {
  const listener = net.createServer(); await new Promise<void>(r => listener.listen(0, '127.0.0.1', r));
  const port = (listener.address() as net.AddressInfo).port; await new Promise<void>(r => listener.close(() => r())); return port;
}
async function until<T>(fn: () => T | Promise<T>, message: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) { const result = await fn(); if (result) return result as NonNullable<T>; await new Promise(r => setTimeout(r, 10)); }
  throw Error('Timed out: ' + message);
}

test('native pipe: unchanged Stable rule across Stop/Start and core restart, retained-helper recovery, updater-priority Stop and delayed commit', { timeout: 35000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sharing-bridge-'));
  const runtime = path.join(root, 'runtime'); fs.mkdirSync(path.join(runtime, 'bin'), { recursive: true });
  for (const dir of ['server', 'updater', 'shared', 'plugins']) fs.cpSync(path.join(repo, dir), path.join(runtime, dir), { recursive: true });
  fs.copyFileSync(path.join(repo, 'package.json'), path.join(runtime, 'package.json'));
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(runtime, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.copyFileSync(process.execPath, path.join(runtime, 'bin', process.platform === 'win32' ? 'node.exe' : 'node')); fs.chmodSync(path.join(runtime, 'bin', process.platform === 'win32' ? 'node.exe' : 'node'), 0o700);
  const version = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version;
  fs.writeFileSync(path.join(runtime, '.prepared'), '');
  fs.writeFileSync(path.join(runtime, 'build-info.json'), JSON.stringify({ version, revision: 'a'.repeat(40) }));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=ingress.fixture', '-keyout', path.join(root, 'key.pem'), '-out', path.join(root, 'cert.pem')], { stdio: 'ignore' });
  const key = fs.readFileSync(path.join(root, 'key.pem'), 'utf8'), cert = fs.readFileSync(path.join(root, 'cert.pem'), 'utf8');
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const hold = path.join(root, 'hold-tick'), resume = path.join(root, 'resume-tick');
  const holdStatus = path.join(root, 'hold-status'), statusHeld = path.join(root, 'status-held'), resumeStatus = path.join(root, 'resume-status');
  const corePreload = path.join(root, 'status-delay.mjs');
  fs.writeFileSync(corePreload, `import fs from 'node:fs'; const send=process.send; if(send)process.send=function(m,...args){if(m.kind==='local-manager'&&m.result?.sharing?.state==='online'&&fs.existsSync(${JSON.stringify(holdStatus)})&&!fs.existsSync(${JSON.stringify(resumeStatus)})){fs.writeFileSync(${JSON.stringify(statusHeld)},'');const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(resumeStatus)})){clearInterval(t);send.call(process,m,...args);}},10);return true;}return send.call(process,m,...args);};`);
  const preload = path.join(root, 'tick.mjs');
  fs.writeFileSync(preload, `import fs from 'node:fs'; import readline from 'node:readline'; import {Controller} from ${JSON.stringify(pathToFileURL(path.join(repo, 'updater/engine.ts')).href)};
readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.action==='public-sharing')process.stdout.write(JSON.stringify({event:'fixture-request-read',requestId:m.requestId})+'\\n');});
const tick=Controller.prototype.tick; Controller.prototype.tick=async function(){
 if(fs.existsSync(${JSON.stringify(hold)})&&!fs.existsSync(${JSON.stringify(resume)})){
 process.stdout.write(JSON.stringify({event:'fixture-tick-held'})+'\\n');
 await new Promise(r=>{const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(resume)})){clearInterval(t);r();}},10)});
 const result=await tick.call(this);process.stdout.write(JSON.stringify({event:'fixture-tick-released'})+'\\n');return result;}return tick.call(this);};`);
  const child = spawn(process.execPath, ['--import', preload, 'updater/desktop.ts'], { cwd: repo, stdio: ['pipe', 'pipe', 'pipe'] });
  const events: any[] = []; let stderr = '';
  readline.createInterface({ input: child.stdout }).on('line', line => events.push(JSON.parse(line)));
  child.stderr.on('data', chunk => { stderr += chunk; });
  const send = (value: object) => child.stdin.write(JSON.stringify(value) + '\n');
  const wait = (predicate: (e: any) => boolean) => until(() => {
    const index = events.findIndex(predicate); if (index >= 0) return events.splice(index, 1)[0];
    if (events.some(e => e.event === 'error')) throw Error('Bridge failed: ' + JSON.stringify(events) + stderr);
    assert.equal(child.exitCode, null, stderr); return undefined;
  }, 'bridge event');
  const settings = { instance: 'local-manager', mode: 'runtime', initialRelease: runtime, stateDir: path.join(root, 'state'), dataDir: path.join(root, 'data'), appUrl: base,
    env: { NODE_OPTIONS: '--import ' + pathToFileURL(corePreload).href, SWITCHBOARD_HOST: '127.0.0.1', SWITCHBOARD_PORT: String(port), SWITCHBOARD_PUBLIC_URL: base, SWITCHBOARD_WATCH_PLUGINS: 'false', SWITCHBOARD_UPDATE_CHECKS: 'false' } };
  let sequence = 0, identity: any;
  const sharing = async (operation: string, extra: object = {}) => {
    const requestId = 'sharing-' + ++sequence;
    send({ action: 'public-sharing', requestId, payload: { ...identity, operation, ...extra } });
    return wait(e => e.event === 'sharing-result' && e.requestId === requestId);
  };
  const tls = (target: string, host: string, route = '/api/info') => new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = https.request(target + route, { ca: cert, servername: 'ingress.fixture', agent: false, headers: { host } }, res => {
      let text = ''; res.on('data', c => text += c); res.on('end', () => resolve({ status: res.statusCode!, text }));
    }); req.on('error', reject); req.setTimeout(2000, () => req.destroy(Error('TLS deadline'))); req.end();
  });
  let rule: Readonly<{ service: string; hostname: string }> | undefined;
  const connectorCredential = 'synthetic-connector-credential';
  // One retained fake connector/provider rule. No provider management credential or mutation API.
  const helper = http.createServer(async (req, res) => {
    try {
      if (req.headers.authorization !== 'Bearer ' + connectorCredential) { res.writeHead(401); res.end(); return; }
      const response = await tls(rule!.service, rule!.hostname, req.url);
      res.writeHead(response.status); res.end(response.text);
    } catch { res.writeHead(502); res.end(); }
  });
  await new Promise<void>(r => helper.listen(0, '127.0.0.1', r));
  const helperBase = `http://127.0.0.1:${(helper.address() as net.AddressInfo).port}`;
  const edge = http.createServer((req, res) => {
    const forwarded = http.request(helperBase + req.url, { headers: { authorization: 'Bearer ' + connectorCredential } }, response => { res.writeHead(response.statusCode!); response.pipe(res); });
    forwarded.on('error', () => { res.writeHead(502); res.end(); }); forwarded.end();
  });
  await new Promise<void>(r => edge.listen(0, '127.0.0.1', r));
  const providerBase = `http://127.0.0.1:${(edge.address() as net.AddressInfo).port}`;
  const providerRequest = async (route = '/api/info') => { const r = await fetch(providerBase + route); return { status: r.status, text: await r.text() }; };
  const start = async (redeem = true) => {
    send({ action: 'start', settings }); const started = await wait(e => e.event === 'started');
    if (started.setupUrl) {
      const db = new DatabaseSync(path.join(settings.dataDir, 'switchboard.db'), { readOnly: true });
      const purpose = db.prepare('SELECT purpose FROM invites').get()?.purpose; db.close();
      assert.equal(purpose, redeem ? 'initial-setup' : 'local-recovery');
    }
    if (started.setupUrl && redeem) {
      assert.equal((await fetch(base + '/api/auth/invite', { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ token: started.setupUrl.split('#')[1], password: 'fixture-password' }) })).status, 200);
    }
    send({ action: 'status' }); const status = await wait(e => e.event === 'status');
    identity = { protocol: 2, instance: status.sharing.instance }; assert.equal(status.sharing.protocol, 2);
    assert.equal(supportsPublicSharing(status.sharingBridge, status.sharing), true);
    return started;
  };
  const prove = async (g: any, host: string) => {
    const proof = await sharing('stage', { generation: g.generation, origin: 'https://' + host }); assert.ok(proof.expectedResponse);
    const u = new URL(proof.probeUrl);
    const response = rule?.hostname === host ? await providerRequest(u.pathname + u.search) : await tls(g.ingressUrl, host, u.pathname + u.search);
    assert.equal(response.text, proof.expectedResponse);
    assert.equal((await sharing('commit', { generation: g.generation, proof: proof.expectedResponse })).state, 'online');
    return proof;
  };
  try {
    await start();
    send({ action: 'status' });
    assert.equal((await wait(e => e.event === 'status')).ownerConsoleV1, true);
    send({ action: 'openOwnerConsole', requestId: 'owner-open' });
    const window = await wait(e => e.event === 'owner-console-result' && e.requestId === 'owner-open');
    assert.equal(window.action, 'openOwnerConsole');
    assert.match(window.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(typeof window.challenge, 'string');
    send({ action: 'closeOwnerConsole', requestId: 'owner-close', windowId: window.windowId });
    const closed = await wait(e => e.event === 'owner-console-result' && e.requestId === 'owner-close');
    assert.equal(closed.closed, true);
    await assert.rejects(fetch(window.origin));
    let g = await sharing('prepare', { mode: 'stable', cert, key }); assert.ok(g.ingressUrl);
    rule = Object.freeze({ service: g.ingressUrl, hostname: 'stable.example.test' }); const savedRule = JSON.stringify(rule);
    assert.equal((await fetch(helperBase + '/api/info')).status, 401);
    await prove(g, rule.hostname); assert.equal((await providerRequest()).status, 200);
    await sharing('stop'); assert.equal((await providerRequest()).status, 421);
    g = await sharing('prepare', { mode: 'stable', cert, key }); assert.equal(g.ingressUrl, rule.service); await prove(g, rule.hostname);
    send({ action: 'stop' }); await wait(e => e.event === 'stopped');
    const oldDb = new DatabaseSync(path.join(settings.dataDir, 'switchboard.db')); oldDb.exec("UPDATE users SET role='user',username='existing-user'"); oldDb.close();
    const recovery = await start(false);
    assert.ok(recovery.setupUrl);
    const restored = new DatabaseSync(path.join(settings.dataDir, 'switchboard.db'));
    restored.exec("UPDATE users SET password_hash=(SELECT password_hash FROM users WHERE username='existing-user') WHERE username='admin'"); restored.close();
    send({ action: 'status' }); await wait(e => e.event === 'status' && e.ready);
    g = await sharing('prepare', { mode: 'stable', cert, key }); assert.equal(g.ingressUrl, rule.service);
    await prove(g, rule.hostname);
    const ticket = recovery.setupUrl.split('#')[1];
    assert.equal((await fetch(base + '/api/auth/invite/' + ticket)).status, 200);
    assert.equal((await providerRequest('/api/auth/invite/' + ticket)).status, 400);
    assert.equal(JSON.stringify(rule), savedRule); assert.equal((await providerRequest()).status, 200);
    for (const mode of ['stable', 'instant']) {
      if (mode === 'instant') { await sharing('stop'); g = await sharing('prepare', { mode, cert, key }); await prove(g, 'retained.trycloudflare.com'); }
      const host: string = mode === 'stable' ? rule.hostname : 'retained.trycloudflare.com'; const target = g.ingressUrl;
      assert.equal((await sharing('suspend', { generation: g.generation })).state, 'suspended');
      assert.equal((await tls(target, host)).status, 503);
      // Force recovery to arrive while the real bridge is inside an updater tick.
      fs.rmSync(resume, { force: true }); fs.writeFileSync(hold, '');
      await wait(e => e.event === 'fixture-tick-held');
      const recovering = sharing('recover', { generation: g.generation });
      await wait(e => e.event === 'fixture-request-read' && e.requestId === 'sharing-' + sequence);
      assert.equal((await tls(target, host)).status, 503);
      assert.equal(events.some(e => e.event === 'sharing-result' && e.requestId === 'sharing-' + sequence), false, 'recovery must wait for the tick');
      fs.writeFileSync(resume, ''); await wait(e => e.event === 'fixture-tick-released');
      const proof = await recovering;
      assert.ok(proof.expectedResponse, JSON.stringify(proof));
      assert.equal((await tls(target, host)).status, 503);
      const u = new URL(proof.probeUrl); assert.equal((await tls(target, host, u.pathname + u.search)).text, proof.expectedResponse);
      assert.equal((await sharing('commit', { generation: g.generation, proof: proof.expectedResponse })).state, 'online');
      assert.equal((await tls(target, host)).status, 200);
      const stale = await sharing('recover', { generation: g.generation });
      const fresh = await sharing('recover', { generation: g.generation });
      assert.ok((await sharing('commit', { generation: g.generation, proof: stale.expectedResponse })).error);
      assert.equal((await sharing('commit', { generation: g.generation, proof: fresh.expectedResponse })).state, 'online');
      const cancelled = await sharing('recover', { generation: g.generation }); await sharing('stop');
      assert.ok((await sharing('commit', { generation: g.generation, proof: cancelled.expectedResponse })).error);
    }
    g = await sharing('prepare', { mode: 'stable', cert, key }); await prove(g, rule.hostname);
    const candidate = await sharing('prepare', { mode: 'stable', cert, key });
    const proof = await sharing('stage', { generation: candidate.generation, origin: 'https://replacement.example.test' });
    fs.rmSync(resume, { force: true }); fs.writeFileSync(hold, ''); await wait(e => e.event === 'fixture-tick-held');
    // Queue delayed commit behind the urgent Stop while the real bridge is busy in its tick.
    send({ action: 'public-sharing', requestId: 'stop-during-tick', payload: { ...identity, operation: 'stop' } });
    assert.equal((await wait(e => e.event === 'sharing-result' && e.requestId === 'stop-during-tick')).state, 'off');
    send({ action: 'status' }); const duringTick = await wait(e => e.event === 'status');
    assert.equal(duringTick.sharing.state, 'off'); assert.equal(duringTick.sharing.urls, undefined);
    assert.equal((await providerRequest()).status, 421);
    assert.equal((await tls(g.ingressUrl, 'replacement.example.test')).status, 421);
    send({ action: 'public-sharing', requestId: 'late-commit', payload: { ...identity, operation: 'commit', generation: candidate.generation, proof: proof.expectedResponse } });
    await wait(e => e.event === 'fixture-request-read' && e.requestId === 'late-commit');
    send({ action: 'public-sharing', requestId: 'cancel-queued-commit', payload: { ...identity, operation: 'stop' } });
    assert.equal((await wait(e => e.event === 'sharing-result' && e.requestId === 'cancel-queued-commit')).state, 'off');
    fs.writeFileSync(resume, ''); await wait(e => e.event === 'fixture-tick-released');
    assert.ok((await wait(e => e.event === 'sharing-result' && e.requestId === 'late-commit')).error);
    g = await sharing('prepare', { mode: 'stable', cert, key }); await prove(g, rule.hostname);
    // A pre-Stop status snapshot arriving after the acknowledgement must not restore URLs.
    fs.writeFileSync(holdStatus, ''); send({ action: 'status' });
    await until(() => fs.existsSync(statusHeld), 'core status held');
    assert.equal((await sharing('stop')).state, 'off');
    fs.writeFileSync(resumeStatus, '');
    const staleStatus = await wait(e => e.event === 'status'); assert.equal(staleStatus.sharing?.urls, undefined);
    const metadata = path.join(settings.dataDir, 'public-ingress.json');
    const savedMetadata = fs.readFileSync(metadata);
    try {
      for (const raw of ['null\n', ' false \r\n', '0', '""', '[]', '{}', '{']) {
        const bytes = Buffer.from(raw); fs.writeFileSync(metadata, bytes);
        const failed = await sharing('prepare', { mode: 'stable', cert, key });
        assert.equal(failed.code, 'stable_endpoint_recovery_required'); assert.match(failed.error, /local recovery/);
        assert.equal(failed.generation, undefined); assert.deepEqual(fs.readFileSync(metadata), bytes);
        assert.equal((await sharing('status')).state, 'off');
        assert.equal((await fetch(base + '/readyz')).status, 200);
      }
    } finally { fs.writeFileSync(metadata, savedMetadata); }
    // The local service remains usable after public Stop.
    assert.equal((await fetch(base + '/readyz')).status, 200);
    send({ action: 'openOwnerConsole', requestId: 'owner-before-eof' });
    const eofWindow = await wait(e => e.event === 'owner-console-result' && e.requestId === 'owner-before-eof');
    const login = await beginDesktopOwnerLogin(eofWindow);
    const admitted = login.frame();
    assert.equal((await login.prove()).status, 204);
    assert.equal((await admitted).type, 'signed_in');
    fs.rmSync(resume, { force: true });
    await wait(e => e.event === 'fixture-tick-held');
    const channelClosed = once(login.socket, 'close');
    const supervisorExited = once(child, 'exit');
    child.stdin.end();
    await channelClosed;
    assert.equal(child.exitCode, null, 'the owner channel retired while updater work was still held');
    await assert.rejects(fetch(eofWindow.origin));
    fs.writeFileSync(resume, '');
    await supervisorExited;
  } finally {
    fs.writeFileSync(resume, ''); fs.writeFileSync(resumeStatus, '');
    if (child.exitCode === null && child.signalCode === null) { child.stdin.end(); await once(child, 'exit'); }
    await new Promise<void>(r => edge.close(() => r())); await new Promise<void>(r => helper.close(() => r())); fs.rmSync(root, { recursive: true, force: true });
  }
});
