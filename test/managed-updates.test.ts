import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { desktopSweep, sweepIdentity, type Sweep } from '../updater/retention-sweep.ts';
import { Hono } from 'hono';
import { runningBuild, eligible, selectTarget, bindTarget, type Target } from '../server/updates/releases.ts';
import { Controller, acquireController, assertTarget, atomic, snapshotDigest, validateSettings, type Settings, type Journal } from '../updater/engine.ts';
import { lockInstance } from '../server/updates/instance-lock.ts';

// Load the packaged adapter before registering any fixtures. Otherwise a
// top-level await can let the harness run teardown while more tests are loading.
const packagedSweep: Sweep | undefined = process.env.SWITCHBOARD_TEST_RUNTIME
  ? (await import(pathToFileURL(path.join(process.env.SWITCHBOARD_TEST_RUNTIME, 'updater/retention-sweep.ts')).href)).desktopSweep
  : desktopSweep;
if (process.env.SWITCHBOARD_TEST_RUNTIME) assert.ok(packagedSweep, 'Packaged desktop retention adapter is required');
const installedSweep = packagedSweep && {
  rootIdentity: packagedSweep.rootIdentity,
  childIdentity: packagedSweep.childIdentity,
  listChildren: packagedSweep.listChildren,
  removeChild: packagedSweep.removeChild,
};

const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'managed-updates-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const baseRevision = 'a'.repeat(40), revision = 'b'.repeat(40);
const target: Target = { version: '1.1.0', baseRevision, revision, protocol: 1, channel: 'stable', notes: 'Synthetic release', url: 'https://example.com/release' };
const build = { version: '1.0.0', revision: baseRevision, mode: 'checkout' as const, custom: false };
function fetcher(pkg: Record<string, unknown> = { version: target.version, managedUpgradeProtocol: 1 }, overrides: Record<string, unknown> = {}): typeof fetch {
  return (async (input: any) => {
    const url = String(input);
    const routes: Record<string, unknown> = {
      'releases/latest': { tag_name: `v${target.version}`, body: 'Synthetic release' },
      [`commits/v${target.version}`]: { sha: revision },
      [`contents/package.json?ref=${revision}`]: { content: Buffer.from(JSON.stringify(pkg)).toString('base64') },
      [`compare/${baseRevision}...${revision}`]: { status: 'ahead', base_commit: { sha: baseRevision }, merge_base_commit: { sha: baseRevision } }, ...overrides,
    };
    const key = url.split('/repos/tader/switchboard/')[1];
    if (!(key in routes)) throw Error('Unexpected external request');
    return new Response(JSON.stringify(routes[key]), { status: 200 });
  }) as typeof fetch;
}
test('release selection pins source, requires protocol and validates exact running ancestry', async () => {
  const found = await bindTarget(build, await selectTarget('stable', 'checkout', fetcher()), fetcher());
  assert.equal(eligible(build, found), true);
  assert.equal(eligible({ ...build, custom: true }, found), false);
  assert.equal(eligible({ ...build, version: '2.0.0' }, found), false);
  assert.equal(eligible({ ...build, revision: 'c'.repeat(40) }, found), false);
  assert.equal(eligible(build, { ...found, protocol: 0 as any }), false);
  await assert.rejects(selectTarget('stable', 'checkout', fetcher({ version: target.version })), /gated managed startup/);
  await assert.rejects(selectTarget('stable', 'checkout', fetcher({ version: '1.2.0', managedUpgradeProtocol: 1 })), /version/);
  await assert.rejects(bindTarget(build, target, fetcher(undefined, { [`compare/${baseRevision}...${revision}`]: { status: 'behind' } })), /descendant/);
  await assert.rejects(selectTarget('stable', 'checkout', (async () => { throw Error('network'); }) as typeof fetch));
});
const alpha = { tag_name: 'v1.1.0-alpha.10', draft: false, prerelease: true, body: 'Synthetic alpha' };
const alphaPackage = { version: alpha.tag_name.slice(1), managedUpgradeProtocol: 1 };
const releasePage = 'releases?per_page=100&page=1';
const alphaRoutes = {
  [releasePage]: [
    { ...alpha, tag_name: 'v1.1.0-alpha.9' }, alpha,
    { ...alpha, tag_name: 'v1.1.0-alpha.11', draft: true },
    { ...alpha, tag_name: 'v1.1.0-alpha.12', prerelease: false },
    { ...alpha, tag_name: 'v1.1.0' }, { ...alpha, tag_name: 'v1.1.0-beta.1' },
    { ...alpha, tag_name: 'v1.1.0-alpha.13/other' },
  ],
  [`commits/${alpha.tag_name}`]: { sha: revision },
};

test('development selects the highest published alpha and preserves release metadata', async () => {
  const github = fetcher(alphaPackage, alphaRoutes);
  const found = await selectTarget('development', 'checkout', github);
  assert.equal(found.version, alphaPackage.version);
  assert.equal(found.channel, 'development');
  assert.equal(found.notes, alpha.body);
  assert.equal(found.url, 'https://github.com/tader/switchboard/releases/tag/' + alpha.tag_name);
  assert.equal(eligible(build, await bindTarget(build, found, github)), true);
  assert.equal(eligible({ ...build, version: found.version }, { ...found, baseRevision }), false);
  assert.equal(eligible(build, { ...found, baseRevision, channel: 'stable' }), false);
  const paged = await selectTarget('development', 'checkout', fetcher(alphaPackage, {
    ...alphaRoutes, [releasePage]: Array(100).fill({ ...alpha, draft: true }), 'releases?per_page=100&page=2': [alpha],
  }));
  assert.equal(paged.version, alphaPackage.version);
  await assert.rejects(selectTarget('development', 'runtime', github), /stable/);
  await assert.rejects(selectTarget('development', 'checkout', fetcher(alphaPackage, { [releasePage]: [] })), /No development/);
  await assert.rejects(selectTarget('development', 'checkout', fetcher(undefined, alphaRoutes)), /version/);
});

test('alpha updates verify the installed tag and its source history while retaining the real base revision', async () => {
  const installed = { ...build, version: '1.1.0-alpha.9' };
  const parent = 'c'.repeat(40);
  const tag = `commits/v${installed.version}`;
  const compare = `compare/${parent}...${revision}`;
  const patch = `-  "version": "1.0.0",\n+  "version": "${installed.version}",\n`;
  const commit = { sha: baseRevision, parents: [{ sha: parent }], files: [
    { filename: 'package.json', status: 'modified', changes: 2, patch },
    { filename: 'package-lock.json', status: 'modified', changes: 4, patch: patch.repeat(2) },
  ] };
  const routes = { [tag]: commit, [compare]: { status: 'ahead', base_commit: { sha: parent }, merge_base_commit: { sha: parent } } };
  const next = await selectTarget('development', 'checkout', fetcher(alphaPackage, alphaRoutes));
  for (const candidate of [next, target]) {
    const bound = await bindTarget(installed, candidate, fetcher(undefined, routes));
    assert.equal(bound.baseRevision, baseRevision);
    assert.equal(eligible(installed, bound), true);
    assert.equal(eligible({ ...installed, revision: parent }, bound), false);
  }
  for (const change of [
    { sha: parent }, { parents: [] }, { files: [...commit.files, { filename: 'server/main.ts' }] },
    { files: [{ ...commit.files[0], patch: patch.replace('version', 'description') }, commit.files[1]] },
  ]) {
    await assert.rejects(bindTarget(installed, next, fetcher(undefined, { ...routes, [tag]: { ...commit, ...change } })), /installed/);
  }
  await assert.rejects(bindTarget(installed, next, fetcher(undefined, { ...routes, [compare]: { status: 'diverged' } })), /descendant/);
  const older = await bindTarget(installed, { ...target, version: '1.0.0' }, fetcher());
  assert.equal(eligible(installed, older), false);
});
function settings(name: string): Settings {
  const stateDir = path.join(tmp, name), dataDir = `${stateDir}-data`; fs.mkdirSync(stateDir); fs.mkdirSync(dataDir);
  return { instance: name, stateDir, dataDir, initialRelease: '/synthetic/previous', mode: 'checkout', appUrl: 'http://127.0.0.1:8770', env: {} };
}
test('settings and target reject browser-controlled commands and overlapping state', () => {
  const s = settings('settings');
  assert.throws(() => validateSettings({ ...s, stateDir: path.join(s.dataDir, 'journal') }), /outside/);
  assert.throws(() => validateSettings({ ...s, appUrl: 'http://example.com' }), /HTTPS/);
  assert.throws(() => assertTarget({ ...target, revision: '--upload-pack=evil' }), /Invalid/);
  assert.throws(() => assertTarget({ ...target, channel: 'development' }), /Invalid/);
});
test('one controller and one server hold independently released process locks', () => {
  const s = settings('locking'); const unlock = acquireController(s);
  assert.throws(() => acquireController(s), /running/); unlock(); acquireController(s)();
  const unlockServer = lockInstance(s.dataDir);
  assert.throws(() => lockInstance(s.dataDir), /Another server/); unlockServer(); lockInstance(s.dataDir)();
  const code = `import {lockInstance} from ${JSON.stringify(path.resolve('server/updates/instance-lock.ts'))};lockInstance(process.argv[1]);process.kill(process.pid,'SIGKILL');`;
  spawnSync(process.execPath, ['--input-type=module', '-e', code, s.dataDir], { stdio: 'ignore' });
  lockInstance(s.dataDir)();
});
class FakeController extends Controller {
  events: string[] = []; cancel = false; failReady = false; failOpen = false; failedRestore = false;
  override async verifyInstance() { return {}; }
  override async identifyCurrent() { return '/synthetic/previous'; }
  override async prepare() { this.events.push('prepare'); return '/synthetic/target'; }
  override async rehearse() { this.events.push('rehearse'); }
  override async api(endpoint: string, body?: any): Promise<any> {
    this.events.push(endpoint === 'report' ? `report:${body.state}` : endpoint);
    if (endpoint === 'poll') return { build, job: { ...this.journal!.job, cancel: this.cancel } };
    if (endpoint === 'open' && this.failOpen) throw Error('open failed');
    return {};
  }
  override async stop() { this.events.push('stop'); if (this.failedRestore) throw Error('stop failed'); }
  override async start(release: string) { this.events.push(`start:${release}`); }
  override async ready(expected?: string) { this.events.push('ready'); if (expected && this.failReady) throw Error('startup failed'); return {}; }
}
const job = () => ({ id: 'synthetic-job', target, state: 'queued', createdAt: Date.now() });
test('prepare and rehearse precede outage; cancellation never stops or deploys', async () => {
  const c = new FakeController(settings('cancel')); c.cancel = true; await c.execute(job());
  assert.deepEqual(c.events, ['report:preparing', 'prepare', 'rehearse', 'poll', 'report:cancelled']);
  assert.equal(c.journal!.phase, 'cancelled');
});
test('cancellation accepted while claiming preparation skips all preparation work', async () => {
  const c = new FakeController(settings('preparation-claim-cancel'));
  const api = c.api.bind(c);
  c.api = async (endpoint, body) => { const result = await api(endpoint, body); return endpoint === 'report' && body.state === 'preparing' ? { cancel: true } : result; };
  await c.execute(job());
  assert.deepEqual(c.events, ['report:preparing', 'report:cancelled']);
  assert.equal(c.journal!.phase, 'cancelled');
});
test('startup failure restores full owner-only snapshot before rollback opening', async () => {
  const c = new FakeController(settings('rollback')); c.failReady = true;
  fs.mkdirSync(path.join(c.s.dataDir, 'browser-profiles')); fs.writeFileSync(path.join(c.s.dataDir, 'browser-profiles', 'synthetic'), 'profile bytes');
  fs.writeFileSync(path.join(c.s.dataDir, 'secret.key'), 'synthetic-key');
  await c.execute(job());
  assert.equal(c.journal!.phase, 'rolled-back');
  assert.equal(fs.readFileSync(path.join(c.journal!.backup!, 'secret.key'), 'utf8'), 'synthetic-key');
  assert.equal(fs.statSync(c.journal!.backup!).mode & 0o777, 0o700);
  assert.ok(c.events.indexOf('prepare') < c.events.indexOf('drain'));
  assert.ok(c.events.includes('start:/synthetic/previous'));
  assert.ok(fs.existsSync(path.join(c.s.stateDir, 'failed-data-synthetic-job', 'browser-profiles', 'synthetic')));
});
test('an uncertain old-process stop requires recovery without snapshot or candidate start', async () => {
  const c = new FakeController(settings('stop-failure')); c.failedRestore = true;
  fs.writeFileSync(path.join(c.s.dataDir, 'synthetic-state'), 'unchanged');
  await c.execute(job());
  assert.equal(c.journal!.phase, 'recovery-required');
  assert.equal(c.journal!.backup, undefined);
  assert.ok(!c.events.some(e => e.startsWith('start:')));
  assert.equal(fs.readFileSync(path.join(c.s.dataDir, 'synthetic-state'), 'utf8'), 'unchanged');
});
test('after opening intent is durable, failure never restores data', async () => {
  const c = new FakeController(settings('post-open')); c.failOpen = true; await c.execute(job());
  assert.equal(c.journal!.phase, 'recovery-required'); assert.equal(c.journal!.opened, true);
  assert.equal(c.events.filter(e => e === 'stop').length, 1);
  assert.ok(!c.events.includes('start:/synthetic/previous'));
});
test('updater death recovers pre-open only, with no deployment replay', async () => {
  const s = settings('death'); const c = new FakeController(s);
  const journal: Journal = { job: job(), phase: 'starting', previous: '/synthetic/previous', target: '/synthetic/target', durations: {}, startedAt: Date.now() };
  atomic(path.join(s.stateDir, 'journal.json'), journal);
  const recovered = new FakeController(s); await recovered.recover();
  assert.equal(recovered.journal!.phase, 'rolled-back'); assert.ok(!recovered.events.includes('prepare')); assert.ok(!recovered.events.includes('start:/synthetic/target'));
  journal.opened = true; atomic(path.join(s.stateDir, 'journal.json'), journal);
  const opened = new FakeController(s); await opened.recover(); assert.equal(opened.journal!.phase, 'recovery-required'); assert.ok(!opened.events.includes('stop'));
});

// Filesystem-backed test double for controller tests on hosts without the
// native adapter. Packaged-runtime jobs run the same cases through native code.
const fixtureSweep: Sweep = {
  listChildren(state, folder, expected) {
    const root = path.join(state, folder);
    if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory() || sweepIdentity(root) !== expected) return null;
    return { caseSensitive: true, entries: fs.readdirSync(root).map(name => ({
      name, identity: sweepIdentity(path.join(root, name))!,
    })) };
  },
  removeChild(state, folder, name, rootIdentity, identity) {
    if (sweepIdentity(path.join(state, folder)) !== rootIdentity) return 1;
    const file = path.join(state, folder, name);
    if (sweepIdentity(file) !== identity) return 1;
    fs.rmSync(file, { recursive: true });
    return 0;
  },
};

class DesktopRetentionController extends FakeController {
  sweep = installedSweep ?? fixtureSweep;
  protected override runtimeSweep() { return this.sweep; }
  failSuccessReport = false;
  queuedJob?: ReturnType<typeof desktopJob>;
  override async identifyCurrent() { return this.current(); }
  protected override desktopRuntime() { return this.s.mode === 'runtime'; }
  override async prepare(t = this.journal!.job.target) { return fixtureRuntime(this.s, t.revision); }
  override async api(endpoint: string, body?: any) {
    if (endpoint === 'poll') {
      const polled = this.queuedJob ?? this.journal!.job;
      return { protocol: 1, build: { revision: polled.target.baseRevision }, job: polled };
    }
    if (endpoint === 'report' && body.state === 'succeeded' && this.failSuccessReport) throw Error('report failed');
    return super.api(endpoint, body);
  }
}

function fixtureRuntime(s: Settings, revision: string) {
  const dir = path.join(s.stateDir, 'releases', revision);
  const platform = process.platform === 'win32' ? 'win32' : 'darwin';
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.prepared'), '');
  atomic(path.join(dir, 'build-info.json'), { revision });
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'server'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bin', process.platform === 'win32' ? 'node.exe' : 'node'), '', { mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'server', 'main.ts'), '');
  fs.mkdirSync(path.join(dir, 'updater'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'updater', 'desktop.ts'), '');
  atomic(path.join(dir, 'runtime.json'), {
    origin: 'tader/switchboard', version: target.version, protocol: 1, revision, platform,
    arch: process.arch, archive: `switchboard-runtime-${platform}-${process.arch}.tar.gz`, sha256: '0'.repeat(64),
  });
  return dir;
}

function desktopFixture(name: string) {
  const s = settings(name);
  s.mode = 'runtime';
  s.initialRelease = fixtureRuntime(s, baseRevision);
  return s;
}

function desktopJob(step: number, base = baseRevision) {
  return { ...job(), id: String(step).padStart(32, '0'), target: { ...target, baseRevision: base, revision: String(step).repeat(40) } };
}

function assertUpdateSucceeded(controller: DesktopRetentionController) {
  const journal = controller.journal;
  assert.equal(journal?.phase, 'succeeded', JSON.stringify({
    phase: journal?.phase, failure: journal?.failure, backupRecorded: !!journal?.backup, events: controller.events,
  }));
  assert.ok(journal?.successReported && journal.backup, 'Expected acknowledged success and a recorded snapshot');
}

test('desktop retention keeps the initial supervisor runtime until restart, and retains a restorable pair', async t => {
  const s = desktopFixture('desktop-retention');
  let unlock = acquireController(s);
  t.after(() => unlock());
  // Swift's first install has no predecessor or snapshot. The supervisor
  // persists started=true after bootstrap and leaves this two-field record.
  atomic(path.join(s.stateDir, 'current.json'), { release: s.initialRelease });
  const native = path.join(s.stateDir, 'runtime-retention.json');
  atomic(native, { release: s.initialRelease, started: true });
  const c = new DesktopRetentionController(s);
  const first = desktopJob(1), second = desktopJob(2, first.target.revision), third = desktopJob(3, second.target.revision);
  const data = path.join(s.dataDir, 'secret.key');
  fs.writeFileSync(data, 'before first');
  await c.execute(first);
  assertUpdateSucceeded(c);
  assert.ok(!fs.existsSync(native));
  const firstBackup = c.journal!.backup!;
  const firstRelease = c.current();
  const manualBackup = path.join(s.stateDir, 'backups', 'a'.repeat(32));
  fs.mkdirSync(manualBackup);
  fs.writeFileSync(path.join(manualBackup, 'switchboard.db'), 'manual export');
  const unrelatedRelease = path.join(s.stateDir, 'releases', 'f'.repeat(40));
  fs.mkdirSync(unrelatedRelease);
  fs.writeFileSync(path.join(unrelatedRelease, '.prepared'), '');
  const releases = path.join(s.stateDir, 'releases');
  const backups = path.join(s.stateDir, 'backups');
  const external = path.join(s.dataDir, '..', 'outside-sweep');
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, 'sentinel'), 'untouched');
  const sibling = path.join(s.stateDir, 'staging-sibling');
  fs.writeFileSync(sibling, 'staged');
  const link = (targetDir: string, linkPath: string) =>
    fs.symlinkSync(targetDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  link(external, path.join(releases, 'external-link'));
  link(external, path.join(manualBackup, 'nested-link'));
  link(path.join(external, 'missing'), path.join(releases, 'dangling-link'));
  fs.writeFileSync(path.join(backups, '.loose'), 'abandoned');
  const unresolvedRelease = fixtureRuntime(s, 'e'.repeat(40));
  const alias = path.join(releases, 'recovery-alias');
  link(unresolvedRelease, alias);
  const unresolved = desktopJob(9);
  const unresolvedBackup = path.join(s.stateDir, 'backups', unresolved.id);
  fs.mkdirSync(unresolvedBackup);
  atomic(path.join(s.stateDir, 'history', unresolved.id + '.json'), {
    phase: 'recovery-required', job: unresolved, previous: path.join(alias, 'pending-subpath'), backup: unresolvedBackup,
  });

  fs.writeFileSync(data, 'before second');
  await c.execute(second);
  assertUpdateSucceeded(c);
  const secondBackup = c.journal!.backup!;
  const secondRelease = c.current();
  assert.ok(!fs.existsSync(firstBackup));
  fs.mkdirSync(firstBackup);
  fs.writeFileSync(path.join(firstBackup, 'switchboard.db'), 'replacement export');
  assert.ok(fs.existsSync(firstRelease));

  fs.writeFileSync(data, 'before third');
  const pinnedLater = path.join(releases, 'partially-retired');
  fs.mkdirSync(pinnedLater);
  fs.writeFileSync(path.join(pinnedLater, 'payload'), 'recovery data');
  const sweep = c.sweep;
  const interrupted: string[] = [];
  c.sweep = { ...sweep, removeChild(state, folder, name, rootIdentity, identity) {
    assert.ok(c.journal!.successReported);
    if (folder === 'releases' && [firstRelease, pinnedLater].includes(path.join(releases, name))) {
      interrupted.push(name);
      return 1;
    }
    return sweep.removeChild(state, folder, name, rootIdentity, identity);
  } };
  await c.execute(third);
  assertUpdateSucceeded(c);
  assert.equal(interrupted.length, 2);
  assert.equal(c.journal!.phase, 'succeeded');
  assert.ok(c.journal!.successReported);
  assert.ok(fs.existsSync(firstRelease));
  assert.ok(!fs.existsSync(secondBackup));
  const active = c.current();
  const rollback = JSON.parse(fs.readFileSync(path.join(s.stateDir, 'last-success.json'), 'utf8'));
  assert.equal(rollback.previous, secondRelease);
  assert.equal(rollback.release, active);
  assert.ok(fs.existsSync(s.initialRelease!));
  const intent = path.join(s.stateDir, 'api-retention.json');
  assert.equal(JSON.parse(fs.readFileSync(intent, 'utf8')).pending.length, 2);
  const newlyUnresolved = desktopJob(8);
  atomic(path.join(s.stateDir, 'history', newlyUnresolved.id + '.json'), {
    phase: 'recovery-required', job: newlyUnresolved, previous: pinnedLater,
  });

  unlock();
  const restarted = new DesktopRetentionController({ ...s, initialRelease: active });
  unlock = acquireController(s);
  await restarted.recover();
  assert.equal(restarted.current(), active);
  await restarted.start(restarted.current());
  restarted.pruneRuntimeArtifacts();
  restarted.pruneRuntimeArtifacts();
  assert.deepEqual(fs.readdirSync(backups).sort(), [path.basename(rollback.backup), path.basename(unresolvedBackup)].sort());
  assert.deepEqual(fs.readdirSync(releases).sort(),
    [active, secondRelease, unresolvedRelease, alias, pinnedLater].map(file => path.basename(file)).sort());
  assert.equal(JSON.parse(fs.readFileSync(intent, 'utf8')).pending.length, 0);
  assert.equal(fs.readFileSync(path.join(external, 'sentinel'), 'utf8'), 'untouched');
  assert.equal(fs.readFileSync(sibling, 'utf8'), 'staged');

  // Exercise the controller's actual snapshot restore and previous-runtime selection.
  fs.writeFileSync(data, 'after third');
  restarted.journal = { ...restarted.journal!, opened: false };
  await restarted.rollback();
  assert.equal(restarted.journal.phase, 'rolled-back');
  assert.equal(restarted.current(), secondRelease);
  assert.equal(fs.readFileSync(data, 'utf8'), 'before third');
  assert.equal(JSON.parse(fs.readFileSync(path.join(restarted.current(), 'runtime.json'), 'utf8')).revision, second.target.revision);
});

test('desktop startup preserves recovery after a current writer omitted the capture receipt', async () => {
  const s = desktopFixture('missing-capture-receipt');
  const c = new DesktopRetentionController(s);
  c.pruneRuntimeArtifacts = () => {};
  const oldSnapshot = c.snapshot.bind(c);
  c.snapshot = async () => {
    await oldSnapshot();
    // The released writer can omit both fields if its capture sync fails.
    delete c.journal!.backupIdentity;
    delete c.journal!.backupDigest;
    c.save();
  };
  const existing = fixtureRuntime(s, 'e'.repeat(40));
  const unlock = acquireController(s);
  try { await c.execute(desktopJob(3)); } finally { unlock(); }
  assertUpdateSucceeded(c);
  const marker = path.join(s.stateDir, 'runtime-retention.json');
  atomic(marker, { release: s.initialRelease, started: true });
  const retained = c.journal!.backup!;
  const digest = snapshotDigest(retained);
  const deferral = path.join(s.stateDir, 'api-retention-deferral.json');
  let prior: string | undefined;
  for (let restart = 0; restart < 2; restart++) {
    const unlock = acquireController(s);
    try {
      const current = new DesktopRetentionController({ ...s, initialRelease: c.current() });
      await current.reconcileRuntimeStartup(current.current(), async () => {
        assert.fail('A current capture failure cannot be promoted using startup observations');
      });
      const recorded = fs.readFileSync(deferral, 'utf8');
      if (prior) assert.equal(recorded, prior);
      prior = recorded;
      assert.match(JSON.parse(recorded).reason, /no complete capture-time receipt/);
      if (process.platform !== 'win32') assert.equal(fs.statSync(deferral).mode & 0o777, 0o600);
      assert.equal(current.journal!.backupDigest, undefined);
      assert.equal(snapshotDigest(retained), digest);
      assert.ok(fs.existsSync(existing) && fs.existsSync(marker));
      assert.ok(!fs.existsSync(path.join(s.stateDir, 'api-retention.json')));
    } finally { unlock(); }
  }

  const next = new DesktopRetentionController({ ...s, initialRelease: c.current() });
  next.queuedJob = desktopJob(4, c.journal!.job.target.revision);
  const unlockNext = acquireController(s);
  try {
    await next.tick();
    assertUpdateSucceeded(next);
    assert.ok(next.journal!.backupDigest);
    assert.ok(!fs.existsSync(marker) && !fs.existsSync(deferral));
  } finally { unlockNext(); }
});

test('desktop retention reconciles confirmed macOS first installs across API successors', async t => {
  for (const adopted of [false, true]) {
    await t.test(adopted ? 'existing data with snapshot receipt' : 'older supervisor left a two-field record', async () => {
      const s = desktopFixture(adopted ? 'adopted-first-install' : 'legacy-first-install');
      let unlock = acquireController(s);
      try {
        const a = s.initialRelease!;
        const stateFile = path.join(s.stateDir, 'runtime-retention.json');
        atomic(path.join(s.stateDir, 'current.json'), { release: a });
        const backup = path.join(s.stateDir, 'backups', 'native-0184c505-51b8-48d8-99ca-9e6ab53b01fc');
        const recovery = desktopJob(8);
        const history = path.join(s.stateDir, 'history');
        let marker: object = { release: a, started: true };
        if (adopted) {
          fs.mkdirSync(backup, { recursive: true });
          fs.writeFileSync(path.join(backup, 'secret.key'), 'adopted data');
          const snapshot = { inode: String(fs.statSync(backup, { bigint: true }).ino), digest: snapshotDigest(backup) };
          const ownership = path.join(s.stateDir, 'snapshot-ownership');
          fs.mkdirSync(ownership);
          atomic(path.join(ownership, path.basename(backup) + '.json'), snapshot);
          marker = { ...marker, backup, snapshot };
        }
        // Reconstruct the old supervisor's persisted A→B→C state. It
        // acknowledged both API jobs and left the original Settings marker.
        const old = new DesktopRetentionController(s);
        old.pruneRuntimeArtifacts = () => {};
        const firstJob = desktopJob(1);
        await old.execute(firstJob);
        assertUpdateSucceeded(old);
        const b = old.current();
        const firstBackup = old.journal!.backup!;
        const secondJob = desktopJob(2, firstJob.target.revision);
        fs.writeFileSync(path.join(s.dataDir, 'secret.key'), 'data before C');
        await old.execute(secondJob);
        assertUpdateSucceeded(old);
        const c = old.current();
        const secondBackup = old.journal!.backup!;
        atomic(stateFile, marker);
        atomic(path.join(history, recovery.id + '.json'), {
          phase: 'recovery-required', job: recovery, previous: a, backup: adopted ? backup : undefined,
        });
        const junk = path.join(s.stateDir, 'backups', 'stray');
        fs.writeFileSync(junk, 'obsolete');

        unlock();
        unlock = acquireController(s);
        const resumed = new DesktopRetentionController({ ...s, initialRelease: c });
        await resumed.recover();
        resumed.queuedJob = desktopJob(3, secondJob.target.revision);

        // Keep the head acknowledgment but remove the interior A→B link.
        const ackFile = path.join(history, firstJob.id + '.json');
        const acknowledged = fs.readFileSync(ackFile);
        fs.unlinkSync(ackFile);
        resumed.pruneRuntimeArtifacts();
        await resumed.tick();
        assert.deepEqual(resumed.events, []);
        assert.equal(resumed.current(), c);
        assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')), marker);
        assert.equal(fs.readFileSync(path.join(secondBackup, 'secret.key'), 'utf8'), 'data before C');
        assert.ok(fs.existsSync(path.join(b, 'updater', 'desktop.ts')) && fs.existsSync(firstBackup) && fs.existsSync(junk));
        fs.writeFileSync(ackFile, acknowledged);

        // Interrupt D's cleanup and resume under the next supervisor lease.
        resumed.pruneRuntimeArtifacts = () => {};
        await resumed.tick();
        assertUpdateSucceeded(resumed);
        assert.ok(fs.existsSync(stateFile));
        assert.ok(fs.existsSync(firstBackup) && fs.existsSync(junk));

        const d = resumed.current();
        unlock();
        unlock = acquireController(s);
        const restarted = new DesktopRetentionController({ ...s, initialRelease: d });
        await restarted.recover();
        await restarted.start(d);
        restarted.pruneRuntimeArtifacts();
        assert.deepEqual(fs.readdirSync(path.join(s.stateDir, 'releases')).sort(),
          [a, c, d].map(release => path.basename(release)).sort());
        assert.deepEqual(fs.readdirSync(path.join(s.stateDir, 'backups')).sort(),
          [resumed.journal!.backup!, ...(adopted ? [backup] : [])].map(snapshot => path.basename(snapshot)).sort());
        if (adopted) assert.equal(fs.readFileSync(path.join(backup, 'secret.key'), 'utf8'), 'adopted data');
      } finally { unlock(); }
    });
  }
});

test('desktop retention leaves recovery artifacts after readiness, open and success reporting failures', async t => {
  for (const failure of ['failReady', 'failOpen', 'failSuccessReport'] as const) {
    await t.test(failure, async () => {
      const s = desktopFixture(failure);
      const unlock = acquireController(s);
      try {
        const c = new DesktopRetentionController(s);
        const first = desktopJob(4);
        await c.execute(first);
        assertUpdateSucceeded(c);
        const oldBackup = c.journal!.backup!;
        const oldRelease = c.current();
        const stale = fixtureRuntime(s, 'f'.repeat(40));
        c[failure] = true;
        await c.execute(desktopJob(5, first.target.revision));
        assert.equal(c.journal!.phase, failure === 'failReady' ? 'rolled-back' : 'recovery-required');
        assert.equal(c.journal!.successReported, undefined);
        const restarted = new DesktopRetentionController(s);
        restarted.pruneRuntimeArtifacts();
        for (const kept of [stale, oldBackup, oldRelease, c.journal!.backup!, c.journal!.target!]) assert.ok(fs.existsSync(kept));
      } finally { unlock(); }
    });
  }
});

test('a restarted desktop controller defers a queued job until Settings confirms its selection', async () => {
  const s = desktopFixture('native-retention');
  const c = new DesktopRetentionController(s);
  let unlock = acquireController(s);
  try {
    await c.execute(desktopJob(6));
    const apiRelease = c.current();
    const nativeRelease = fixtureRuntime(s, 'f'.repeat(40));
    const nativeIntent = path.join(s.stateDir, 'runtime-install.json');
    const nativeRetention = path.join(s.stateDir, 'runtime-retention.json');
    const current = path.join(s.stateDir, 'current.json');
    const success = path.join(s.stateDir, 'last-success.json');
    const confirmed = fs.readFileSync(success, 'utf8');
    const nativeSelection = { release: nativeRelease, previous: apiRelease, backup: c.journal!.backup };
    atomic(nativeIntent, nativeSelection);

    unlock();
    unlock = acquireController(s);
    const restarted = new DesktopRetentionController({ ...s, initialRelease: nativeRelease });
    await restarted.recover();
    restarted.queuedJob = desktopJob(7, 'f'.repeat(40));
    await restarted.tick();
    assert.deepEqual(restarted.events, []);
    assert.ok(fs.existsSync(nativeIntent));

    atomic(current, nativeSelection);
    const pending = fs.readFileSync(current, 'utf8');
    fs.rmSync(nativeIntent);
    await restarted.tick();
    assert.deepEqual(restarted.events, []);
    assert.equal(fs.readFileSync(current, 'utf8'), pending);
    assert.equal(fs.readFileSync(success, 'utf8'), confirmed);
    for (const kept of [s.initialRelease!, apiRelease, c.journal!.backup!]) assert.ok(fs.existsSync(kept));

    atomic(success, nativeSelection);
    atomic(nativeRetention, { ...nativeSelection, started: false });
    await restarted.tick();
    assert.deepEqual(restarted.events, []);
    atomic(nativeRetention, { ...nativeSelection, started: true });
    restarted.failReady = true;
    await restarted.tick();
    assert.equal(restarted.journal!.phase, 'rolled-back');
    assert.deepEqual(JSON.parse(fs.readFileSync(current, 'utf8')), nativeSelection);
  } finally { unlock(); }
});

test('a restarted desktop controller preserves failed Settings recovery after selection returns to the confirmed runtime', async () => {
  const s = desktopFixture('native-reverted-selection');
  let unlock = acquireController(s);
  try {
    const controller = new DesktopRetentionController(s);
    const first = desktopJob(1);
    await controller.execute(first);
    const confirmedRelease = controller.current();
    const confirmedBackup = controller.journal!.backup!;
    const current = path.join(s.stateDir, 'current.json');
    const success = path.join(s.stateDir, 'last-success.json');
    const records = [current, success].map(file => fs.readFileSync(file, 'utf8'));
    const failedRelease = fixtureRuntime(s, 'f'.repeat(40));
    const nativeRetention = path.join(s.stateDir, 'runtime-retention.json');
    atomic(nativeRetention, {
      release: failedRelease, previous: confirmedRelease, backup: confirmedBackup, started: false,
    });
    const pending = fs.readFileSync(nativeRetention, 'utf8');

    unlock();
    unlock = acquireController(s);
    const restarted = new DesktopRetentionController({ ...s, initialRelease: confirmedRelease });
    await restarted.recover();
    const queued = desktopJob(2, first.target.revision);
    restarted.queuedJob = queued;
    restarted.pruneRuntimeArtifacts();
    await restarted.tick();
    assert.deepEqual(restarted.events, []);
    assert.deepEqual([current, success].map(file => fs.readFileSync(file, 'utf8')), records);
    assert.equal(fs.readFileSync(nativeRetention, 'utf8'), pending);
    for (const kept of [s.initialRelease!, confirmedRelease, confirmedBackup, failedRelease]) assert.ok(fs.existsSync(kept));

    // Settings explicitly abandons the failed candidate while holding this lease.
    fs.rmSync(nativeRetention);
    await restarted.tick();
    assert.equal(restarted.journal!.job.id, queued.id);
    assert.equal(restarted.journal!.phase, 'succeeded');
    assert.equal(JSON.parse(fs.readFileSync(success, 'utf8')).jobId, queued.id);
    assert.ok(!fs.existsSync(failedRelease));
  } finally { unlock(); }
});

test('desktop retention preserves the older pair if the retained snapshot is empty or incomplete', async t => {
  for (const replacement of ['empty', 'incomplete'] as const) {
    await t.test(replacement, async () => {
      const s = desktopFixture('snapshot-' + replacement);
      const c = new DesktopRetentionController(s);
      const unlock = acquireController(s);
      try {
        fs.writeFileSync(path.join(s.dataDir, 'secret.key'), 'old key');
        fs.writeFileSync(path.join(s.dataDir, 'switchboard.db'), 'old database');
        const first = desktopJob(1);
        await c.execute(first);
        const older = { release: c.journal!.previous, backup: c.journal!.backup! };
        const prune = c.pruneRuntimeArtifacts.bind(c);
        c.pruneRuntimeArtifacts = () => {};
        await c.execute(desktopJob(2, first.target.revision));
        c.pruneRuntimeArtifacts = prune;
        const retained = c.journal!.backup!;
        if (replacement === 'empty') {
          fs.renameSync(retained, retained + '-original');
          fs.mkdirSync(retained);
        } else {
          fs.rmSync(path.join(retained, 'secret.key'));
          assert.ok(fs.existsSync(path.join(retained, 'switchboard.db')));
        }
        const restarted = new DesktopRetentionController({ ...s, initialRelease: c.current() });
        await restarted.recover();
        restarted.pruneRuntimeArtifacts();
        const restore = path.join(s.stateDir, 'restore-fixture');
        fs.cpSync(older.backup, restore, { recursive: true });
        assert.equal(fs.readFileSync(path.join(restore, 'secret.key'), 'utf8'), 'old key');
        assert.equal(fs.readFileSync(path.join(restore, 'switchboard.db'), 'utf8'), 'old database');
        assert.equal(JSON.parse(fs.readFileSync(path.join(older.release, 'runtime.json'), 'utf8')).revision, baseRevision);
      } finally { unlock(); }
    });
  }
});

test('desktop retention preserves an older pair if the predecessor or acknowledged history is unavailable', async t => {
  const missingFiles = new Map([
    ['missing supervisor', path.join('updater', 'desktop.ts')],
    ...(process.platform !== 'win32' ? [['missing macOS manifest', 'runtime.json'] as const] : []),
  ]);
  for (const damage of ['empty predecessor', 'wrong revision', 'missing history', 'missing job history', ...missingFiles.keys()]) {
    await t.test(damage, async () => {
      const s = desktopFixture('verify-' + damage.replaceAll(' ', '-'));
      const unlock = acquireController(s);
      try {
        const c = new DesktopRetentionController(s);
        fs.writeFileSync(path.join(s.dataDir, 'secret.key'), 'older data');
        const first = desktopJob(1);
        await c.execute(first);
        assertUpdateSucceeded(c);
        const older = { release: c.journal!.previous, backup: c.journal!.backup! };
        c.pruneRuntimeArtifacts = () => {};
        const second = desktopJob(2, first.target.revision);
        await c.execute(second);
        assertUpdateSucceeded(c);
        const predecessor = c.journal!.previous;
        if (damage === 'empty predecessor') {
          fs.rmSync(predecessor, { recursive: true });
          fs.mkdirSync(predecessor);
        } else if (damage === 'wrong revision') {
          atomic(path.join(predecessor, 'build-info.json'), { revision: baseRevision });
        } else if (missingFiles.has(damage)) {
          fs.unlinkSync(path.join(predecessor, missingFiles.get(damage)!));
        } else {
          fs.rmSync(path.join(s.stateDir, 'history', ...(damage === 'missing job history' ? [second.id + '.json'] : [])), { recursive: true });
        }
        new DesktopRetentionController({ ...s, initialRelease: c.current() }).pruneRuntimeArtifacts();
        assert.equal(fs.readFileSync(path.join(older.backup, 'secret.key'), 'utf8'), 'older data');
        assert.equal(JSON.parse(fs.readFileSync(path.join(older.release, 'build-info.json'), 'utf8')).revision, baseRevision);
      } finally { unlock(); }
    });
  }
});

test('desktop retention waits for the Windows Settings retry and protects native snapshot metadata', async () => {
  const s = desktopFixture('windows-settings-retry');
  const c = new DesktopRetentionController(s);
  const unlock = acquireController(s);
  try {
    const first = desktopJob(1);
    await c.execute(first);
    assertUpdateSucceeded(c);
    const active = c.current();
    const backups = path.join(s.stateDir, 'backups');
    const name = 'cfb5ca79-6a9e-4119-b665-b00a16031db5';
    const backup = path.join(backups, name);
    const sidecar = backup + '.native.json';
    fs.mkdirSync(backup);
    const sample = 'native snapshot';
    fs.writeFileSync(path.join(backup, 'secret.key'), sample);
    const files = { 'secret.key': createHash('sha256').update(sample).digest('hex').toUpperCase() };
    const metadata = { Kind: 'windows-settings-snapshot', Name: name, Created: snapshotCreated(backup), Files: files };
    atomic(sidecar, metadata);
    const native = path.join(s.stateDir, 'windows-retention.json');
    const success = path.join(s.stateDir, 'last-success.json');
    const original = fs.readFileSync(success, 'utf8');
    atomic(native, { Version: 2, Intent: 'pending-fixture', Active: active, Rollback: { Release: active, Previous: s.initialRelease, Backup: backup } });
    const recovery = desktopJob(8);
    atomic(path.join(s.stateDir, 'history', recovery.id + '.json'), {
      phase: 'recovery-required', job: recovery, previous: active, backup,
    });
    const locked = path.join(backups, 'locked-obsolete');
    fs.writeFileSync(locked, 'locked');
    const restarted = new DesktopRetentionController(s);
    // The native adapter supplies identities on Windows. The Linux fixture
    // uses the same identity contract with local filesystem identities.
    if (!restarted.sweep.childIdentity) restarted.sweep = { ...fixtureSweep,
      childIdentity: (state, folder, child) => sweepIdentity(path.join(state, folder, child)) ?? null,
    };
    restarted.queuedJob = desktopJob(2, first.target.revision);
    await withLockedRetentionFile(locked, async () => {
      if (process.platform === 'win32' && restarted.sweep.rootIdentity) {
        const sweep = restarted.sweep;
        const root = sweep.rootIdentity!(s.stateDir, 'backups')!;
        const identity = sweep.childIdentity!(s.stateDir, 'backups', path.basename(locked), root)!;
        assert.notEqual(sweep.removeChild(s.stateDir, 'backups', path.basename(locked), root, identity), 0);
      }
      restarted.pruneRuntimeArtifacts();
      await restarted.tick();
      assert.deepEqual(restarted.events, []);
      assert.equal(fs.readFileSync(success, 'utf8'), original);
      assert.ok(fs.existsSync(native) && fs.existsSync(locked) && fs.existsSync(sidecar));
    });
    // Model the native Settings finalizer committing its retry after the lock closes.
    fs.unlinkSync(locked);
    fs.unlinkSync(native);
    await restarted.tick();
    assertUpdateSucceeded(restarted);
    const observed = JSON.parse(fs.readFileSync(sidecar, 'utf8'));
    assert.deepEqual(observed, metadata);
    assert.equal(snapshotCreated(backup), observed.Created);
    assert.equal(createHash('sha256').update(fs.readFileSync(path.join(backup, 'secret.key'))).digest('hex').toUpperCase(),
      observed.Files['secret.key']);
  } finally { unlock(); }
});

function snapshotCreated(directory: string) {
  const ns = fs.statSync(directory, { bigint: true }).birthtimeNs;
  const seconds = new Date(Number(ns / 1_000_000_000n) * 1000).toISOString().slice(0, -5);
  return seconds + '.' + String(ns % 1_000_000_000n / 100n).padStart(7, '0') + 'Z';
}

async function withLockedRetentionFile(file: string, run: () => Promise<void>) {
  if (process.platform !== 'win32') return run();
  const child = spawn('pwsh', ['-NoProfile', '-Command',
    "$file = [IO.File]::Open($env:SWITCHBOARD_FIXTURE_LOCK, 'Open', 'Read', 'Read'); [Console]::WriteLine('locked'); [Console]::ReadLine() | Out-Null; $file.Dispose()"],
    { env: { ...process.env, SWITCHBOARD_FIXTURE_LOCK: file }, stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  try {
    const [line] = await Promise.race([
      once(child.stdout, 'data'),
      closed.then(() => { throw Error('Windows file lock helper exited before acquiring the lock'); }),
    ]);
    assert.match(String(line), /locked/);
    await run();
  } finally {
    child.stdin.end('\n');
    await closed;
  }
}

test('desktop retention on Windows removes case- and Unicode-distinct siblings and preserves a real volume mount', {
  skip: process.platform !== 'win32' || !process.env.SWITCHBOARD_TEST_RUNTIME,
  timeout: 120_000,
}, async () => {
  const s = desktopFixture('windows-ntfs-retention');
  const unlock = acquireController(s);
  const backups = path.join(s.stateDir, 'backups');
  const releases = path.join(s.stateDir, 'releases');
  // DiskPart can retain a handle to the detached VHD past test teardown.
  // Keep its backing file outside the test tree so it cannot block tree cleanup.
  const diskDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-retention-vhd-'));
  const disk = path.join(diskDirectory, 'volume.vhdx');
  const mount = path.join(releases, 'nested-volume');
  const mountPath = mount + path.sep;
  const script = path.join(tmp, 'retention-diskpart.txt');
  function command(program: string, ...args: string[]) {
    return spawnSync(program, args, { encoding: 'utf8', timeout: 90_000 });
  }
  function run(program: string, ...args: string[]) {
    const result = command(program, ...args);
    assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
    return result.stdout;
  }
  function diskpartScript(...lines: string[]) {
    fs.writeFileSync(script, lines.join('\r\n') + '\r\n');
  }
  let testFailed = false;
  try {
    fs.mkdirSync(backups);
    run('fsutil.exe', 'file', 'setCaseSensitiveInfo', backups, 'enable');
    const activeNames = ['Case', 'caf\u00e9'];
    const staleNames = ['case', 'cafe\u0301'];
    for (const name of [...activeNames, ...staleNames]) fs.mkdirSync(path.join(backups, name));
    const history = path.join(s.stateDir, 'history');
    fs.mkdirSync(history);
    for (const [index, name] of activeNames.entries()) {
      const job = desktopJob(7 + index);
      atomic(path.join(history, job.id + '.json'), {
        phase: 'recovery-required', job, previous: s.initialRelease, backup: path.join(backups, name),
      });
    }
    fs.mkdirSync(mount);
    diskpartScript(`create vdisk file="${disk}" maximum=64 type=expandable`, `select vdisk file="${disk}"`, 'attach vdisk',
      'create partition primary', 'format fs=ntfs quick', `assign mount="${mount}"`);
    run('diskpart.exe', '/s', script);
    assert.match(run('mountvol.exe', mountPath, '/L'), /Volume\{/i);
    fs.writeFileSync(path.join(mount, 'sentinel'), 'mounted volume');
    fs.writeFileSync(path.join(releases, 'ordinary-sibling'), 'obsolete');
    const c = new DesktopRetentionController(s);
    await c.execute(desktopJob(1));
    assertUpdateSucceeded(c);
    assert.deepEqual(fs.readdirSync(backups).sort(), [...activeNames, path.basename(c.journal!.backup!)].sort());
    assert.equal(fs.readFileSync(path.join(mount, 'sentinel'), 'utf8'), 'mounted volume');
    assert.ok(!fs.existsSync(path.join(releases, 'ordinary-sibling')));
  } catch (error) {
    testFailed = true;
    throw error;
  } finally {
    try {
      if (fs.existsSync(disk)) {
        const volume = command('mountvol.exe', mountPath, '/L');
        if (/Volume\{/i.test(volume.stdout ?? '')) run('mountvol.exe', mountPath, '/D');
        diskpartScript(`select vdisk file="${disk}"`, 'detach vdisk');
        const detached = command('diskpart.exe', '/s', script);
        if (detached.status !== 0 && !/already detached/i.test(detached.stdout ?? '')) {
          throw Error(detached.error?.message ?? detached.stdout + detached.stderr);
        }
        // A failed setup can leave a detached volume's empty mount directory.
        if (fs.lstatSync(mount, { throwIfNoEntry: false })?.isSymbolicLink()) fs.rmdirSync(mount);
      }
      try {
        fs.rmSync(diskDirectory, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
        console.error('The detached VHD backing file is still held by Windows. Runner temp cleanup will remove it.');
      }
    } catch (error) {
      if (!testFailed) throw error;
      console.error('Could not clean up the mounted test volume:', error);
    } finally { unlock(); }
  }
});

test('desktop retention retries enumeration and preserves a substituted sweep root', async () => {
  const s = desktopFixture('retirement-record');
  const c = new DesktopRetentionController(s);
  const unlock = acquireController(s);
  try {
    const root = path.join(s.stateDir, 'releases');
    const stale = fixtureRuntime(s, 'd'.repeat(40));
    const sweep = c.sweep;
    c.sweep = { ...sweep, listChildren(state, folder, identity) {
      if (folder === 'releases') throw Error('temporarily cannot read directory');
      return sweep.listChildren(state, folder, identity);
    } };
    await c.execute(desktopJob(1));
    assert.equal(c.journal!.phase, 'succeeded');
    assert.ok(fs.existsSync(stale));

    const restarted = new DesktopRetentionController(s);
    const replaced = path.join(root, 'replaced-after-inventory');
    fs.mkdirSync(replaced);
    const sentinel = path.join(s.dataDir, 'sentinel');
    fs.writeFileSync(sentinel, 'untouched');
    restarted.sweep = { ...sweep, removeChild(state, folder, name, rootIdentity, identity) {
      if (name === path.basename(replaced)) {
        fs.rmdirSync(replaced);
        fs.symlinkSync(s.dataDir, replaced, process.platform === 'win32' ? 'junction' : 'dir');
      }
      return sweep.removeChild(state, folder, name, rootIdentity, identity);
    } };
    const moved = path.join(s.dataDir, '..', 'moved-releases');
    fs.renameSync(root, moved);
    fs.writeFileSync(path.join(moved, 'sentinel'), 'external');
    fs.symlinkSync(moved, root, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      restarted.pruneRuntimeArtifacts();
      assert.equal(fs.readFileSync(path.join(moved, 'sentinel'), 'utf8'), 'external');
      assert.ok(fs.lstatSync(root).isSymbolicLink());
      assert.ok(fs.existsSync(path.join(moved, path.basename(stale))));
    } finally {
      if (process.platform === 'win32') fs.rmdirSync(root);
      else fs.unlinkSync(root);
      fs.renameSync(moved, root);
    }
    restarted.pruneRuntimeArtifacts();
    assert.ok(!fs.existsSync(stale));
    assert.ok(fs.lstatSync(replaced).isSymbolicLink());
    restarted.sweep = sweep;
    restarted.pruneRuntimeArtifacts();
    assert.ok(!fs.lstatSync(replaced, { throwIfNoEntry: false }));
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'untouched');
  } finally { unlock(); }
});

// Isolated in-process API, using real session/token lookup and encryption/database setup.
test('admin-only jobs and one-time narrow enrollment reject scoped, MCP, peer and updater credentials', async () => {
  const dir = path.join(tmp, 'api'); fs.mkdirSync(dir);
  const { config } = await import('../server/config.ts'); config.dataDir = dir;
  const { initKey } = await import('../server/crypto.ts'); initKey();
  const database = await import('../server/db.ts'); database.initDb();
  const { createUser, createToken } = await import('../server/users.ts');
  const { updates, updaterApi, ensureUpdateIdentity } = await import('../server/updates/control.ts');
  ensureUpdateIdentity();
  const app = new Hono(); app.onError((e: any, c) => c.json({ error: e.message }, e.status ?? 500)); app.route('/admin', updates); app.route('/updater', updaterApi);
  const admin = createUser('synthetic-admin', 'admin'), user = createUser('synthetic-user', 'user');
  const full = createToken(admin.id, 'synthetic-admin', null).secret;
  const scoped = createToken(admin.id, 'synthetic-scoped', []).secret;
  const mcp = createToken(admin.id, 'synthetic-mcp', null, null, { audience: 'mcp' }).secret;
  const normal = createToken(user.id, 'synthetic-user', null).secret;
  const req = (url: string, token?: string, body?: unknown, method = 'POST') => app.request(url, { method, headers: { authorization: `Bearer ${token ?? ''}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  for (const token of [undefined, scoped, mcp, normal, 'synthetic-peer-token']) assert.notEqual((await req('/admin/enrollment', token)).status, 200);
  assert.equal((await req('/updater/poll', full, {})).status, 401);
  const enrollment = await (await req('/admin/enrollment', full)).json() as any;
  const body = { code: enrollment.code, instance: 'synthetic', mode: 'checkout', protocol: 1 };
  const response = await req('/updater/enroll', undefined, body); assert.equal(response.status, 200);
  const { token } = await response.json() as any;
  assert.equal((await req('/updater/enroll', undefined, body)).status, 401);
  assert.equal((await req('/updater/poll', token, {})).status, 200);
  assert.equal((await req('/admin/enrollment', token)).status, 401);
  assert.ok(!fs.readFileSync(path.join(dir, 'update-control.json'), 'utf8').includes(token));
  const { config: currentConfig } = await import('../server/config.ts');
  const originalRoot = currentConfig.root;
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: build.version }));
  fs.writeFileSync(path.join(dir, 'build-info.json'), JSON.stringify({ version: build.version, revision: baseRevision }));
  currentConfig.root = dir;
  const stateFile = path.join(dir, 'update-control.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); atomic(stateFile, { ...state, checkedAt: Date.now(), target });
  assert.equal((await req('/admin/jobs', full)).status, 202);
  assert.equal((await req('/admin/jobs', full)).status, 409);
  assert.equal((await req('/admin/jobs/cancel', full)).status, 200);
  const queued = (await (await req('/updater/poll', token, {})).json() as any).job;
  assert.equal((await (await req('/updater/report', token, { id: queued.id, state: 'draining' })).json() as any).cancel, true);
  assert.equal((await (await req('/updater/poll', token, {})).json() as any).job.state, 'cancelled');
  await req('/updater/report', token, { id: queued.id, state: 'cancelled' });
  assert.equal((await (await req('/updater/report', token, { id: queued.id, state: 'preparing' })).json() as any).cancel, true);
  assert.equal((await (await req('/updater/poll', token, {})).json() as any).job.state, 'cancelled');
  await req('/updater/report', token, { id: queued.id, state: 'failed', reason: 'preflight' });
  assert.equal((await (await req('/updater/poll', token, {})).json() as any).job.state, 'cancelled');
  assert.equal((await req('/admin/jobs', full)).status, 202);
  const next = (await (await req('/updater/poll', token, {})).json() as any).job;
  await req('/updater/report', token, { id: next.id, state: 'preparing' });
  await req('/admin/jobs/cancel', full);
  assert.equal((await (await req('/updater/poll', token, {})).json() as any).job.state, 'preparing');
  assert.equal((await (await req('/updater/report', token, { id: next.id, state: 'draining' })).json() as any).cancel, true);
  await req('/updater/report', token, { id: next.id, state: 'cancelled' });
  assert.equal((await req('/admin/jobs', full)).status, 202);
  const failed = (await (await req('/updater/poll', token, {})).json() as any).job;
  await req('/updater/report', token, { id: failed.id, state: 'failed', reason: 'preflight', error: 'synthetic-secret' });
  const failure = (await (await req('/updater/poll', token, {})).json() as any).job;
  assert.match(failure.error, /validate the installation/); assert.ok(!failure.error.includes('synthetic-secret'));

  // The legacy channel must drop even a fresh cached main target, without disrupting enrollment or prior jobs.
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  atomic(stateFile, { ...saved, channel: 'validated-main', attemptedAt: Date.now(), target: { ...target, channel: 'validated-main' } });
  const status = async () => (await (await req('/admin', full, undefined, 'GET')).json()) as any;
  const migrated = await status();
  assert.equal(migrated.channel, 'development');
  assert.equal(migrated.target, undefined);
  assert.equal(migrated.job.id, failed.id);
  assert.equal((await req('/admin/jobs', full)).status, 409);
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = fetcher(alphaPackage, alphaRoutes);
    assert.equal((await req('/admin/check', full)).status, 200);
    assert.equal((await status()).target.version, alphaPackage.version);
    assert.equal((await req('/admin/jobs', full)).status, 202);
    const polled = (await (await req('/updater/poll', token, {})).json() as any).job;
    assert.equal(polled.target.channel, 'validated-main', 'protocol 1 updater compatibility');
    assert.equal(polled.target.revision, revision);
    assertTarget(polled.target);
    assert.equal((await req('/admin/channel', full, { channel: 'stable' }, 'PUT')).status, 409);
    await req('/admin/jobs/cancel', full);
    globalThis.fetch = fetcher();
    assert.equal((await req('/admin/channel', full, { channel: 'stable' }, 'PUT')).status, 200);
    assert.equal((await status()).target.channel, 'stable');
    globalThis.fetch = fetcher(alphaPackage, alphaRoutes);
    for (const channel of ['development', 'validated-main']) {
      assert.equal((await req('/admin/channel', full, { channel }, 'PUT')).status, 200);
      assert.equal((await status()).target.channel, 'development');
    }
    assert.equal((await req('/admin/channel', full, { channel: 'unknown' }, 'PUT')).status, 400);
  } finally { globalThis.fetch = originalFetch; }

  const previousInstallMode = process.env.SWITCHBOARD_INSTALL_MODE;
  const composeRoot = path.join(dir, 'compose-build'); fs.mkdirSync(composeRoot);
  fs.writeFileSync(path.join(composeRoot, 'package.json'), JSON.stringify({ version: build.version }));
  fs.writeFileSync(path.join(composeRoot, 'build-info.json'), JSON.stringify({ version: build.version, revision: baseRevision }));
  currentConfig.root = composeRoot;
  process.env.SWITCHBOARD_INSTALL_MODE = 'compose';
  try {
    assert.equal((await req('/admin/enrollment', full)).status, 409);
    assert.equal((await req('/admin/jobs', full)).status, 409);
    assert.equal((await req('/admin/jobs/cancel', full)).status, 409);
    assert.equal((await req('/updater/enroll', undefined, { code: 'legacy', instance: 'legacy', mode: 'compose', protocol: 1 })).status, 410);
    const composeStatus = await req('/admin', full, undefined, 'GET');
    assert.equal(((await composeStatus.json()) as any).paired, false);
  } finally {
    currentConfig.root = dir;
    if (previousInstallMode === undefined) delete process.env.SWITCHBOARD_INSTALL_MODE;
    else process.env.SWITCHBOARD_INSTALL_MODE = previousInstallMode;
  }

  const runtimeRoot = path.join(dir, 'runtime-build'); fs.mkdirSync(runtimeRoot);
  fs.writeFileSync(path.join(runtimeRoot, 'package.json'), JSON.stringify({ version: build.version }));
  fs.writeFileSync(path.join(runtimeRoot, 'build-info.json'), JSON.stringify({ version: build.version, revision: baseRevision }));
  currentConfig.root = runtimeRoot;
  process.env.SWITCHBOARD_INSTALL_MODE = 'runtime';
  try {
    assert.equal((await req('/admin/jobs', full)).status, 409);
    const deniedCancel = await req('/admin/jobs/cancel', full);
    assert.equal(deniedCancel.status, 409);
    assert.match((await deniedCancel.json() as any).error, /desktop helper/);
  } finally {
    currentConfig.root = dir;
    if (previousInstallMode === undefined) delete process.env.SWITCHBOARD_INSTALL_MODE;
    else process.env.SWITCHBOARD_INSTALL_MODE = previousInstallMode;
  }

  const frozen = runningBuild();
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '9.0.0' }));
  assert.equal(runningBuild().version, frozen.version); assert.equal(runningBuild().custom, true);
  currentConfig.root = originalRoot;
  await req('/admin/enrollment', full, undefined, 'DELETE'); assert.equal((await req('/updater/poll', token, {})).status, 401);
  database.db.close();
});


test('old server rejects a future database schema before any normal startup', () => {
  const s = settings('future-schema');
  const script = `const {DatabaseSync}=await import('node:sqlite');const d=new DatabaseSync(process.env.SWITCHBOARD_DATA_DIR+'/switchboard.db');d.exec('PRAGMA user_version=99999');d.close();const m=await import(${JSON.stringify(path.resolve('server/db.ts'))});m.initDb();`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, SWITCHBOARD_DATA_DIR: s.dataDir }, encoding: 'utf8' });
  assert.notEqual(result.status, 0); assert.match(result.stderr, /schema is newer/);
});

test('checkout backup excludes preview files and rollback retires generation before restart', async () => {
  const { provisionPreviews } = await import('../updater/activity-previews.ts');
  const c = new FakeController(settings('preview-rollback')); c.failReady = true;
  const env = await provisionPreviews(c.s, c.previewExclusions(), atomic);
  const ownedFile = 'preview-' + env.SWITCHBOARD_ACTIVITY_PREVIEW_STORE_ID + '-12345678-1234-1234-1234-123456789abc.enc';
  const generation = JSON.parse(fs.readFileSync(path.join(c.previewRoot(), 'generation.json'), 'utf8')).generation;
  fs.writeFileSync(path.join(c.previewRoot(), ownedFile), 'synthetic-ciphertext', { mode: 0o600 });
  fs.writeFileSync(path.join(c.previewRoot(), 'unrelated-sentinel'), 'must survive', { mode: 0o600 });
  fs.writeFileSync(path.join(c.s.dataDir, 'synthetic.db'), 'metadata-only');
  const invalidate = c.invalidateOutputs.bind(c);
  c.invalidateOutputs = async () => { c.events.push('invalidate-previews'); await invalidate(); };
  await c.execute(job());
  assert.equal(c.journal!.phase, 'rolled-back');
  assert.equal(fs.readFileSync(path.join(c.journal!.backup!, 'synthetic.db'), 'utf8'), 'metadata-only');
  assert.ok(!fs.existsSync(path.join(c.journal!.backup!, ownedFile)));
  assert.ok(!fs.existsSync(path.join(c.s.stateDir, 'failed-data-synthetic-job', ownedFile)));
  assert.ok(!fs.existsSync(path.join(c.previewRoot(), ownedFile)));
  assert.notEqual(JSON.parse(fs.readFileSync(path.join(c.previewRoot(), 'generation.json'), 'utf8')).generation, generation);
  assert.ok(c.events.indexOf('invalidate-previews') < c.events.indexOf('start:/synthetic/previous'));
  assert.equal(fs.readFileSync(path.join(c.previewRoot(), 'unrelated-sentinel'), 'utf8'), 'must survive');
  fs.rmSync(c.previewRoot(), { recursive: true, force: true });
});

test('checkout restore keeps revoked plugin permissions inactive locally and on an empty machine', async () => {
  const c = new FakeController(settings('plugin-restore'));
  const root = c.s.dataDir;
  const check = (dir: string, operation: string) => {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { db, initDb, one } from './server/db.ts';
      import { initKey } from './server/crypto.ts';
      import { approve, isolatedPackage, readDecision, saveDecision } from './server/plugins/sandbox/approval.ts';
      import { plugins } from './server/plugins/manager.ts';
      import { readFileSync } from 'node:fs';
      import { join } from 'node:path';
      initKey();
      initDb();
      const id='sample';
      const dir=join(process.env.SWITCHBOARD_DATA_DIR,'plugins',id);
      const manifest=JSON.parse(readFileSync(join(dir,'plugin.json')));
      const pkg=isolatedPackage(dir,manifest);
      ${operation}
      db.close();
    `], { encoding:'utf8', env:{...process.env, SWITCHBOARD_DATA_DIR:dir, SWITCHBOARD_WATCH_PLUGINS:'false'} });
    assert.equal(child.status, 0, child.stderr);
  };
  const plugin = path.join(root,'plugins','sample');
  fs.mkdirSync(plugin,{recursive:true});
  atomic(path.join(plugin,'plugin.json'),{id:'sample',name:'Sample',version:'1.0.0',permissions:{version:1,required:[{type:'storage'}]}});
  fs.writeFileSync(path.join(plugin,'index.ts'),"export default ()=>({name:'Sample'})");
  check(root,"saveDecision(id,approve(pkg,'admin',[])); assert(readDecision(id));");
  for (const area of ['persistent','private','cache']) {
    const dir=path.join(root,'isolated-'+area);
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,'sample'),'old');
  }
  c.failReady=true;
  const snapshot=c.snapshot.bind(c);
  c.snapshot=async()=>{
    await snapshot();
    check(root,'assert(readDecision(id)); saveDecision(id); assert(!readDecision(id));');
    for (const area of ['persistent','private','cache']) fs.writeFileSync(path.join(root,'isolated-'+area,'sample'),'new');
  };
  await c.execute(job());
  assert.equal(c.journal!.phase,'rolled-back');
  const empty=path.join(tmp,'empty-restore');
  fs.cpSync(c.journal!.backup!,empty,{recursive:true});
  for (const dir of [root,empty]) {
    assert.equal(fs.readFileSync(path.join(dir,'isolated-persistent','sample'),'utf8'),'old');
    assert.equal(fs.existsSync(path.join(dir,'isolated-cache')),false);
    if (dir===root) assert.equal(fs.readFileSync(path.join(dir,'isolated-private','sample'),'utf8'),'new');
    else assert.equal(fs.existsSync(path.join(dir,'isolated-private')),false);
    check(dir,`
      assert(one('SELECT decision FROM plugin_approvals WHERE plugin_id=?',id));
      assert.equal(readDecision(id),undefined);
      assert(pkg.review.requiresReview);
      await plugins.start();
      assert.equal(plugins.get(id).status,'blocked');
      await plugins.stop();
    `);
  }
});
