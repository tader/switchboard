import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import https from 'node:https';
import readline from 'node:readline';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import * as tar from 'tar';
import { supportsPublicSharing } from '../shared/public-sharing.ts';

const repo = path.resolve(import.meta.dirname, '..');
async function freePort() {
  const listener = net.createServer(); await new Promise<void>(r => listener.listen(0, '127.0.0.1', r));
  const port = (listener.address() as net.AddressInfo).port; await new Promise<void>(r => listener.close(() => r())); return port;
}

test('native compatibility: only affirmative v2 bridge + v2 core enables Start/autostart; all four pairings retain local readiness', { timeout: 40000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sharing-compatibility-'));
  const fixture = path.join(import.meta.dirname, 'fixtures/public-sharing');
  const manifest = JSON.parse(fs.readFileSync(path.join(fixture, 'manifest.json'), 'utf8'));
  const roots: Record<string, string> = {};
  try {
    for (const version of ['baseline', 'v1', 'v2']) {
      const runtime = roots[version] = path.join(root, version); fs.mkdirSync(runtime);
      if (version === 'v2') {
        for (const dir of ['server', 'updater', 'shared', 'plugins']) fs.cpSync(path.join(repo, dir), path.join(runtime, dir), { recursive: true });
        fs.copyFileSync(path.join(repo, 'package.json'), path.join(runtime, 'package.json'));
      } else {
        const archive = path.join(fixture, version + '-runtime.tar.gz');
        assert.equal(createHash('sha256').update(fs.readFileSync(archive)).digest('hex'), manifest[version].sha256);
        tar.x({ sync: true, file: archive, cwd: runtime });
      }
      fs.symlinkSync(path.join(repo, 'node_modules'), path.join(runtime, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
      fs.mkdirSync(path.join(runtime, 'bin'));
      const binary = path.join(runtime, 'bin', process.platform === 'win32' ? 'node.exe' : 'node');
      fs.copyFileSync(process.execPath, binary); fs.chmodSync(binary, 0o700);
      fs.writeFileSync(path.join(runtime, '.prepared'), '');
      const versionNumber = JSON.parse(fs.readFileSync(path.join(runtime, 'package.json'), 'utf8')).version;
      fs.writeFileSync(path.join(runtime, 'build-info.json'), JSON.stringify({ version: versionNumber, revision: manifest[version]?.revision ?? 'a'.repeat(40) }));
    }
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=ingress.fixture', '-keyout', path.join(root, 'key.pem'), '-out', path.join(root, 'cert.pem')], { stdio: 'ignore' });
    const key = fs.readFileSync(path.join(root, 'key.pem'), 'utf8'), cert = fs.readFileSync(path.join(root, 'cert.pem'), 'utf8');
    for (const [bridge, core, expected] of [['v2', 'baseline', false], ['baseline', 'v2', false], ['v1', 'v2', false], ['v2', 'v2', true]] as const) {
      await t.test(bridge + ' bridge / ' + core + ' core', async () => {
        const name = bridge + '-' + core, port = await freePort(), base = `http://127.0.0.1:${port}`;
        const child = spawn(process.execPath, ['updater/desktop.ts'], { cwd: roots[bridge], stdio: ['pipe', 'pipe', 'pipe'] });
        const events: any[] = []; let stderr = '';
        readline.createInterface({ input: child.stdout }).on('line', line => events.push(JSON.parse(line)));
        child.stderr.on('data', chunk => { stderr += chunk; });
        const send = (value: object) => child.stdin.write(JSON.stringify(value) + '\n');
        const next = async (predicate: (event: any) => boolean) => {
          const until = Date.now() + 12000;
          while (Date.now() < until) {
            const index = events.findIndex(predicate); if (index >= 0) return events.splice(index, 1)[0];
            assert.equal(child.exitCode, null, stderr); await new Promise(r => setTimeout(r, 10));
          }
          throw Error('Bridge event deadline: ' + JSON.stringify(events) + stderr);
        };
        try {
          send({ action: 'start', settings: { mode: 'runtime', initialRelease: roots[core], stateDir: path.join(root, name + '-state'), dataDir: path.join(root, name + '-data'), appUrl: base,
            env: { SWITCHBOARD_HOST: '127.0.0.1', SWITCHBOARD_PORT: String(port), SWITCHBOARD_PUBLIC_URL: base, SWITCHBOARD_WATCH_PLUGINS: 'false', SWITCHBOARD_UPDATE_CHECKS: 'false' } } });
          const started = await next(e => e.event === 'started');
          assert.equal(started.sharingBridge?.priorityStop, bridge === 'v2' ? true : undefined);
          assert.ok(started.setupUrl);
          assert.equal((await fetch(base + '/api/auth/invite', { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ token: started.setupUrl.split('#')[1], password: 'fixture-password' }) })).status, 200);
          send({ action: 'status' }); const status = await next(e => e.event === 'status');
          assert.equal(status.ready, true); assert.equal((await fetch(base + '/readyz')).status, 200);
          const canStart = supportsPublicSharing(status.sharingBridge, status.sharing);
          assert.equal(canStart, expected, 'The same affirmative gate controls manual Start and saved autostart');
          if (core === 'v2') {
            assert.equal(status.sharing.protocol, 2);
            assert.equal(status.sharing.priorityStop, true, 'Core capability alone cannot certify the bridge');
          } else assert.equal(status.sharing, undefined);
          const payload = { protocol: 2, instance: status.sharing?.instance ?? 'unsupported' };
          send({ action: 'public-sharing', requestId: 'probe', payload: { ...payload, operation: 'status' } });
          const probe = await next(e => e.requestId === 'probe' || e.event === 'error');
          // v1's correlated success must still leave Start disabled. Baseline has no such action.
          if (bridge === 'v1') { assert.equal(probe.event, 'sharing-result'); assert.equal(probe.state, 'off'); assert.equal(canStart, false); }
          if (bridge === 'baseline') assert.equal(probe.event, 'error');
          if (bridge === 'v2' && !expected) {
            send({ action: 'public-sharing', requestId: 'prepare-unsupported', payload: { ...payload, operation: 'prepare', mode: 'instant', cert, key } });
            const refused = await next(e => e.requestId === 'prepare-unsupported');
            assert.ok(refused.error); assert.equal(refused.generation, undefined);
          }
          if (canStart) {
            let id = 0;
            const sharing = async (operation: string, extra: object = {}) => {
              const requestId = 'compatible-' + ++id; send({ action: 'public-sharing', requestId, payload: { ...payload, operation, ...extra } });
              const result = await next(e => e.requestId === requestId); assert.equal(result.error, undefined); return result;
            };
            for (const mode of ['instant', 'stable']) {
              const g = await sharing('prepare', { mode, cert, key });
              const host = mode === 'instant' ? 'compatible.trycloudflare.com' : 'stable.example.test';
              const proof = await sharing('stage', { generation: g.generation, origin: 'https://' + host });
              const url = new URL(proof.probeUrl);
              const body = await new Promise<string>((resolve, reject) => {
                const req = https.request(g.ingressUrl + url.pathname + url.search, { ca: cert, servername: 'ingress.fixture', headers: { host }, agent: false }, res => { let text = ''; res.on('data', chunk => text += chunk); res.on('end', () => resolve(text)); });
                req.on('error', reject); req.end();
              });
              assert.equal(body, proof.expectedResponse);
              assert.equal((await sharing('commit', { generation: g.generation, proof: proof.expectedResponse })).state, 'online');
              assert.equal((await sharing('stop')).state, 'off');
            }
          }
          assert.equal((await fetch(base + '/readyz')).status, 200);
          send({ action: 'status' }); assert.equal((await next(e => e.event === 'status')).ready, true);
        } finally {
          if (child.exitCode === null && child.signalCode === null) { child.stdin.end(); await once(child, 'exit'); }
        }
      });
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
