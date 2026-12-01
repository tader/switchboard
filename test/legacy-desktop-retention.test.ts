import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { Controller, acquireController, atomic, command, readJson, snapshotDigest, type Journal, type Settings } from '../updater/engine.ts';
import type { Job } from '../server/updates/control.ts';
import { sweepIdentity, type Sweep } from '../updater/retention-sweep.ts';
import type { RuntimeManifest } from '../updater/runtime.ts';

const fixtures = process.env.SWITCHBOARD_TEST_LEGACY_RUNTIME_FIXTURES;
const repo = path.resolve(import.meta.dirname, '..');

async function settings(root: string, initialRelease: string, name: string): Promise<Settings> {
  const socket = net.createServer();
  await new Promise<void>(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = (socket.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => socket.close(() => resolve()));
  const appUrl = `http://127.0.0.1:${port}`;
  return {
    instance: 'local-manager', mode: 'runtime', dataDir: path.join(root, name + '-data'),
    stateDir: path.join(root, name + '-state'), initialRelease, appUrl, token: 'swbu_synthetic-legacy-upgrade',
    env: { SWITCHBOARD_PORT: String(port), SWITCHBOARD_HOST: '127.0.0.1', SWITCHBOARD_PUBLIC_URL: appUrl,
      SWITCHBOARD_WATCH_PLUGINS: 'false', SWITCHBOARD_UPDATE_CHECKS: 'false' },
  };
}

function stageRelease(parent: string, tag: string) {
  const manifest = readJson<RuntimeManifest>(path.join(fixtures!, tag, 'runtime-darwin-x64.json'))!;
  assert.equal(manifest.revision, execFileSync('git', ['rev-parse', tag + '^{commit}'], { cwd: repo, encoding: 'utf8' }).trim());
  const release = path.join(parent, manifest.revision);
  fs.mkdirSync(release, { recursive: true });
  const archive = execFileSync('git', ['archive', tag, 'server', 'shared', 'updater', 'package.json'], { cwd: repo, maxBuffer: 64 * 1024 * 1024 });
  execFileSync('tar', ['-x', '-f', '-'], { cwd: release, input: archive });
  for (const dir of ['bin', 'plugins', 'web']) fs.mkdirSync(path.join(release, dir));
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(release, 'node_modules'), 'dir');
  // Run the tagged sources with the test runner's Linux Node executable.
  const node = process.execPath.replaceAll("'", "'\\''");
  fs.writeFileSync(path.join(release, 'bin', 'node'), `#!/bin/sh\nexec '${node}' "$@"\n`, { mode: 0o700 });
  atomic(path.join(release, 'runtime.json'), manifest);
  atomic(path.join(release, 'build-info.json'), { version: manifest.version, revision: manifest.revision });
  return { release, manifest };
}

class DesktopReplayController extends Controller {
  protected override desktopRuntime() { return true; }
  async ownedRequest(action: 'status' | 'update') {
    const child = this.child!;
    return new Promise<any>((resolve, reject) => {
      const done = (message: any) => {
        if (message?.kind !== 'local-manager' || message.id !== 1) return;
        clearTimeout(timeout);
        child.off('message', done);
        if (message.error) reject(Error(message.error)); else resolve(message.result);
      };
      const timeout = setTimeout(() => {
        child.off('message', done);
        reject(Error('Owned child did not answer the replay'));
      }, 5000);
      child.on('message', done);
      child.send({ kind: 'local-manager', id: 1, action });
    });
  }
}

const scenarios = ['isolated restore', 'successor already queued', 'successor queued after missing database'] as const;
for (const scenario of scenarios) {
  test(`v0.17.2 desktop replay: ${scenario}`, {
    skip: !fixtures || process.platform !== 'linux' || process.arch !== 'x64',
    timeout: 60_000,
  }, () => replay(scenario));
}

async function replay(scenario: typeof scenarios[number]) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'legacy-desktop-replay-'));
  try {
    const releases = path.join(root, 'live-state', 'releases');
    const previous = stageRelease(releases, 'v0.17.2');
    const candidate = stageRelease(releases, 'v0.18.0');
    const s = await settings(root, previous.release, 'live');
    fs.mkdirSync(s.dataDir);
    const tokenHash = createHash('sha256').update(s.token!).digest('hex');
    const job: Job = { id: '0123456789abcdef0123456789abcdef', state: 'queued', createdAt: Date.now(), target: {
      version: candidate.manifest.version, revision: candidate.manifest.revision, runtime: candidate.manifest,
      baseRevision: previous.manifest.revision, protocol: 1, channel: 'stable', notes: '', url: 'https://example.com',
    } };
    atomic(path.join(s.dataDir, 'update-control.json'), {
      tokenHash, paired: { instance: s.instance, mode: 'runtime', protocol: 1, seen: Date.now() }, job,
    });
    const init = `
      const [crypto, database, users, policy] = await Promise.all([
        import('./server/crypto.ts'), import('./server/db.ts'), import('./server/users.ts'), import('./server/activity-output.ts')
      ]);
      crypto.initKey();
      database.initDb();
      const user = users.createUser('restore-owner', 'admin');
      users.setPassword(user.id, 'fixture restore password');
      policy.setOutputRetention(24);
      console.log(users.createSession(user.id));
      database.db.close();
    `;
    const session = await command(process.execPath, ['--input-type=module', '-e', init], previous.release,
      { ...process.env, SWITCHBOARD_DATA_DIR: s.dataDir });
    const profile = path.join('browser-profiles', 'fixture', 'Cookies');
    const profileBytes = Buffer.from([0, 7, 42, 255]);
    fs.mkdirSync(path.dirname(path.join(s.dataDir, profile)), { recursive: true });
    fs.writeFileSync(path.join(s.dataDir, profile), profileBytes);
    atomic(path.join(s.stateDir, 'current.json'), { release: previous.release });
    const marker = path.join(s.stateDir, 'runtime-retention.json');
    atomic(marker, { release: previous.release, started: true });
    const staleBackup = path.join(s.stateDir, 'backups', 'older');
    const staleRelease = path.join(releases, 'older');
    for (const directory of [staleBackup, staleRelease]) {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'recovery'), 'keep older bytes');
    }

    const { Controller: ShippedController } = await import(pathToFileURL(path.join(previous.release, 'updater', 'engine.ts')).href);
    const legacy = new ShippedController(s);
    // The release download boundary is the only substitute in the legacy writer.
    legacy.prepare = async () => candidate.release;
    const unlockLegacy = acquireController(s);
    try {
      await legacy.start(previous.release, false);
      await legacy.ready(previous.manifest.revision);
      await legacy.execute(job);
      assert.equal(legacy.journal?.phase, 'succeeded');
      assert.equal((await legacy.api('poll', {})).job.state, 'succeeded');
    } finally { try { await legacy.stop(); } finally { unlockLegacy(); } }

    const journalFile = path.join(s.stateDir, 'journal.json');
    const historyFile = path.join(s.stateDir, 'history', job.id + '.json');
    const record = readJson<Journal>(journalFile)!;
    const backup = record.backup!;
    const originalDigest = snapshotDigest(backup);
    assert.deepEqual(record.job.target.runtime, candidate.manifest);
    assert.equal(record.backupDigest, undefined);
    assert.equal(record.successReported, undefined);
    const currentSettings = { ...s, initialRelease: candidate.release };
    const deferralFile = path.join(s.stateDir, 'api-retention-deferral.json');

    async function restart(expectedReason: RegExp, changeStatus = (status: any) => status, acknowledged = true) {
      const unlock = acquireController(currentSettings);
      const current = new DesktopReplayController(currentSettings);
      try {
        await current.recover();
        assert.equal(current.current(), candidate.release);
        await current.start(current.current(), false);
        await current.ready(candidate.manifest.revision);
        await current.reconcileRuntimeStartup(current.current(), async () => changeStatus(await current.ownedRequest('status')));
        assert.equal(current.journal!.successReported, acknowledged ? true : undefined);
        assert.equal(current.journal!.backupDigest, undefined);
        assert.match(readJson<{ reason: string }>(deferralFile)!.reason, expectedReason);
        assert.equal(readJson<{ jobId: string }>(deferralFile)!.jobId, job.id);
        assert.equal(fs.statSync(deferralFile).mode & 0o777, 0o600);
        assert.deepEqual(readJson(marker), { release: previous.release, started: true });
        assert.ok(!fs.existsSync(path.join(s.stateDir, 'api-retention.json')));
        for (const directory of [staleBackup, staleRelease]) {
          assert.equal(fs.readFileSync(path.join(directory, 'recovery'), 'utf8'), 'keep older bytes');
        }
      } finally { try { await current.stop(); } finally { unlock(); } }
    }

    if (scenario !== 'isolated restore') {
      const successorRevision = 'e'.repeat(40);
      const successor = path.join(releases, successorRevision);
      fs.cpSync(candidate.release, successor, { recursive: true, verbatimSymlinks: true });
      const successorManifest = { ...candidate.manifest, revision: successorRevision, version: '0.18.1' };
      atomic(path.join(successor, 'runtime.json'), successorManifest);
      atomic(path.join(successor, 'build-info.json'), { revision: successorRevision, version: successorManifest.version });
      const pkgPath = path.join(successor, 'package.json');
      atomic(pkgPath, { ...readJson<object>(pkgPath), version: successorManifest.version });
      const target = { ...job.target, version: successorManifest.version, revision: successorRevision,
        baseRevision: candidate.manifest.revision, runtime: successorManifest };
      const control = path.join(s.dataDir, 'update-control.json');
      atomic(control, { ...readJson<object>(control), target, checkedAt: Date.now() });
      const unresolved = path.join(s.stateDir, 'backups', 'unresolved');
      fs.mkdirSync(unresolved);
      fs.writeFileSync(path.join(unresolved, 'recovery'), 'unresolved recovery');
      atomic(path.join(s.stateDir, 'history', 'unresolved.json'), {
        job: { id: 'unresolved' }, phase: 'recovery-required', previous: previous.release, backup: unresolved,
      });
      if (scenario === 'successor queued after missing database') fs.unlinkSync(path.join(backup, 'switchboard.db'));
      const priorDigest = snapshotDigest(backup);
      const assertPreserved = () => {
        assert.deepEqual(readJson(marker), { release: previous.release, started: true });
        assert.equal(snapshotDigest(backup), priorDigest);
        assert.equal(fs.readFileSync(path.join(staleBackup, 'recovery'), 'utf8'), 'keep older bytes');
        assert.equal(fs.readFileSync(path.join(staleRelease, 'recovery'), 'utf8'), 'keep older bytes');
        assert.equal(fs.readFileSync(path.join(unresolved, 'recovery'), 'utf8'), 'unresolved recovery');
        assert.equal(readJson<Journal>(historyFile)!.successReported, undefined);
      };
      let captured = false;
      class SuccessorController extends DesktopReplayController {
        override async prepare() { assertPreserved(); return successor; }
        override async snapshot() {
          await super.snapshot();
          assertPreserved();
          assert.equal(this.journal!.backupDigest, snapshotDigest(this.journal!.backup!));
          captured = true;
        }
        override async api(endpoint: string, body?: unknown) {
          if (endpoint === 'open') assertPreserved();
          return super.api(endpoint, body);
        }
        protected override runtimeSweep(): Sweep {
          return {
            listChildren(state, folder, identity) {
              const dir = path.join(state, folder);
              if (sweepIdentity(dir) !== identity) return null;
              return { caseSensitive: true, entries: fs.readdirSync(dir).map(name => ({
                name, identity: sweepIdentity(path.join(dir, name))!,
              })) };
            },
            removeChild(state, folder, name, rootIdentity, identity) {
              const dir = path.join(state, folder);
              const file = path.join(dir, name);
              if (sweepIdentity(dir) !== rootIdentity || sweepIdentity(file) !== identity) return 1;
              fs.rmSync(file, { recursive: true });
              return 0;
            },
          };
        }
      }

      const unlock = acquireController(currentSettings);
      const current = new SuccessorController(currentSettings);
      try {
        await current.recover();
        await current.start(candidate.release, false);
        await current.ready(candidate.manifest.revision);
        if (scenario === 'successor already queued') {
          await current.ownedRequest('update');
          assert.equal((await current.ownedRequest('status')).job.state, 'queued');
        }
        await current.reconcileRuntimeStartup(candidate.release, () => current.ownedRequest('status'));
        assert.match(readJson<{ reason: string }>(deferralFile)!.reason, scenario === 'successor already queued'
          ? /has not confirmed/ : /could not be verified/);
        assertPreserved();
        if (scenario === 'successor queued after missing database') await current.ownedRequest('update');
        const queued = (await current.ownedRequest('status')).job as Job;
        assert.equal(queued.state, 'queued');

        const pending = path.join(s.stateDir, 'runtime-install.json');
        atomic(pending, { release: successor, started: false });
        await current.tick();
        fs.unlinkSync(pending);
        atomic(marker, { release: previous.release, started: true, conflicts: ['fixture'] });
        await current.tick();
        assert.equal((await current.ownedRequest('status')).job.state, 'queued');
        assert.equal(captured, false);
        atomic(marker, { release: previous.release, started: true });
        assertPreserved();

        await current.tick();
        assert.ok(captured);
        assert.equal(current.journal?.phase, 'succeeded');
        assert.equal(current.journal?.successReported, true);
        assert.equal(current.current(), successor);
        const replacement = current.journal!.backup!;
        assert.equal(current.journal!.previous, candidate.release);
        assert.equal(current.journal!.backupDigest, snapshotDigest(replacement));
        const identity = fs.lstatSync(replacement, { bigint: true });
        assert.equal(current.journal!.backupIdentity, `${identity.dev}:${identity.ino}:${identity.birthtimeNs}`);
        const success = readJson<{ release: string; previous: string; backup: string }>(path.join(s.stateDir, 'last-success.json'));
        assert.equal(success?.release, successor);
        assert.equal(success.previous, candidate.release);
        assert.equal(success.backup, replacement);
        assert.deepEqual(fs.readFileSync(path.join(replacement, profile)), profileBytes);
        assert.equal((await current.ownedRequest('status')).build.revision, successorRevision);
        assert.ok(!fs.existsSync(marker) && !fs.existsSync(deferralFile));
        assert.ok(!fs.existsSync(backup) && !fs.existsSync(staleBackup) && !fs.existsSync(staleRelease));
        assert.equal(fs.readFileSync(path.join(unresolved, 'recovery'), 'utf8'), 'unresolved recovery');
        assert.equal(readJson<Journal>(historyFile)!.successReported, undefined);

        const restore = await settings(root, candidate.release, 'replacement-restore');
        fs.cpSync(replacement, restore.dataDir, { recursive: true, verbatimSymlinks: true });
        const restored = new DesktopReplayController(restore);
        const unlockRestore = acquireController(restore);
        try {
          await restored.start(candidate.release, false);
          await restored.ready(candidate.manifest.revision);
          const headers = { cookie: `switchboard_session=${session}` };
          const me = await fetch(restore.appUrl + '/api/me', { headers });
          assert.equal(me.status, 200);
          const policy = await fetch(restore.appUrl + '/api/admin/activity-retention', { headers });
          assert.equal(policy.status, 200);
          assert.equal((await policy.json() as any).hours, 24);
          assert.deepEqual(fs.readFileSync(path.join(restore.dataDir, profile)), profileBytes);
        } finally { try { await restored.stop(); } finally { unlockRestore(); } }
      } finally { try { await current.stop(); } finally { unlock(); } }
      return;
    }

    await restart(/no complete capture-time receipt/);
    const firstDeferral = fs.readFileSync(deferralFile, 'utf8');
    await restart(/no complete capture-time receipt/);
    assert.equal(fs.readFileSync(deferralFile, 'utf8'), firstDeferral);
    assert.equal(snapshotDigest(backup), originalDigest);

    const restore = await settings(root, previous.release, 'isolated');
    fs.cpSync(backup, restore.dataDir, { recursive: true, verbatimSymlinks: true });
    const unlockRestore = acquireController(restore);
    const restored = new ShippedController(restore);
    try {
      await restored.start(previous.release, false);
      await restored.ready(previous.manifest.revision);
      const headers = { cookie: `switchboard_session=${session}` };
      const me = await fetch(restore.appUrl + '/api/me', { headers });
      assert.equal(me.status, 200);
      assert.equal((await me.json() as any).username, 'restore-owner');
      const policy = await fetch(restore.appUrl + '/api/admin/activity-retention', { headers });
      assert.equal(policy.status, 200);
      assert.equal((await policy.json() as any).hours, 24);
      assert.deepEqual(fs.readFileSync(path.join(restore.dataDir, profile)), profileBytes);
    } finally { try { await restored.stop(); } finally { unlockRestore(); } }
    assert.equal(snapshotDigest(backup), originalDigest);

    // Reuse the exact emitted records to exercise rejected evidence under the lease.
    atomic(journalFile, record);
    atomic(historyFile, record);
    await restart(/has not confirmed/, status => ({ ...status, build: { ...status.build, custom: true } }), false);
    await restart(/has not confirmed/, status => ({ ...status, build: { ...status.build, version: '0.17.2' } }), false);
    const pending = path.join(s.stateDir, 'runtime-install.json');
    atomic(pending, { release: candidate.release, started: false });
    await restart(/pending or conflicting/, () => assert.fail('Pending native transaction reached child confirmation'), false);
    assert.deepEqual(readJson(pending), { release: candidate.release, started: false });
    fs.unlinkSync(pending);

    const database = path.join(backup, 'switchboard.db');
    fs.renameSync(database, database + '.saved');
    const invalid = new DatabaseSync(database);
    invalid.exec('CREATE TABLE users (name TEXT); CREATE TABLE sessions (id TEXT)');
    assert.equal(invalid.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    invalid.close();
    await restart(/read by the predecessor/, undefined, false);
    fs.renameSync(database + '.saved', database);
    fs.unlinkSync(path.join(backup, profile));
    await restart(/no complete capture-time receipt/);
    assert.ok(!fs.existsSync(path.join(backup, profile)));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
