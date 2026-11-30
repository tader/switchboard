import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { acquireController, atomic, snapshotDigest, type Journal, type Settings } from '../updater/engine.ts';
import { finishNativeRetention } from '../updater/native-retention.ts';

function fixture(root: string) {
  const stateDir = path.join(root, 'state'), dataDir = path.join(root, 'data');
  const release = path.join(stateDir, 'releases', 'active'), previous = path.join(stateDir, 'releases', 'previous');
  const obsolete = path.join(stateDir, 'releases', 'obsolete'), backup = path.join(stateDir, 'backups', 'native-a0000000-0000-0000-0000-000000000000');
  const ownership = path.join(stateDir, 'snapshot-ownership');
  for (const directory of [dataDir, release, previous, obsolete, backup, ownership]) fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(backup, 'secret.key'), 'synthetic key');
  fs.writeFileSync(path.join(obsolete, '.prepared'), '');
  const snapshot = { inode: String(fs.statSync(backup, { bigint: true }).ino), digest: snapshotDigest(backup) };
  atomic(path.join(ownership, path.basename(backup) + '.json'), snapshot);
  const baseline = { release: previous, previous: obsolete };
  const pending = path.join(stateDir, 'runtime-retention.json');
  const success = path.join(stateDir, 'last-success.json');
  atomic(pending, { release, previous, backup, baseline, snapshot, started: false,
    plan: [{ path: 'releases/obsolete', inode: String(fs.statSync(obsolete, { bigint: true }).ino) }] });
  atomic(success, baseline);
  atomic(path.join(stateDir, 'current.json'), { release });
  const cancelled = { phase: 'cancelled', job: { id: 'new-cancelled-job' } } as Journal;
  atomic(path.join(stateDir, 'journal.json'), cancelled);
  const settings: Settings = { stateDir, dataDir, mode: 'runtime', instance: 'fixture', initialRelease: release, appUrl: 'http://127.0.0.1:8770', env: {} };
  return { settings, stateDir, release, previous, obsolete, backup, pending, success, baseline, cancelled };
}

test('native retention resumes partial deletion after a different API job was cancelled', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-retention-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const f = fixture(root);
  const lease = acquireController(f.settings);
  try {
    assert.throws(() => finishNativeRetention(f.settings, f.release, f.cancelled, target => {
      fs.unlinkSync(path.join(target, '.prepared'));
      throw Error('interrupted removal');
    }), /interrupted removal/);
    assert.ok(fs.existsSync(f.pending));
    assert.equal(JSON.parse(fs.readFileSync(f.success, 'utf8')).backup, f.backup);
  } finally { lease(); }
  const restarted = acquireController(f.settings);
  try {
    finishNativeRetention(f.settings, f.release, f.cancelled);
    assert.ok(!fs.existsSync(f.obsolete) && !fs.existsSync(f.pending));
    assert.ok(fs.existsSync(f.previous) && fs.existsSync(f.backup));
  } finally { restarted(); }
});

test('native retention preserves an older rollback record when the new snapshot changes', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-retention-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const f = fixture(root);
  fs.unlinkSync(path.join(f.backup, 'secret.key'));
  const lease = acquireController(f.settings);
  try {
    finishNativeRetention(f.settings, f.release, f.cancelled);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.success, 'utf8')), f.baseline);
    assert.ok(fs.existsSync(f.obsolete) && fs.existsSync(f.pending));
  } finally { lease(); }
});

test('native retention defers to a newer API success and unresolved recovery', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-retention-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const f = fixture(root);
  const lease = acquireController(f.settings);
  try {
    for (const phase of ['succeeded', 'recovery-required']) {
      const journal = { ...f.cancelled, phase };
      finishNativeRetention(f.settings, f.release, journal);
      assert.deepEqual(JSON.parse(fs.readFileSync(f.success, 'utf8')), f.baseline);
      assert.ok(fs.existsSync(f.obsolete) && fs.existsSync(f.pending));
    }
  } finally { lease(); }
});

test('macOS supervisor reclaims obsolete files without stopping the confirmed server', { skip: process.platform !== 'darwin', timeout: 20_000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-retention-'));
  const f = fixture(root);
  fs.mkdirSync(path.join(f.release, 'bin'));
  fs.symlinkSync(process.execPath, path.join(f.release, 'bin/node'));
  fs.mkdirSync(path.join(f.release, 'server'));
  fs.writeFileSync(path.join(f.release, 'server/main.ts'), `
    import { createServer } from 'node:http';
    createServer((_, response) => response.end('ready')).listen(Number(process.env.SWITCHBOARD_PORT), '127.0.0.1');
    process.on('message', (message: any) => process.send?.({ kind: 'local-manager', id: message.id, result: {} }));
    process.on('disconnect', () => process.exit(0));
  `);
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  f.settings.appUrl = `http://127.0.0.1:${address.port}`;
  f.settings.env.SWITCHBOARD_PORT = String(address.port);
  const supervisor = spawn(process.execPath, ['updater/desktop.ts'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  supervisor.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  supervisor.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const closed = new Promise<void>(resolve => supervisor.once('close', () => resolve()));
  t.after(async () => {
    if (supervisor.exitCode === null) supervisor.stdin.end(JSON.stringify({ action: 'quit' }) + '\n');
    await closed;
    fs.rmSync(root, { recursive: true, force: true });
  });
  supervisor.stdin.write(JSON.stringify({ action: 'start', settings: f.settings }) + '\n');
  for (let count = 0; count < 100 && fs.existsSync(f.pending); count++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.match(stdout, /"event":"started"/, stderr);
  assert.ok(!fs.existsSync(f.obsolete) && !fs.existsSync(f.pending), stderr);
  assert.equal(JSON.parse(fs.readFileSync(f.success, 'utf8')).previous, f.previous);
  assert.equal(await (await fetch(f.settings.appUrl + '/readyz')).text(), 'ready');
});
