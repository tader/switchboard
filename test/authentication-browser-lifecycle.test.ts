import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CDP } from '../server/authentication-browser.ts';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'swb-browser-lifecycle-'));
process.env.SWITCHBOARD_DATA_DIR = dir;
process.env.SWITCHBOARD_PUBLIC_URL = 'http://localhost';
const { initDb, run, one } = await import('../server/db.ts');
const { initKey, encrypt, decrypt } = await import('../server/crypto.ts');
const { createUser } = await import('../server/users.ts');
const core = await import('../server/browser-profiles.ts');
const { plugins } = await import('../server/plugins/manager.ts');
const flows = await import('../server/connections.ts');
import type { AuthMethod } from '../server/plugins/api.ts';
initKey(); initDb();
const user = createUser('fixture-owner', 'admin');
// A standalone child exercises the real owner process and private pipes. No
// account data, installed browser, display or network is needed.
const executable = path.join(dir, 'browser');
await fs.writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { Socket } = require('node:net');
const profile = process.argv.find(a => a.startsWith('--user-data-dir=')).slice(16);
const mode = fs.readFileSync(path.join(profile, 'mode'), 'utf8');
if (mode === 'resistant') process.on('SIGTERM', () => {});
const pidFile = path.join(profile, 'browser-pid');
try { process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0); process.exit(42); } catch {}
fs.writeFileSync(pidFile, String(process.pid));
if (mode === 'exit') process.exit(23);
if (mode === 'signal') process.kill(process.pid, 'SIGTERM');
const input = new Socket({ fd: 3, readable: true, writable: false });
const output = new Socket({ fd: 4, readable: false, writable: true });
let buffer = '';
input.on('data', chunk => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\\0')) !== -1) {
    const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
    if (message.method === 'Fixture.exit') process.exit(message.params.code ?? 0);
    if (message.method === 'Fixture.signal') process.kill(process.pid, 'SIGTERM');
    if (message.method === 'Fixture.slowExit') { output.end(); setTimeout(() => process.exit(0), 600); continue; }
    if (message.method === 'Fixture.drop') { output.end(); continue; }
    if (message.method === 'Fixture.hang' || mode === 'unresponsive') continue;
    output.write(JSON.stringify({ id: message.id, result: { product: 'synthetic' } }) + '\\0');
    if (message.method === 'Browser.close') output.end(() => process.exit(0));
  }
});
`, { mode: 0o700 });
after(async () => { await core.stopBrowserProfiles(); await fs.rm(dir, { recursive: true, force: true }); });
const supported = process.platform !== 'win32'; // Windows cannot execute a shebang fixture.
let counter = 0;
async function fixture(mode = 'ready') {
  const id = `profile-${++counter}`, flow = `flow-${counter}`;
  run('INSERT INTO browser_profiles(id,user_id,browser_path,created_at) VALUES(?,?,?,?)', id, user.id, executable, Date.now());
  const profile = path.join(dir, 'browser-profiles', id);
  await fs.mkdir(profile, { recursive: true }); await fs.writeFile(path.join(profile, 'mode'), mode);
  const lease = await core.reserveBrowserProfile(user.id, 'fixture', flow, id);
  return { id, flow, profile, lease };
}

test('early browser exit rejects a pending control command as a startup failure', { skip: !supported, timeout: 60000 }, async () => {
  const f = await fixture('exit'); const browser = new CDP(executable, f.profile);
  try { await assert.rejects(browser.call('Browser.getVersion'), { code: 'browser_start_failed' }); }
  finally { await browser.close(); await core.releaseBrowserFlow(f.flow); }
});

test('early exit while lease waits for events fails before plugin work starts', { skip: !supported, timeout: 60000 }, async () => {
  const f = await fixture('exit'); let started = false;
  try {
    await assert.rejects(f.lease.run({ headless: true }, async () => { started = true; return new Promise(() => {}); }), { code: 'browser_start_failed' });
    assert.equal(started, false);
  } finally { await core.releaseBrowserFlow(f.flow); }
});

for (const [command, params, code] of [
  ['Fixture.exit', { code: 0 }, 'browser_closed'],
  ['Fixture.slowExit', {}, 'browser_closed'],
  ['Fixture.exit', { code: 23 }, 'browser_exited'],
  ['Fixture.signal', {}, 'browser_exited'],
  ['Fixture.drop', {}, 'browser_control_failed'],
] as const) {
  test(`${command} ${JSON.stringify(params)} ends an event wait and permits retry`, { skip: !supported, timeout: 60000 }, async () => {
    const f = await fixture();
    let operationSignal: AbortSignal | undefined;
    try {
      await fs.writeFile(path.join(f.profile, 'marker'), 'synthetic-session');
      await assert.rejects(f.lease.run({ headless: true }, async (browser, signal) => {
        operationSignal = signal;
        void browser.call(command, params).catch(() => {});
        return new Promise(() => {});
      }), (error: any) => {
        assert.equal(error.code, code);
        assert.deepEqual(error.browserFailure, {
          exitCode: command === 'Fixture.exit' ? params.code : command === 'Fixture.slowExit' ? 0 : null,
          signal: command === 'Fixture.signal' ? 'SIGTERM' : null,
          ready: true, expectedShutdown: false,
        });
        return true;
      });
      assert.equal(operationSignal?.aborted, true);
      // The lock and the exact profile are reusable immediately after cleanup.
      const value = await f.lease.run({ headless: true }, async browser => {
        assert.equal((await browser.call('Browser.getVersion')).product, 'synthetic');
        return fs.readFile(path.join(f.profile, 'marker'), 'utf8');
      });
      assert.equal(value, 'synthetic-session');
    } finally { await core.releaseBrowserFlow(f.flow); }
  });
}

test('normal browser cleanup preserves a completed authentication result', { skip: !supported, timeout: 60000 }, async () => {
  const f = await fixture();
  try { assert.deepEqual(await f.lease.run({ headless: true }, async () => ({ credentials: 'synthetic-result' })), { credentials: 'synthetic-result' }); }
  finally { await core.releaseBrowserFlow(f.flow); }
});

test('cancellation and deadlines interrupt startup and event waits, releasing the lock', { skip: !supported, timeout: 60000 }, async () => {
  for (const mode of ['unresponsive', 'ready']) {
    const f = await fixture(mode);
    try {
      const controller = new AbortController(), reason = new Error('synthetic cancellation');
      const attempt = f.lease.run({ headless: true, signal: controller.signal }, async () => new Promise(() => {}));
      const check = assert.rejects(attempt, e => e === reason);
      controller.abort(reason); await check;
      await assert.rejects(f.lease.run({ headless: true, timeoutMs: 500 }, async () => new Promise(() => {})), { name: 'TimeoutError' });
      if (mode === 'ready') {
        const active = new AbortController();
        await assert.rejects(f.lease.run({ headless: true, signal: active.signal }, async () => {
          active.abort(reason); return new Promise(() => {});
        }), e => e === reason);
      }
      await fs.writeFile(path.join(f.profile, 'mode'), 'ready');
      assert.equal(await f.lease.run({ headless: true }, async () => 'retry'), 'retry');
    } finally { await core.releaseBrowserFlow(f.flow); }
  }
});

test('failed reconnect preserves credentials, profile identity and legacy directory; retry updates the same connection', { skip: !supported, timeout: 60000 }, async () => {
  const method: AuthMethod = {
    id: 'browser', name: 'Browser', browserProfile: { legacyPath: () => 'synthetic-browser', browserPath: executable },
    async connect(args) {
      return args.browserProfile!.run({ headless: true }, async () => ({ credentials: { marker: 'replacement' }, account: { id: 'fixture', label: 'Fixture' } }));
    },
    authorize() {},
  };
  plugins.services.set('fixture-lifecycle', { pluginId: 'fixture-lifecycle', service: { id: 'fixture-lifecycle', name: 'Fixture', authMethods: [method] } });
  core.browserProfileOwner('fixture-lifecycle', 'fixture-lifecycle');
  const id = 'legacy-connection', profile = path.join(dir, 'plugin-data/fixture-lifecycle/synthetic-browser');
  run('INSERT INTO connections(id,user_id,name,service_id,method_id,config_enc,credentials_enc,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)', id, user.id, id, 'fixture-lifecycle', 'browser', encrypt({}), encrypt({ marker: 'previous' }), Date.now(), Date.now());
  await fs.mkdir(profile, { recursive: true }); await fs.writeFile(path.join(profile, 'mode'), 'exit');
  await fs.writeFile(path.join(profile, 'marker'), 'legacy-session');
  await assert.rejects(flows.startConnect(user, { service: 'fixture-lifecycle', connection: id }), /Could not start the authentication browser/);
  const failed = one('SELECT * FROM connections WHERE id = ?', id);
  assert.deepEqual(decrypt(failed.credentials_enc), { marker: 'previous' });
  assert.equal(await fs.readFile(path.join(profile, 'marker'), 'utf8'), 'legacy-session');
  assert.equal(one('SELECT managed FROM browser_profiles WHERE id = ?', failed.browser_profile_id).managed, 0);
  await fs.writeFile(path.join(profile, 'mode'), 'ready');
  const result = await flows.startConnect(user, { service: 'fixture-lifecycle', connection: id });
  assert.equal(result.status, 'connected');
  const updated = one('SELECT * FROM connections WHERE id = ?', id);
  assert.equal(updated.browser_profile_id, failed.browser_profile_id);
  assert.deepEqual(decrypt(updated.credentials_enc), { marker: 'replacement' });
  assert.equal(await fs.readFile(path.join(profile, 'marker'), 'utf8'), 'legacy-session');
  await flows.deleteConnection(user.id, id);
});

test('helper IPC loss ends pending calls and event waits with one reason and reaps the browser', { skip: !supported, timeout: 15000 }, async () => {
  const f = await fixture(); const browser = new CDP(executable, f.profile);
  try {
    await browser.ready();
    const pending = browser.call('Fixture.hang');
    const check = assert.rejects(pending, { code: 'browser_control_failed' });
    browser.child.disconnect();
    await check;
    const reason = await browser.failure;
    await assert.rejects(browser.call('Browser.getVersion'), e => e === reason);
  } finally { await browser.close(); await browser.exit; await core.releaseBrowserFlow(f.flow); }
});

test('control loss reaps a TERM-resistant browser before releasing its profile for retry', { skip: !supported, timeout: 20000 }, async () => {
  const f = await fixture('resistant');
  let pid: number | undefined;
  const alive = (value: number) => { try { process.kill(value, 0); return true; } catch { return false; } };
  try {
    await assert.rejects(f.lease.run({ headless: true }, async browser => {
      pid = Number(await fs.readFile(path.join(f.profile, 'browser-pid'), 'utf8'));
      void browser.call('Fixture.drop').catch(() => {});
      return new Promise(() => {});
    }), { code: 'browser_control_failed' });
    assert.ok(pid);
    assert.equal(alive(pid), false, 'owned browser must be gone when the failed lease settles');
    assert.equal(await f.lease.run({ headless: true }, async () => 'immediate retry'), 'immediate retry');
  } finally {
    if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    await core.releaseBrowserFlow(f.flow);
  }
});
