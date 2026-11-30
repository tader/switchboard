import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { acquireController, atomic, snapshotDigest, type Journal, type Settings } from '../updater/engine.ts';
import { finishNativeRetention, nativeRetentionVersion, sweepIdentity } from '../updater/native-retention.ts';

const native = { skip: nativeRetentionVersion !== 3 };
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
    sweepVersion: 3, sweepRoots: { backups: sweepIdentity(path.join(stateDir, 'backups')), releases: sweepIdentity(path.join(stateDir, 'releases')) } });
  atomic(success, baseline);
  atomic(path.join(stateDir, 'current.json'), { release });
  const cancelled = { phase: 'cancelled', job: { id: 'new-cancelled-job' } } as Journal;
  atomic(path.join(stateDir, 'journal.json'), cancelled);
  const settings: Settings = { stateDir, dataDir, mode: 'runtime', instance: 'fixture', initialRelease: release, appUrl: 'http://127.0.0.1:8770', env: {} };
  return { settings, stateDir, release, previous, obsolete, backup, pending, success, baseline, cancelled };
}

function addHistoryFixtures(f: ReturnType<typeof fixture>) {
  const history = path.join(f.stateDir, 'history');
  fs.mkdirSync(history);
  function artifact(relative: string) {
    const target = path.join(f.stateDir, relative);
    fs.mkdirSync(target);
    return target;
  }
  function historyEntry(id: string, record: object) {
    atomic(path.join(history, id + '.json'), { job: { id }, ...record });
  }
  function backup(job: string, inside: string) {
    const target = artifact('backups/' + job);
    atomic(path.join(target, 'update-control.json'), { job: { id: inside } });
    return target;
  }
  const goodID = '1'.repeat(32), exportID = '2'.repeat(32), recoveryID = '3'.repeat(32);
  const good = backup(goodID, goodID);
  fs.writeFileSync(path.join(good, 'database'), 'old database');
  const former = backup(exportID, 'unrelated-export');
  fs.writeFileSync(path.join(former, 'export.txt'), 'unrelated data');
  const heldBackup = backup(recoveryID, recoveryID);
  const heldRelease = artifact('releases/recovery');
  const lateRelease = artifact('releases/late-recovery');
  historyEntry(goodID, { phase: 'succeeded', backup: good });
  historyEntry(exportID, { phase: 'succeeded', backup: former });
  historyEntry(recoveryID, { phase: 'recovery-required', previous: heldRelease, target: heldRelease, backup: heldBackup });
  return { good, former, heldBackup, heldRelease, lateRelease,
    protectLate: () => historyEntry('late', { phase: 'recovery-required', previous: lateRelease, target: lateRelease }),
    clearEarly: () => historyEntry(recoveryID, { phase: 'rolled-back', backup: heldBackup }) };

}

test('native retention resumes partial deletion after a different API job was cancelled', native, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-retention-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const f = fixture(root);
  const history = addHistoryFixtures(f);
  const lease = acquireController(f.settings);
  try {
    finishNativeRetention(f.settings, f.release, f.cancelled, target => {
      if (target === f.obsolete || target === history.lateRelease) {
        if (target === f.obsolete) fs.unlinkSync(path.join(target, '.prepared'));
        throw Error('interrupted removal');
      }
      fs.rmSync(target, { recursive: true });
    });
    assert.ok(fs.existsSync(f.pending));
    assert.equal(JSON.parse(fs.readFileSync(f.success, 'utf8')).backup, f.backup);
  } finally { lease(); }
  history.protectLate();
  history.clearEarly();
  const lateLoose = path.join(f.stateDir, 'backups', '.late-loose');
  fs.writeFileSync(lateLoose, 'late');
  const restarted = acquireController(f.settings);
  try {
    finishNativeRetention(f.settings, f.release, f.cancelled);
    assert.ok(!fs.existsSync(f.obsolete) && !fs.existsSync(f.pending));
    assert.ok(fs.existsSync(f.previous) && fs.existsSync(f.backup));
    assert.ok(!fs.existsSync(history.good));
    assert.ok(!fs.existsSync(history.former));
    assert.ok(!fs.existsSync(history.heldBackup) && !fs.existsSync(history.heldRelease));
    assert.ok(!fs.existsSync(lateLoose) && fs.existsSync(history.lateRelease));
  } finally { restarted(); }
});

test('native retention preserves an older rollback record when the new snapshot changes', native, t => {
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

test('native retention defers to a newer API success and unresolved recovery', native, t => {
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

test('the supervisor leaves legacy plans and unreadable recovery state untouched', native, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-retention-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const f = fixture(root);
  const original = JSON.parse(fs.readFileSync(f.pending, 'utf8'));
  const lease = acquireController(f.settings);
  try {
    const { sweepVersion, sweep, ...legacy } = original;
    atomic(f.pending, { ...legacy, plan: sweep });
    finishNativeRetention(f.settings, f.release, f.cancelled);
    assert.ok(JSON.parse(fs.readFileSync(f.pending, 'utf8')).started);
    assert.ok(fs.existsSync(f.obsolete));
    assert.deepEqual(JSON.parse(fs.readFileSync(f.success, 'utf8')), f.baseline);
    atomic(f.pending, original);
    const history = path.join(f.stateDir, 'history');
    fs.mkdirSync(history);
    fs.writeFileSync(path.join(history, 'invalid.json'), '{');
    assert.throws(() => finishNativeRetention(f.settings, f.release, f.cancelled), SyntaxError);
    atomic(path.join(history, 'invalid.json'), { job: { id: 'invalid' }, phase: 'recovery-required',
      previous: f.previous, backup: { path: f.backup } });
    assert.throws(() => finishNativeRetention(f.settings, f.release, f.cancelled), /Invalid unresolved updater reference/);
    assert.ok(fs.existsSync(f.obsolete));
    assert.deepEqual(JSON.parse(fs.readFileSync(f.success, 'utf8')), f.baseline);
  } finally { lease(); }
});

test('pinned sweep handles links, replacement, exact survivors and bytes', native, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-retention-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const f = fixture(root);
  const external = path.join(root, 'sentinel');
  fs.writeFileSync(external, 'external');
  const sibling = path.join(f.stateDir, '.runtime-staging');
  fs.mkdirSync(sibling);
  fs.writeFileSync(path.join(sibling, 'in-flight'), 'download');
  const releases = path.join(f.stateDir, 'releases');
  const backups = path.join(f.stateDir, 'backups');
  fs.writeFileSync(path.join(backups, '.loose'), 'abc');
  fs.mkdirSync(path.join(backups, 'manual'));
  fs.writeFileSync(path.join(backups, 'manual', 'payload'), '12345');
  fs.symlinkSync(external, path.join(backups, 'manual', 'nested-link'));
  fs.symlinkSync(external, path.join(releases, 'link'));
  fs.symlinkSync('absent', path.join(releases, 'dangling'));
  fs.symlinkSync('previous', path.join(releases, 'alias'));
  atomic(path.join(f.stateDir, 'current.json'), { release: f.release, previous: path.join(releases, 'alias') });
  const removable = [path.join(backups, '.loose'), path.join(backups, 'manual', 'payload')];
  const bytes = () => removable.reduce((total, file) => total + (fs.existsSync(file) ? fs.statSync(file).size : 0), 0);
  const before = bytes();
  const lease = acquireController(f.settings);
  try {
    finishNativeRetention(f.settings, f.release, f.cancelled);
    assert.deepEqual(fs.readdirSync(backups).sort(), [path.basename(f.backup)]);
    assert.deepEqual(fs.readdirSync(releases).sort(), ['active', 'alias', 'previous']);
    assert.equal(fs.readlinkSync(path.join(releases, 'alias')), 'previous');
    assert.equal(fs.readFileSync(external, 'utf8'), 'external');
    assert.equal(fs.readFileSync(path.join(sibling, 'in-flight'), 'utf8'), 'download');
    assert.equal(before - bytes(), 8);
  } finally { lease(); }
});

test('pinned sweep skips a substituted root and a replaced child', native, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-retention-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const f = fixture(root);
  const external = path.join(root, 'external');
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, 'sentinel'), 'external');
  const child = path.join(f.stateDir, 'backups', 'child');
  fs.mkdirSync(child);
  const replace = (target: string) => {
    if (target !== child) return;
    fs.rmdirSync(child);
    fs.symlinkSync(external, child);
    throw Error('replacement before removal');
  };
  // Keep active and previous usable while replacing the obsolete entry's root.
  const releases = path.join(f.stateDir, 'releases');
  const moved = path.join(root, 'old-releases');
  fs.renameSync(releases, moved);
  fs.symlinkSync(moved, releases);
  const lease = acquireController(f.settings);
  try {
    finishNativeRetention(f.settings, f.release, f.cancelled, replace);
    assert.ok(fs.lstatSync(child).isSymbolicLink());
    assert.ok(fs.lstatSync(releases).isSymbolicLink());
    assert.ok(fs.existsSync(path.join(moved, 'obsolete')));
    assert.ok(fs.existsSync(f.pending));
    finishNativeRetention(f.settings, f.release, f.cancelled);
    assert.throws(() => fs.lstatSync(child), { code: 'ENOENT' });
    assert.ok(fs.existsSync(path.join(moved, 'obsolete')));
    assert.equal(fs.readFileSync(path.join(external, 'sentinel'), 'utf8'), 'external');
  } finally { lease(); }
});

test('case-sensitive APFS reclaims case-only siblings of protected releases', {
  skip: native.skip || !process.env.SWITCHBOARD_CASE_SENSITIVE_FIXTURE_ROOT
}, t => {
  const root = fs.mkdtempSync(path.join(process.env.SWITCHBOARD_CASE_SENSITIVE_FIXTURE_ROOT!, 'case-sweep-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const f = fixture(root);
  const sibling = path.join(f.stateDir, 'releases', 'ACTIVE');
  fs.mkdirSync(sibling);
  const lease = acquireController(f.settings);
  try {
    finishNativeRetention(f.settings, f.release, f.cancelled);
    assert.ok(fs.existsSync(f.release));
    assert.ok(!fs.existsSync(sibling));
  } finally { lease(); }
});

test('macOS supervisor retries a temporarily unreadable root after restart', { ...native, timeout: 45_000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-retention-'));
  const f = fixture(root);
  const history = addHistoryFixtures(f);
  history.protectLate();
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
  const releases = path.join(f.stateDir, 'releases');
  const rollback = JSON.parse(fs.readFileSync(f.pending, 'utf8'));
  const releaseIdentity = rollback.sweepRoots.releases;
  rollback.sweep = [{ path: 'releases/obsolete', rootIdentity: releaseIdentity, identity: sweepIdentity(f.obsolete) }];
  atomic(f.pending, rollback);
  t.after(() => {
    fs.chmodSync(releases, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  });
  function start() {
    const supervisor = spawn(process.execPath, ['updater/desktop.ts'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    supervisor.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    supervisor.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const closed = new Promise<void>(resolve => supervisor.once('close', () => resolve()));
    const stop = async () => {
      if (supervisor.exitCode === null && !supervisor.stdin.writableEnded) {
        supervisor.stdin.end(JSON.stringify({ action: 'quit' }) + '\n');
      }
      await closed;
    };
    supervisor.stdin.write(JSON.stringify({ action: 'start', settings: f.settings }) + '\n');
    return { stdout: () => stdout, stderr: () => stderr, stop };
  }
  async function waitFor(check: () => boolean) {
    for (let count = 0; count < 100 && !check(); count++) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }

  fs.chmodSync(releases, 0o100);
  assert.throws(() => fs.readdirSync(releases), { code: 'EACCES' });
  const first = start();
  try {
    await waitFor(() => first.stdout().includes('retention-warning'));
    assert.match(first.stdout(), /"event":"started"/, first.stderr());
    assert.match(first.stdout(), /"event":"retention-warning"/, first.stderr());
    assert.ok(fs.existsSync(f.obsolete) && fs.existsSync(f.pending));
    const deferred = JSON.parse(fs.readFileSync(f.pending, 'utf8'));
    assert.equal(deferred.sweepRoots.releases, releaseIdentity);
    assert.deepEqual(deferred.sweep, rollback.sweep);
    assert.equal(JSON.parse(fs.readFileSync(f.success, 'utf8')).previous, f.previous);
    assert.equal(fs.readFileSync(path.join(f.backup, 'secret.key'), 'utf8'), 'synthetic key');
    assert.equal(await (await fetch(f.settings.appUrl + '/readyz')).text(), 'ready');
  } finally { await first.stop(); }

  fs.chmodSync(releases, 0o700);
  assert.equal(sweepIdentity(releases), releaseIdentity);
  const restarted = start();
  try {
    await waitFor(() => !fs.existsSync(f.pending));
    assert.match(restarted.stdout(), /"event":"started"/, restarted.stderr());
    assert.ok(!fs.existsSync(f.obsolete) && !fs.existsSync(f.pending), restarted.stderr());
    assert.equal(await (await fetch(f.settings.appUrl + '/readyz')).text(), 'ready');
  } finally { await restarted.stop(); }
  assert.ok(!fs.existsSync(history.good));
  assert.ok(!fs.existsSync(history.former));
  assert.ok([history.heldBackup, history.heldRelease, history.lateRelease].every(target => fs.existsSync(target)));
});
