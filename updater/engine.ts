import { PreviewStoreSwitchError, provisionPreviews, hasRetiredPreviewStores, hasLivePreviewStores, localPreviewRoot, boundPreviewEnvironment, retirePreviewStores, verifyComposePreviewBacking } from './activity-previews.ts';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { DatabaseSync, backup } from 'node:sqlite';
import { prepareRuntime, runtimeNode, runtimeSupportsPreviews, validateManifest, type RuntimeManifest } from './runtime.ts';
import { createHash } from 'node:crypto';
import type { Job } from '../server/updates/control.ts';
import { desktopSweep, planSweep, removeSweep, sweepFolders, sweepIdentity, type Artifact, type SweepRoots } from './retention-sweep.ts';
import type { Target } from '../server/updates/releases.ts';

const exec = promisify(execFile);
const UPSTREAM = 'https://github.com/tader/switchboard.git';
const IMAGE = 'ghcr.io/tader/switchboard@sha256:';
export interface Settings {
  instance: string; mode: 'checkout' | 'compose' | 'runtime'; dataDir: string; stateDir: string; appUrl: string;
  initialRelease?: string; runtimePreviewLifecycle?: boolean; env: Record<string, string>; token?: string;
  compose?: { files: string[]; project: string; service: string; directory: string; sourceBuild?: boolean; dataVolume?: string; stateVolume?: string; privateNetwork?: boolean; previewVolume?: string };
}
export interface Journal {
  job: Job; phase: string; previous: string; target?: string; backup?: string; opened?: boolean; successReported?: boolean; backupDigest?: string; backupIdentity?: string;
  firstInstallSelectionVerified?: NativeFirstInstall;
  failure?: { phase: string; reason: string };
  durations: Record<string, number>; startedAt: number; outageAt?: number;
}
function syncDirectory(directory: string) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
export function atomic(file: string, value: unknown) {
  const temp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(temp, 'w', 0o600); fs.writeFileSync(fd, JSON.stringify(value, null, 2)); fs.fsyncSync(fd); fs.closeSync(fd);
  fs.renameSync(temp, file);
  syncDirectory(path.dirname(file));
}
export function validateSettings(s: Settings) {
  if (!/^[\w-]{1,80}$/.test(s.instance) || !['checkout', 'compose', 'runtime'].includes(s.mode)) throw Error('Invalid instance or mode');
  for (const p of [s.dataDir, s.stateDir]) if (!path.isAbsolute(p)) throw Error('Data and updater state paths must be absolute');
  if (s.compose?.dataVolume && (s.dataDir !== '/data' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(s.compose.dataVolume))) throw Error('Named-volume mode requires exact dataDir /data and an explicit volume name');
  const canonical = (p: string): string => fs.existsSync(p) ? fs.realpathSync(p) : path.join(canonical(path.dirname(p)), path.basename(p));
  const comparison = (p: string) => process.platform === 'win32' ? canonical(p).toLowerCase() : canonical(p);
  const data = comparison(s.dataDir), state = comparison(s.stateDir);
  if (s.initialRelease && (state === comparison(s.initialRelease) || state.startsWith(comparison(s.initialRelease) + path.sep))) throw Error('Updater state must be outside the application source tree');
  if (data === state || data.startsWith(state + path.sep) || state.startsWith(data + path.sep)) throw Error('Updater state must be outside data and backup');
  const url = new URL(s.appUrl);
  if (url.username || url.password || url.pathname !== '/' || (url.protocol !== 'https:' && !(url.protocol === 'http:' && (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || s.mode === 'compose' && s.compose?.privateNetwork === true && url.hostname === s.compose.service || s.mode === 'runtime' && Object.values(os.networkInterfaces()).flat().some(i => i?.address === url.hostname.replace(/^\[|\]$/g, '')))))) throw Error('Use HTTPS or loopback HTTP for appUrl');
  if (s.mode !== 'compose' && (!s.initialRelease || !path.isAbsolute(s.initialRelease))) throw Error('Set initialRelease to an absolute source directory');
  if (s.mode === 'compose' && (!s.compose || !/^[a-z0-9][a-z0-9_-]*$/.test(s.compose.project) || !/^[a-zA-Z0-9_-]+$/.test(s.compose.service) || !path.isAbsolute(s.compose.directory) || !s.compose.files.length || s.compose.files.some(f => !path.isAbsolute(f)))) throw Error('Configure the fixed Compose project, service, directory and absolute files');
  for (const key of Object.keys(s.env ?? {})) if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) throw Error('Invalid environment key');
}
export function acquireController(s: Settings) {
  fs.mkdirSync(s.stateDir, { recursive: true, mode: 0o700 }); fs.chmodSync(s.stateDir, 0o700);
  const lease = new DatabaseSync(path.join(s.stateDir, 'controller-lease.db'));
  try { lease.exec('PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS lease(id INTEGER); BEGIN EXCLUSIVE;'); }
  catch { lease.close(); throw Error('Another updater is running'); }
  const file = path.join(s.stateDir, 'controller.lock');
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, host: os.hostname() }), { mode: 0o600 });
  return () => { fs.rmSync(file, { force: true }); lease.close(); };
}
export async function command(file: string, args: string[], cwd?: string, env?: NodeJS.ProcessEnv) {
  // Never forward subprocess output: npm/build/Compose output can contain credentials.
  try { return (await exec(file, args, { cwd, env: env ?? process.env, timeout: 20 * 60_000, maxBuffer: 16 * 1024 * 1024 })).stdout.trim(); }
  catch (e: any) { throw Error(`${path.basename(file)} ${args[0] ?? ''} failed (exit ${typeof e.code === 'number' ? e.code : 'unavailable'}); inspect configuration locally. Output withheld to protect secrets.`); }
}
export function assertTarget(t: Target) {
  if (t.protocol !== 1 || !/^[a-f0-9]{40}$/.test(t.revision) || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(t.version) || !['stable', 'validated-main'].includes(t.channel)) throw Error('Invalid target');
  if (t.image && !(t.image.startsWith(IMAGE) && /^[a-f0-9]{64}$/.test(t.image.slice(IMAGE.length)))) throw Error('Invalid pinned image');
}
export function readJson<T>(file: string): T | undefined { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e: any) { if (e.code === 'ENOENT') return; throw e; } }
function assertNoExternalData(root: string, dir = root) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isSymbolicLink() && /^Singleton/.test(entry.name)) { continue; }
    if (entry.isSymbolicLink()) { const resolved = fs.realpathSync(p); if (resolved !== root && !resolved.startsWith(root + path.sep)) throw Error('Data contains an external symbolic link; move persistent state inside dataDir before adoption'); }
    else if (entry.isDirectory()) assertNoExternalData(root, p);
  }
}
export async function assertListenAvailable(host: string, port: number) {
  const socket = net.createServer();
  await new Promise<void>((resolve, reject) => { socket.once('error', () => reject(Error('The listen address or port is unavailable; stop the existing listener or choose another port'))); socket.listen(port, host, () => socket.close(() => resolve())); });
}
function entry(file: string) { return fs.lstatSync(file, { throwIfNoEntry: false }); }

type Selection = { release: string; previous?: string; backup?: string; jobId?: string };

export function readRecoveryPaths(state: string, expected?: Selection, firstInstall?: NativeFirstInstall, requireReportedHead = false) {
  const history = path.join(state, 'history');
  const directory = entry(history);
  if (!directory && !expected) return [];
  if (!directory?.isDirectory()) throw Error('Invalid updater history directory');
  const protectedPaths: string[] = [];
  let acknowledged = !expected;
  const successful: Journal[] = [];
  for (const name of fs.readdirSync(history)) {
    if (!/^[a-zA-Z0-9_-]{1,100}[.]json$/.test(name)) continue;
    const file = path.join(history, name);
    const record = entry(file)?.isFile() ? readJson<Journal>(file) : undefined;
    if (!record || typeof record.phase !== 'string' || name !== record.job?.id + '.json') throw Error('Invalid updater history record');
    const verifiedSelection = firstInstall !== undefined && verifiedFirstInstallSelection(state, record, firstInstall);
    if (record.job.id === expected?.jobId) {
      acknowledged = record.phase === 'succeeded' && (record.successReported === true || !requireReportedHead && verifiedSelection) &&
        record.previous === expected.previous && record.target === expected.release && record.backup === expected.backup;
    }
    if (firstInstall !== undefined && record.phase === 'succeeded') {
      if (!Number.isFinite(record.startedAt)) throw Error('Invalid updater success history timestamp');
      successful.push(record);
    }
    if (!['succeeded', 'rolled-back', 'failed', 'cancelled'].includes(record.phase)) {
      const refs = [record.previous, record.target, record.backup];
      if (record.previous === undefined || refs.some(p => p !== undefined &&
          (typeof p !== 'string' || !path.isAbsolute(p) || p.includes('\0')))) {
        throw Error('Invalid unresolved updater reference');
      }
      protectedPaths.push(...refs.filter((p): p is string => p !== undefined));
    }
  }
  if (!acknowledged) throw Error('Missing acknowledged updater history');
  if (firstInstall !== undefined) {
    // Walk backward from the confirmed selection through consecutive successful
    // jobs. The direct transition from the native install may instead have
    // independent live-selection evidence recorded by successor preflight.
    successful.sort((a, b) => b.startedAt - a.startedAt);
    let release = expected?.release;
    for (const [index, record] of successful.entries()) {
      if ((index === 0 && record.job.id !== expected?.jobId) ||
          successful[index + 1]?.startedAt === record.startedAt ||
          (record.successReported !== true && !verifiedFirstInstallSelection(state, record, firstInstall)) || record.target !== release ||
          typeof record.previous !== 'string' || !path.isAbsolute(record.previous) ||
          record.backup !== path.join(state, 'backups', record.job.id)) break;
      if (record.previous === firstInstall.release) return protectedPaths;
      release = record.previous;
    }
    throw Error('Incomplete acknowledged first-install history');
  }
  return protectedPaths;
}

export function snapshotDigest(root: string) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  function visit(relative: string) {
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) {
      hash.update(JSON.stringify([relative, 'directory']));
      for (const name of fs.readdirSync(file).sort()) visit(path.join(relative, name));
    } else if (stat.isSymbolicLink()) {
      hash.update(JSON.stringify([relative, 'link', fs.readlinkSync(file)]));
    } else if (stat.isFile()) {
      const contents = createHash('sha256');
      const fd = fs.openSync(file, 'r');
      try {
        let bytes: number;
        while ((bytes = fs.readSync(fd, buffer)) > 0) contents.update(buffer.subarray(0, bytes));
      } finally { fs.closeSync(fd); }
      hash.update(JSON.stringify([relative, 'file', contents.digest('hex')]));
    } else {
      throw Error('Unsupported snapshot entry');
    }
  }
  visit('');
  return hash.digest('hex');
}

function directoryIdentity(file: string) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (stat?.isDirectory() && stat.ino !== 0n) return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

type StartupStatus = { ready: boolean; lifecycle: string; build?: { mode: string; revision: string; version: string; custom: boolean }; job?: Job };
type NativeFirstInstall = Selection & { started: true; snapshot?: { inode: string; digest: string } };

function completedFirstInstall(state: string, native: NativeFirstInstall | undefined) {
  return !!native && native.started === true && typeof native.release === 'string' && path.isAbsolute(native.release) &&
    Object.keys(native).every(key => ['release', 'started', 'backup', 'snapshot'].includes(key)) &&
    (native.backup === undefined && native.snapshot === undefined ||
      typeof native.backup === 'string' && native.backup === path.join(state, 'backups', path.basename(native.backup)) &&
      /^native-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(path.basename(native.backup)) &&
      /^\d+$/.test(native.snapshot?.inode ?? '') && /^[a-f0-9]{64}$/.test(native.snapshot?.digest ?? ''));
}

function legacyCutover(state: string, j: Journal, selected: string) {
  return j.phase === 'succeeded' && j.opened === true && !j.failure && j.backupIdentity === undefined &&
    j.backupDigest === undefined && /^[a-f0-9]{32}$/.test(j.job?.id ?? '') &&
    Number.isFinite(j.job.createdAt) && Number.isFinite(j.startedAt) && j.job.createdAt <= j.startedAt &&
    j.target === selected && j.previous !== selected && j.backup === path.join(state, 'backups', j.job.id);
}

function verifiedFirstInstallSelection(state: string, record: Journal, native: NativeFirstInstall) {
  return typeof record.target === 'string' && legacyCutover(state, record, record.target) && record.previous === native.release && isDeepStrictEqual(record.firstInstallSelectionVerified, native);
}

const retentionDeferral = 'api-retention-deferral.json';
const noCaptureReceipt = 'The snapshot has no complete capture-time receipt. Recovery assets were kept.';

function sameUpdate(a: Job | undefined, b: Job) {
  return a?.id === b.id && a.createdAt === b.createdAt && isDeepStrictEqual(a.target, b.target);
}

async function legacySnapshotReadable(s: Settings, directory: string, j: Journal) {
  const snapshotFile = (name: string) => {
    const file = path.join(directory, name);
    if (!entry(file)?.isFile()) throw Error('Missing regular snapshot file');
    return file;
  };
  const saved = readJson<{ job?: Job }>(snapshotFile('update-control.json'))?.job;
  if (!saved || !sameUpdate(saved, j.job) || !['draining', 'snapshot'].includes(saved.state) || saved.cancel) return false;

  const identity = fs.readFileSync(snapshotFile('update-instance-id'), 'utf8');
  if (!/^[a-f0-9-]{36}$/i.test(identity) ||
      fs.readFileSync(path.join(s.dataDir, 'update-instance-id'), 'utf8') !== identity) return false;
  const usesFileKey = !['SWITCHBOARD_SECRET_KEY', 'HUB_SECRET_KEY'].some(key => (s.env?.[key] ?? process.env[key]));
  if (usesFileKey) {
    const key = fs.readFileSync(snapshotFile('secret.key'), 'utf8').trim();
    if (!/^[a-f0-9]{64}$/i.test(key) ||
        fs.readFileSync(path.join(s.dataDir, 'secret.key'), 'utf8').trim() !== key) return false;
  }

  // Check a private copy so SQLite can replay the legacy WAL without writing
  // sidecars into the retained snapshot.
  const scratch = fs.mkdtempSync(path.join(s.stateDir, '.legacy-snapshot-check-'));
  try {
    for (const name of ['switchboard.db', 'switchboard.db-wal', 'switchboard.db-journal']) {
      if (name !== 'switchboard.db' && !entry(path.join(directory, name))) continue;
      fs.copyFileSync(snapshotFile(name), path.join(scratch, name));
    }
    const env = { ...process.env, SWITCHBOARD_DATA_DIR: scratch };
    // Use the predecessor's own schema checks and migrations. SQLite page
    // integrity alone accepts databases that application startup cannot read.
    try {
      await exec(runtimeNode(j.previous), ['--input-type=module', '-e',
        "const m = await import('./server/db.ts'); m.initDb(); m.db.close();"],
      { cwd: j.previous, env, timeout: 15_000, maxBuffer: 64 * 1024 });
    } catch { return false; }
    const db = new DatabaseSync(path.join(scratch, 'switchboard.db'), { readOnly: true });
    try {
      const result = db.prepare('PRAGMA integrity_check').all();
      return result.length === 1 && result[0]?.integrity_check === 'ok';
    } finally { db.close(); }
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

export class Controller {
  s: Settings;
  journal?: Journal;
  child?: import('node:child_process').ChildProcess;
  onMessage?: (message: any) => void;
  constructor(s: Settings) { validateSettings(s); this.s = s; this.journal = readJson(path.join(s.stateDir, 'journal.json')); }
  save() {
    atomic(path.join(this.s.stateDir, 'journal.json'), this.journal);
    if (this.journal && ['succeeded', 'rolled-back', 'failed', 'cancelled', 'recovery-required'].includes(this.journal.phase)) {
      const dir = path.join(this.s.stateDir, 'history'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      atomic(path.join(dir, `${this.journal.job.id}.json`), this.journal);
    }
  }
  async pairOwnedChild() {
    const child = this.child; if (!child?.connected) throw Error('Owned server IPC is unavailable');
    const id = -Date.now();
    const result = await new Promise<any>((resolve, reject) => {
      const listener = (m: any) => { if (m?.kind !== 'local-manager' || m.id !== id) return; clearTimeout(timer); child.off('message', listener); m.error ? reject(Error('Local pairing unavailable')) : resolve(m.result); };
      const timer = setTimeout(() => { child.off('message', listener); reject(Error('Local pairing timed out')); }, 3000);
      child.on('message', listener); child.send({ kind: 'local-manager', id, action: 'pair' });
    });
    if (typeof result.token !== 'string' || !result.token.startsWith('swbu_')) throw Error('Invalid pairing response');
    this.s.token = result.token;
  }
  async api(endpoint: string, body?: unknown): Promise<any> {
    const request = () => fetch(`${this.s.appUrl.replace(/\/$/, '')}/api/updater/${endpoint}`, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${this.s.token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(endpoint === 'drain' ? 60_000 : 30_000), redirect: 'error' });
    let r = await request();
    if (r.status === 401 && this.s.mode === 'runtime' && this.child?.connected) { await this.pairOwnedChild(); r = await request(); }
    if (!r.ok) throw Error(`Application updater API returned ${r.status}`);
    return r.json();
  }
  async report(state: string) { if (!this.journal) return; this.journal.phase = state; this.save(); return this.api('report', { id: this.journal.job.id, state, durations: this.journal.durations }); }
  protected desktopRuntime() {
    return this.s.mode === 'runtime' && (process.platform === 'darwin' || process.platform === 'win32');
  }
  private pendingSettingsRetention() {
    return ['runtime-install.json', 'windows-retention.json'].some(name => entry(path.join(this.s.stateDir, name)));
  }
  private pendingDesktopSelection(forSweep = false, verifyLegacy?: (legacy: Journal, native: NativeFirstInstall) => void) {
    if (!this.desktopRuntime()) return false;
    const state = this.s.stateDir;
    if (this.pendingSettingsRetention()) return true;
    const successFile = path.join(state, 'last-success.json');
    const successInfo = entry(successFile);
    if (successInfo && !successInfo.isFile()) return true;
    const confirmed = readJson<Selection & { completedAt?: number }>(successFile);
    const selected = this.current();
    if (confirmed && confirmed.release !== selected) return true;
    const file = path.join(state, 'runtime-retention.json');
    const info = entry(file);
    if (!info) return false;
    if (!info.isFile()) return true;
    const native = readJson<NativeFirstInstall & { conflicts?: unknown[]; sweepVersion?: number }>(file);
    if (!native || native.started !== true || native.conflicts?.length || native.sweepVersion !== undefined) return true;
    const firstInstall = completedFirstInstall(state, native);
    if (!firstInstall) return forSweep || native.release !== selected || (!!native.previous && !confirmed);

    const currentFile = path.join(state, 'current.json');
    if (!entry(currentFile)?.isFile()) return true;
    const current = readJson<Selection>(currentFile);
    if (current?.release !== selected || current.previous !== undefined || current.backup !== undefined) return true;
    if (!confirmed) {
      // A confirmed first install can update. Keep any adoption snapshot
      // intent until the API has acknowledged a replacement rollback pair.
      return forSweep || native.release !== selected;
    }
    if (!confirmed.jobId || !/^[a-zA-Z0-9_-]{1,100}$/.test(confirmed.jobId) ||
        confirmed.backup !== path.join(state, 'backups', confirmed.jobId)) return true;
    try { readRecoveryPaths(state, confirmed, native, verifyLegacy !== undefined); }
    catch {
      if (!verifyLegacy) return true;
      const historyDir = path.join(state, 'history');
      if (!entry(historyDir)?.isDirectory()) return true;
      const file = path.join(historyDir, confirmed.jobId + '.json');
      const legacy = entry(file)?.isFile() ? readJson<Journal>(file) : undefined;
      if (!legacy || legacy.job?.id !== confirmed.jobId || !legacyCutover(state, legacy, selected) ||
          typeof confirmed.completedAt !== 'number' || !Number.isFinite(confirmed.completedAt) || confirmed.completedAt < legacy.startedAt ||
          legacy.previous !== native.release || legacy.previous !== confirmed.previous || legacy.backup !== confirmed.backup) return true;
      // Malformed unresolved history still blocks a new handoff.
      try { readRecoveryPaths(state); } catch { return true; }
      verifyLegacy(legacy, native);
    }
    // A verified replacement may supersede this marker at the sweep boundary.
    // Planning a new update must leave the native recovery references intact.
    if (forSweep) {
      fs.unlinkSync(file);
      syncDirectory(state);
    }
    return false;
  }
  private finishRuntimeUpdate() {
    if (!this.desktopRuntime()) return;
    const j = this.journal!;
    if (!j.successReported) {
      j.successReported = true;
      try { this.save(); }
      catch { j.successReported = false; console.error('Desktop runtime cleanup confirmation could not be recorded.'); return; }
    }
    this.pruneRuntimeArtifacts();
  }
  // Called by the desktop supervisor under its controller lease, after startup.
  pruneRuntimeArtifacts() {
    if (!this.desktopRuntime()) return;
    try { this.removeObsoleteRuntimeArtifacts(); }
    catch { console.error('Desktop runtime cleanup could not finish. It will retry on a later startup or successful upgrade.'); }
  }
  protected runtimeSweep() { return desktopSweep; }
  private removeObsoleteRuntimeArtifacts() {
    const j = this.journal;
    if (j?.phase !== 'succeeded' || !j.successReported || !/^[a-zA-Z0-9_-]{1,100}$/.test(j.job.id)) return;
    const state = this.s.stateDir;
    const sweep = this.runtimeSweep();
    if (!sweep?.listChildren || state === path.parse(state).root || !entry(state)?.isDirectory()) return;
    const successFile = path.join(state, 'last-success.json');
    const currentFile = path.join(state, 'current.json');
    if (![successFile, currentFile].every(file => entry(file)?.isFile())) return;
    const success = readJson<{ jobId: string; previous: string; release: string; backup: string }>(successFile);
    const current = readJson<{ release: string; previous?: string; backup?: string }>(currentFile);
    if (!success || !j.backup || success.jobId !== j.job.id || success.release !== j.target ||
        success.previous !== j.previous || success.backup !== j.backup || current?.release !== success.release ||
        success.backup !== path.join(state, 'backups', j.job.id) ||
        ![success.release, success.previous, success.backup].every(p => path.isAbsolute(p) && entry(p)?.isDirectory()) ||
        !j.backupIdentity || directoryIdentity(success.backup) !== j.backupIdentity ||
        !j.backupDigest || snapshotDigest(success.backup) !== j.backupDigest) return;
    for (const [selected, confirmed] of [[current.previous, success.previous], [current.backup, success.backup]]) {
      if (selected !== undefined && (!selected || !path.isAbsolute(selected) ||
          fs.realpathSync.native(selected) !== fs.realpathSync.native(confirmed!))) return;
    }

    if (!this.validPredecessor(j, success.previous)) return;
    // A native first-install marker may only be retired once the new pair is verified.
    if (this.pendingDesktopSelection(true)) return;

    const protectedPaths = [
      this.s.initialRelease, current.release, current.previous, current.backup, success.previous, success.backup,
      ...readRecoveryPaths(state, success),
    ];
    const file = path.join(state, 'api-retention.json');
    const recordInfo = entry(file);
    if (recordInfo && !recordInfo.isFile()) return;
    const record = readJson<{ version: number; jobId: string; roots: SweepRoots; pending: Artifact[] }>(file);
    if (record && record.version !== 1) return;
    const roots: SweepRoots = record?.jobId === j.job.id ? record.roots : {};
    // Capture each root once per acknowledged update. A retry inventories that
    // same directory again, so new references and replacement children are rechecked.
    for (const folder of sweepFolders) {
      if (Object.hasOwn(roots, folder)) continue;
      const root = path.join(state, folder);
      try {
        const rootInfo = entry(root);
        roots[folder] = sweep.rootIdentity
          ? sweep.rootIdentity(state, folder)
          : rootInfo?.isDirectory() ? sweepIdentity(root) ?? null : null;
        if (rootInfo && roots[folder] === null) console.error('Skipping an unsafe updater sweep root.');
      } catch {
        console.error('Could not inspect an updater sweep root. Cleanup will retry.');
      }
    }
    const { plan, deferred } = planSweep(sweep, state, roots, protectedPaths);
    const deferredWork = record?.jobId === j.job.id
      ? record.pending.filter(artifact => deferred.has(artifact.path.split('/')[0]!)) : [];
    const intent = { version: 1, jobId: j.job.id, roots, pending: [...plan, ...deferredWork] };
    atomic(file, intent);
    const { unfinished } = removeSweep(sweep, state, plan);
    atomic(file, { ...intent, pending: [...unfinished, ...deferredWork] });
    if (!unfinished.length && !deferred.size) fs.rmSync(path.join(state, retentionDeferral), { force: true });
  }
  private validPredecessor(j: Journal, previous: string) {
    const base = path.join(previous, 'build-info.json');
    const revision = j.job.target.baseRevision;
    if (!revision || !entry(base)?.isFile() || !entry(runtimeNode(previous))?.isFile() ||
        !entry(path.join(previous, 'server', 'main.ts'))?.isFile() ||
        !entry(path.join(previous, 'updater', 'desktop.ts'))?.isFile() ||
        readJson<{ revision: string }>(base)?.revision !== revision) return false;
    fs.accessSync(runtimeNode(previous), fs.constants.X_OK);
    if (process.platform !== 'win32') {
      const manifestFile = path.join(previous, 'runtime.json');
      if (!entry(manifestFile)?.isFile()) return false;
      const manifest = readJson<RuntimeManifest>(manifestFile);
      if (!manifest || typeof manifest.version !== 'string' || typeof manifest.sha256 !== 'string') return false;
      validateManifest(manifest, { version: manifest.version, revision });
    }
    return true;
  }
  // The desktop supervisor calls this after its own child is ready, under the
  // controller lease and before polling can modify updater state.
  async reconcileRuntimeStartup(selected: string, status: () => Promise<StartupStatus>) {
    if (!this.desktopRuntime()) return;
    if (this.missingCaptureReceipt()) {
      let reason = noCaptureReceipt;
      if (this.journal!.successReported !== true) {
        try { reason = await this.reconcileLegacySuccess(selected, status); }
        catch { reason = 'Legacy rollback evidence could not be verified or recorded. Recovery assets were kept.'; }
      }
      try {
        const file = path.join(this.s.stateDir, retentionDeferral);
        const id = this.journal!.job?.id;
        const record = { version: 1, jobId: /^[a-zA-Z0-9_-]{1,100}$/.test(id ?? '') ? id : null, reason };
        const info = entry(file);
        if (!info || info.isFile() && fs.readFileSync(file, 'utf8') !== JSON.stringify(record, null, 2)) atomic(file, record);
      } catch {
        console.error('Desktop runtime cleanup deferral could not be recorded. Recovery assets were kept.');
      }
      return;
    }
    this.pruneRuntimeArtifacts();
  }
  private missingCaptureReceipt() {
    const j = this.journal;
    return j?.phase === 'succeeded' && (!j.backupIdentity || !j.backupDigest);
  }
  private validLegacyRuntime(release: string, revision: string, expected?: Target) {
    if (!['bin', 'server', 'updater'].every(name => entry(path.join(release, name))?.isDirectory())) return false;
    const files = ['package.json', 'build-info.json', 'runtime.json', 'server/main.ts', 'updater/desktop.ts']
      .map(name => path.join(release, name)).concat(runtimeNode(release));
    if (!files.every(file => { const info = entry(file); return info?.isFile() && info.size > 0; })) return false;
    const pkg = readJson<{ version: string; managedUpgradeProtocol: number }>(path.join(release, 'package.json'));
    const build = readJson<{ version: string; revision: string }>(path.join(release, 'build-info.json'));
    const manifest = readJson<RuntimeManifest>(path.join(release, 'runtime.json'));
    if (!pkg || typeof pkg.version !== 'string' || pkg.managedUpgradeProtocol !== 1 ||
        build?.version !== pkg.version || build.revision !== revision || !manifest ||
        (expected && (expected.version !== pkg.version || !isDeepStrictEqual(expected.runtime, manifest)))) return false;
    validateManifest(manifest, { version: pkg.version, revision });
    fs.accessSync(runtimeNode(release), fs.constants.X_OK);
    return true;
  }
  private async reconcileLegacySuccess(selected: string, status: () => Promise<StartupStatus>) {
    const j = this.journal!;
    const state = this.s.stateDir;
    const nativeFile = path.join(state, 'runtime-retention.json');
    const nativeInfo = entry(nativeFile);
    const native = nativeInfo?.isFile() ? readJson<NativeFirstInstall>(nativeFile) : undefined;
    if (this.pendingSettingsRetention() || nativeInfo &&
        (!completedFirstInstall(state, native) || native?.release !== j.previous)) {
      return 'A pending or conflicting native transaction owns recovery state.';
    }
    if (j.backupIdentity !== undefined || j.backupDigest !== undefined) return noCaptureReceipt;
    if (!legacyCutover(state, j, selected) || !j.backup) return 'The journal does not identify a completed cutover.';
    assertTarget(j.job.target);

    const journalFile = path.join(state, 'journal.json');
    const currentFile = path.join(state, 'current.json');
    const successFile = path.join(state, 'last-success.json');
    const historyDir = path.join(state, 'history');
    const historyFile = path.join(historyDir, j.job.id + '.json');
    if (!entry(historyDir)?.isDirectory() || ![journalFile, currentFile, successFile, historyFile].every(file => entry(file)?.isFile())) {
      return 'A regular selection, success or history record is missing.';
    }
    const current = readJson<Selection>(currentFile);
    const success = readJson<Selection & { completedAt: number }>(successFile);
    if (!isDeepStrictEqual(readJson<Journal>(journalFile), j) ||
        current?.release !== selected || current.previous !== undefined || current.backup !== undefined ||
        success?.jobId !== j.job.id || success.release !== selected || success.previous !== j.previous ||
        success.backup !== j.backup || !Number.isFinite(success.completedAt) || success.completedAt < j.startedAt) {
      return 'The selection and rollback records disagree.';
    }
    if (![state, path.join(state, 'backups'), selected, j.previous, j.backup].every(p =>
      typeof p === 'string' && path.isAbsolute(p) && entry(p)?.isDirectory())) {
      return 'The active release or rollback pair is missing or unsafe.';
    }
    const target = j.job.target;
    if (fs.realpathSync.native(j.previous) === fs.realpathSync.native(selected) ||
        !target.baseRevision || !this.validLegacyRuntime(j.previous, target.baseRevision)) {
      return 'The predecessor does not match the recorded base revision.';
    }
    if (!this.validLegacyRuntime(selected, target.revision, target)) {
      return 'The selected release does not match the recorded target manifest.';
    }
    const running = await status();
    if (!running.ready || running.lifecycle !== 'open' || running.build?.mode !== 'runtime' ||
        running.build.custom !== false || running.build.version !== target.version ||
        running.build.revision !== target.revision || running.job?.state !== 'succeeded' ||
        !sameUpdate(running.job, j.job)) return 'The running server has not confirmed the legacy job and target build.';

    const history = readJson<Journal>(historyFile);
    const selectionEvidence = history?.firstInstallSelectionVerified;
    const verified = selectionEvidence && native && verifiedFirstInstallSelection(state, history!, native)
      ? { ...j, firstInstallSelectionVerified: selectionEvidence } : j;
    const acknowledged = { ...verified, successReported: true };
    if (!isDeepStrictEqual(history, verified) && !isDeepStrictEqual(history, acknowledged)) {
      return 'The terminal history does not match the journal.';
    }
    readRecoveryPaths(state);
    if (!await legacySnapshotReadable(this.s, j.backup, j)) {
      return 'The retained snapshot could not be tied to the legacy job or read by the predecessor.';
    }
    // Acknowledgement establishes the selection and allows the existing
    // native handoff chain to continue. Shipped legacy records have no
    // capture inventory, so startup cannot attest to missing snapshot files.
    // Leave the native marker and every recovery asset in place.
    atomic(historyFile, acknowledged);
    atomic(journalFile, acknowledged);
    this.journal = acknowledged;
    return noCaptureReceipt;
  }
  async tick() {
    const poll = await this.api('poll', {});
    if (poll.protocol !== 1) throw Error('Incompatible application');
    const job: Job | undefined = poll.job;
    if (!job || job.state === 'cancelled') return;
    const terminal = ['succeeded', 'rolled-back', 'failed', 'cancelled', 'recovery-required'];
    if (this.journal?.job.id === job.id && terminal.includes(this.journal.phase)) {
      // Do not turn a legacy claim into the server evidence needed to verify it.
      if (this.desktopRuntime() && this.missingCaptureReceipt()) return;
      if (job.state !== this.journal.phase) await this.report(this.journal.phase);
      if (this.journal.phase === 'succeeded' && !this.journal.successReported) this.finishRuntimeUpdate();
      return;
    }
    if (terminal.includes(job.state)) return;
    // A queued cancellation needs no deployment access, including on older servers.
    if (job.state === 'queued' && job.cancel) { await this.api('report', { id: job.id, state: 'cancelled' }); return; }
    const failure = readJson<{ jobId: string }>(path.join(this.s.stateDir, 'last-preflight-error.json'));
    if (failure?.jobId === job.id) { await this.api('report', { id: job.id, state: 'failed', reason: 'preflight' }); return; }
    if (job.id !== this.journal?.job.id) await this.execute(job);
  }
  composeArgs(override?: string) { const c = this.s.compose!; return ['compose', '--project-directory', c.directory, '-p', c.project, ...c.files.flatMap(f => ['-f', f]), ...((override ?? (fs.existsSync(path.join(this.s.stateDir, 'active-compose.json')) ? path.join(this.s.stateDir, 'active-compose.json') : undefined)) ? ['-f', override ?? path.join(this.s.stateDir, 'active-compose.json')] : [])]; }
  async compose(args: string[], override?: string) { return command('docker', [...this.composeArgs(override), ...args], this.s.compose!.directory); }
  async composeInfo() {
    if (this.s.compose!.files.some(file => !fs.existsSync(file))) throw Error('Compose configuration is unavailable inside the updater; mount the complete bundle at its configured absolute path');
    const info = JSON.parse(await this.compose(['config', '--format', 'json']));
    const service = info.services?.[this.s.compose!.service];
    if (!service || (service.deploy?.replicas && service.deploy.replicas !== 1) || service.scale > 1) throw Error('Managed Compose requires one service replica');
    const volumes = service.volumes ?? [];
    if (service.entrypoint || service.post_start?.length || service.pre_stop?.length || service.lifecycle) throw Error('Managed Compose requires the standard image entrypoint without lifecycle hooks');
    const standardCommand = ['node', '--disable-warning=ExperimentalWarning', 'server/main.ts'];
    if (service.command && JSON.stringify(service.command) !== JSON.stringify(standardCommand)) throw Error('Adopt the standard image command before managed upgrades');
    if (volumes.some((v: any) => v.target === '/app' || v.target?.startsWith('/app/') || v.target === '/usr/local/bin/docker-entrypoint.sh')) throw Error('Mounts must not replace managed image code or its entrypoint');
    const dataMount = (v: any) => v.target === '/data' && (this.s.compose!.dataVolume
      ? v.type === 'volume' && info.volumes?.[v.source]?.name === this.s.compose!.dataVolume
      : v.type === 'bind' && path.resolve(v.source) === this.s.dataDir);
    if (!volumes.some((v: any) => dataMount(v) && !v.read_only)) throw Error('Compose /data mount does not match the exact configured host path or named volume');
    const offeredPreview = volumes.find((v: any) => v.target === '/activity-previews' && v.type === 'volume' && !v.read_only);
    if (!this.s.compose!.previewVolume && offeredPreview && info.volumes?.[offeredPreview.source]?.name === this.s.compose!.project + '-activity-previews') {
      this.s.compose!.previewVolume = info.volumes[offeredPreview.source].name;
    }
    const previewMount = (v: any) => !!this.s.compose!.previewVolume && v.target === '/activity-previews' && v.type === 'volume' && info.volumes?.[v.source]?.name === this.s.compose!.previewVolume && this.s.compose!.previewVolume !== this.s.compose!.dataVolume && this.s.compose!.previewVolume !== this.s.compose!.stateVolume;
    if (this.s.compose!.previewVolume && (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(this.s.compose!.previewVolume) || !volumes.some((v: any) => previewMount(v) && !v.read_only))) throw Error('Exact isolated preview volume required');
    if (volumes.some((v: any) => !v.read_only && !dataMount(v) && !previewMount(v))) throw Error('All writable persistent mounts must be inside the managed /data mount');
    if (this.s.compose!.previewVolume) {
      const definition = info.volumes?.[offeredPreview?.source];
      if (!definition || definition.driver && definition.driver !== 'local' || Object.keys(definition.driver_opts ?? {}).length) throw Error('Preview isolation requires a default local volume');
      const names = (await command('docker', ['volume', 'ls', '--format', '{{.Name}}'])).split('\n');
      if (!names.includes(this.s.compose!.previewVolume)) await command('docker', ['volume', 'create', this.s.compose!.previewVolume]);
      await verifyComposePreviewBacking(this.s, command);
    }
    if (service.privileged || volumes.some((v: any) => /docker\.sock/.test(v.source ?? '')) || service.use_api_socket) throw Error('Application must not have Docker control access');
    return service;
  }
  override(image: string, gated: boolean, previewEnv: Record<string, string> = {}) {
    const p = path.join(this.s.stateDir, 'active-compose.json');
    atomic(p, { services: { [this.s.compose!.service]: { image, pull_policy: 'never', environment: { ...(readJson<any>(p)?.services?.[this.s.compose!.service]?.environment ?? {}), SWITCHBOARD_START_GATED: gated ? '1' : '0', SWITCHBOARD_INSTALL_MODE: 'compose', SWITCHBOARD_DATA_DIR: '/data', ...previewEnv } } } });
    return p;
  }
  current(): string { return readJson<{ release: string }>(path.join(this.s.stateDir, 'current.json'))?.release ?? this.s.initialRelease!; }
  async identifyCurrent() {
    if (this.s.mode !== 'compose') return this.current();
    await this.composeInfo();
    const ids = (await this.compose(['ps', '-q', this.s.compose!.service])).split(/\s+/).filter(Boolean);
    if (ids.length !== 1) throw Error('Start exactly one configured Compose service before enrollment');
    const rows = JSON.parse(await command('docker', ['inspect', ids[0]]));
    const image = rows[0].Image;
    if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw Error('Cannot pin previous image');
    return image;
  }
  async prepare(t: Target) {
    assertTarget(t);
    const release = path.join(this.s.stateDir, 'releases', t.revision);
    if (this.s.mode === 'compose' && !this.s.compose?.sourceBuild) {
      if (!t.image) throw Error('No published immutable image is ready');
      await command('docker', ['pull', t.image]); await this.verifyImage(t.image, t); return t.image;
    }
    if (this.s.mode === 'runtime') return prepareRuntime(t, this.s.stateDir);
    fs.mkdirSync(path.dirname(release), { recursive: true, mode: 0o700 });
    // Incomplete preparations are disposable. Never modify the operator checkout.
    if (!fs.existsSync(path.join(release, '.prepared'))) {
      fs.rmSync(release, { recursive: true, force: true });
      await command('git', ['clone', '--no-checkout', '--filter=blob:none', UPSTREAM, release]);
      await command('git', ['checkout', '--detach', t.revision], release);
      if (await command('git', ['rev-parse', 'HEAD'], release) !== t.revision) throw Error('Source revision mismatch');
      const pkg = JSON.parse(fs.readFileSync(path.join(release, 'package.json'), 'utf8'));
      if (pkg.managedUpgradeProtocol !== 1) throw Error('Target does not implement managed startup');
      const version = pkg.version;
      if (version !== t.version) throw Error('Source version mismatch');
      atomic(path.join(release, 'build-info.json'), { version, revision: t.revision });
      if (this.s.mode === 'checkout') {
        await command('npm', ['ci'], release); await command('npm', ['ci', '--prefix', 'web'], release); await command('npm', ['run', 'build', '--prefix', 'web'], release);
      } else await command('docker', ['build', '--build-arg', `SWITCHBOARD_REVISION=${t.revision}`, '--tag', `switchboard-managed:${t.revision}`, release]);
      fs.writeFileSync(path.join(release, '.prepared'), '', { mode: 0o600 });
    }
    if (this.s.mode === 'checkout') return release;
    const rows = JSON.parse(await command('docker', ['image', 'inspect', `switchboard-managed:${t.revision}`])); await this.verifyImage(rows[0].Id, t); return rows[0].Id as string;
  }
  async verifyImage(image: string, t: Target) {
    const script = "const fs=require('fs');const p=JSON.parse(fs.readFileSync('package.json'));const b=JSON.parse(fs.readFileSync('build-info.json'));if(p.managedUpgradeProtocol!==1||b.revision!==process.argv[1]||b.version!==process.argv[2])process.exit(1)";
    await command('docker', ['run', '--rm', '--network=none', '--entrypoint', 'node', image, '-e', script, t.revision, t.version]);
  }
  async rehearse(target: string) {
    const dir = path.join(this.s.stateDir, 'rehearsal'); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { mode: 0o700 });
    if (this.s.mode === 'compose') await this.dataHelper('rehearse', dir, this.journal!.previous);
    else {
      const db = new DatabaseSync(path.join(this.s.dataDir, 'switchboard.db'), { readOnly: true });
      try { await backup(db, path.join(dir, 'switchboard.db')); } finally { db.close(); }
    }
    // Only migrations run: no main.ts, extension loading, networking or credential decryption.
    const script = "import('./server/db.ts').then(m=>{m.initDb();m.db.close()})";
    try {
      if (this.s.mode !== 'compose') await command(this.s.mode === 'runtime' ? runtimeNode(target) : process.execPath, ['--input-type=module', '-e', script], target, { ...process.env, SWITCHBOARD_DATA_DIR: dir });
      else await command('docker', ['run', '--rm', '--network=none', '--entrypoint', 'node', '--mount', this.s.compose?.stateVolume ? `type=volume,src=${this.s.compose.stateVolume},dst=/managed-state` : `type=bind,src=${fs.realpathSync(dir)},dst=/rehearsal`, '-e', this.s.compose?.stateVolume ? 'SWITCHBOARD_DATA_DIR=/managed-state/rehearsal' : 'SWITCHBOARD_DATA_DIR=/rehearsal', target, '--input-type=module', '-e', script]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  async stop() {
    if (this.s.mode === 'compose') {
      const override = fs.existsSync(path.join(this.s.stateDir, 'active-compose.json')) ? path.join(this.s.stateDir, 'active-compose.json') : undefined;
      await this.compose(['stop', '-t', '45', this.s.compose!.service], override);
      const ids = await this.compose(['ps', '--status', 'running', '-q', this.s.compose!.service], override); if (ids) throw Error('Old service is still running');
    } else {
      const child = readJson<{ pid: number; started?: string }>(path.join(this.s.stateDir, 'child.json'));
      let lock = readJson<{ host: string; pid: number }>(path.join(this.s.dataDir, '.server-lock'));
      if (!lock && this.childAlive()) {
        const until = Date.now() + 2000;
        while (!lock && Date.now() < until) { await new Promise(r => setTimeout(r, 100)); lock = readJson(path.join(this.s.dataDir, '.server-lock')); }
        if (!lock && this.childAlive()) throw Error('Managed child is alive without a data lock; refusing backup or concurrent start');
      }
      if (lock && !this.childAlive()) {
        let alive = true; try { process.kill(lock.pid, 0); } catch (e: any) { if (e.code === 'ESRCH') alive = false; else throw e; }
        if (!alive && lock.host === os.hostname()) { fs.rmSync(path.join(this.s.dataDir, '.server-lock'), { force: true }); lock = undefined; }
      }
      if (lock && process.platform === 'win32') {
        const owned = this.child;
        if (!owned?.connected || owned.pid !== lock.pid || owned.exitCode !== null) throw Error('Stop the unmanaged server manually before adoption');
        const exited = new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => { owned.off('exit', done); reject(Error('Server did not stop; refusing backup')); }, 45000);
          const done = () => { clearTimeout(timeout); resolve(); };
          owned.once('exit', done);
        });
        owned.send({ kind: 'local-manager-shutdown' });
        await exited;
        lock = undefined;
      }
      if (lock) {
        if (lock.host !== os.hostname() || !Number.isSafeInteger(lock.pid) || lock.pid < 2) throw Error('Cannot stop a foreign instance');
        // Only the managed launcher's own child may be stopped.
        if (child?.pid !== lock.pid) throw Error('Stop the unmanaged server manually before adoption');
        if (this.childAlive()) {
          const started = await command('ps', ['-p', String(lock.pid), '-o', 'lstart=']);
          if (!child?.started || started !== child.started) throw Error('Managed process identity is uncertain; refusing to signal it');
        }
        try { process.kill(lock.pid, 'SIGTERM'); } catch (e: any) { if (e.code !== 'ESRCH') throw e; }
        const end = Date.now() + 45_000;
        while (Date.now() < end) { try { process.kill(lock.pid, 0); } catch (e: any) { if (e.code === 'ESRCH') break; throw e; } await new Promise(r => setTimeout(r, 100)); }
        try { process.kill(lock.pid, 0); throw Error('Server did not stop; refusing backup or concurrent start'); } catch (e: any) { if (e.code !== 'ESRCH') throw e; }
      }
    }
    if (this.s.mode === 'compose') await this.dataHelper('unlock', this.s.stateDir, this.journal?.previous ?? await this.identifyStoppedImage());
    else fs.rmSync(path.join(this.s.dataDir, '.server-lock'), { force: true });
  }
  async identifyStoppedImage() {
    const ids = await this.compose(['ps', '-a', '-q', this.s.compose!.service]);
    const rows = JSON.parse(await command('docker', ['inspect', ids])); return rows[0].Image as string;
  }
  childAlive() {
    const child = readJson<{ pid: number }>(path.join(this.s.stateDir, 'child.json'));
    if (!child) return false;
    try { process.kill(child.pid, 0); return true; } catch (e: any) { if (e.code === 'ESRCH') return false; throw e; }
  }
  previewRoot() { return this.s.mode === 'runtime' ? localPreviewRoot(this.s.stateDir) : this.s.stateDir + '.activity-previews'; }
  previewExclusions(release = this.current()) {
    return [this.s.dataDir, this.s.stateDir, this.s.initialRelease!, release, this.current()];
  }
  async invalidateOutputs(restoreImage?: string, excluded = this.previewExclusions()) {
    await retirePreviewStores(this.s, this.s.mode === 'compose' ? restoreImage ?? this.journal?.previous ?? await this.identifyStoppedImage() : undefined,
      this.s.mode === 'compose' ? ['/data', '/state', '/app'] : excluded, command, atomic);
  }
  assertUngatedStartAllowed() {
    if (this.journal && !['succeeded', 'rolled-back', 'failed', 'cancelled'].includes(this.journal.phase)) throw Error('Journal recovery is required before opening the application');
  }
  /** Caller holds the controller lease; the wrapper must never start the app before this decision. */
  async activateCompose() {
    if (this.s.mode !== 'compose') throw Error('Compose activation required');
    if (this.journal?.phase === 'recovery-required') {
      await this.stop();
      throw Error('Owner recovery is required; the application remains stopped');
    }
    if (this.journal && !['succeeded', 'rolled-back', 'failed', 'cancelled'].includes(this.journal.phase)) {
      if (this.journal.opened) await this.stop();
      await this.recover();
      if (this.journal.phase === 'recovery-required') {
        await this.stop();
        throw Error('Owner recovery is required; the application remains stopped');
      }
      if (this.journal.phase === 'rolled-back') return;
    }
    this.assertUngatedStartAllowed();
    await this.compose(['stop', '-t', '45', this.s.compose!.service]);
    const source = this.s.compose!.sourceBuild && !fs.existsSync(path.join(this.s.stateDir, 'active-compose.json'))
      ? path.join(this.s.compose!.directory, 'compose.source.yaml') : undefined;
    // Create volumes/containers without executing application code, including on first install.
    await this.compose(['create', '--no-build', this.s.compose!.service], source);
    await this.composeInfo();
    const image = await this.identifyStoppedImage();
    await this.stop();
    await this.start(image, false);
  }
  async start(release: string, gated = true) {
    if (!gated) this.assertUngatedStartAllowed();
    if (this.s.mode === 'compose') {
      await this.composeInfo();
      let previewEnv: Record<string, string>;
      try { previewEnv = await provisionPreviews(this.s, release, ['/data', '/state', '/app'], command, atomic); }
      catch (error) { if (error instanceof PreviewStoreSwitchError) throw error; previewEnv = boundPreviewEnvironment(this.s, ['/data', '/state', '/app']); }
      if (!this.s.compose!.previewVolume && hasRetiredPreviewStores(this.s)) {
        // The writer is stopped and every recorded store has acknowledged physical deletion.
        if (await this.compose(['ps', '--status', 'running', '-q', this.s.compose!.service])) throw Error('Stop the writer before acknowledging retired preview metadata');
        await this.dataHelper('retired-outputs', this.s.stateDir, release);
      }
      await this.compose(['up', '-d', '--no-deps', '--no-build', '--pull', 'never', this.s.compose!.service], this.override(release, gated, { SWITCHBOARD_ACTIVITY_PREVIEW_RESTORE_SAFE: '0', ...previewEnv }));
    }
    else {
      if (fs.existsSync(path.join(this.s.dataDir, '.server-lock'))) throw Error('Server lock is still held');
      if (this.s.mode === 'runtime') await assertListenAvailable(this.s.env.SWITCHBOARD_HOST ?? '127.0.0.1', Number(this.s.env.SWITCHBOARD_PORT ?? (new URL(this.s.appUrl).port || 8770)));
      const env = { ...process.env, ...this.s.env };
      for (const key of Object.keys(env)) {
        if (/^(SWITCHBOARD|HUB)_ACTIVITY_PREVIEW_/i.test(key)) delete env[key];
      }
      const excluded = this.previewExclusions(release);
      let previewEnv: Record<string, string> = { SWITCHBOARD_ACTIVITY_PREVIEW_RESTORE_SAFE: '0' };
      if (this.s.mode === 'checkout') {
        try { previewEnv = { ...previewEnv, ...await provisionPreviews(this.s, release, excluded, command, atomic) }; }
        catch { previewEnv = boundPreviewEnvironment(this.s, excluded); }
      } else {
        const supportsPreviews = this.s.runtimePreviewLifecycle === true
          && ['darwin', 'win32'].includes(process.platform) && runtimeSupportsPreviews(release);
        if (supportsPreviews) {
          try { previewEnv = { ...previewEnv, ...await provisionPreviews(this.s, release, excluded, command, atomic) }; }
          catch (error) {
            if (error instanceof PreviewStoreSwitchError || hasLivePreviewStores(this.s)) throw error;
          }
        } else if (hasLivePreviewStores(this.s)) {
          // The current supervisor is still capable of retiring the store before
          // an older release can be selected and run with an older supervisor.
          await this.invalidateOutputs(undefined, excluded);
        }
      }
      const child = spawn(this.s.mode === 'runtime' ? runtimeNode(release) : process.execPath, ['--disable-warning=ExperimentalWarning', 'server/main.ts'], { cwd: release, env: { ...env, ...previewEnv, SWITCHBOARD_DATA_DIR: this.s.dataDir, SWITCHBOARD_START_GATED: gated ? '1' : '0', SWITCHBOARD_INSTALL_MODE: this.s.mode }, detached: this.s.mode !== 'runtime', stdio: this.s.mode === 'runtime' ? ['ignore', 'ignore', 'ignore', 'ipc'] : 'ignore' });
      this.child = child; child.on('message', message => this.onMessage?.(message));
      await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
      atomic(path.join(this.s.stateDir, 'child.json'), { pid: child.pid }); child.unref();
      const started = process.platform === 'win32' ? undefined : await command('ps', ['-p', String(child.pid), '-o', 'lstart=']);
      atomic(path.join(this.s.stateDir, 'child.json'), { pid: child.pid, started });
    }
  }
  async ready(revision?: string) {
    const end = Date.now() + 90_000;
    while (Date.now() < end) {
      try { const r = await this.api('ready'); if (r.ready && (!revision || r.build.revision === revision)) return r; } catch { /* startup in progress */ }
      await new Promise(r => setTimeout(r, 500));
    }
    throw Error('Server failed readiness before opening');
  }
  async dataHelper(operation: 'rehearse' | 'snapshot' | 'restore' | 'unlock' | 'identity' | 'retired-outputs', directory: string, image: string) {
    if (!/^sha256:[a-f0-9]{64}$/.test(image) && !/^ghcr\.io\/tader\/switchboard@sha256:[a-f0-9]{64}$/.test(image)) throw Error('Helper requires a fixed immutable image');
    // Fixed code, paths and operations. No application env, networking, shell or Docker socket.
    const script = `
      const fs=require('node:fs'),path=require('node:path');
      const [op,uid,gid,transfer]=process.argv.slice(1);
      const check=(dir)=>{for(const e of fs.readdirSync(dir,{withFileTypes:true})){const p=path.join(dir,e.name);if(e.isSymbolicLink()&&/^Singleton/.test(e.name))continue;if(e.isSymbolicLink()){const r=fs.realpathSync(p);if(!r.startsWith('/managed-data/'))throw Error('External persistent link');}else if(e.isDirectory())check(p);}};
      const copy=(src,dst)=>{
        const st=fs.lstatSync(src);if(/^Singleton/.test(path.basename(src)))return;
        if(st.isSymbolicLink()){fs.symlinkSync(fs.readlinkSync(src),dst);return;}
        if(st.isDirectory()){fs.mkdirSync(dst,{recursive:true,mode:448});for(const n of fs.readdirSync(src))copy(path.join(src,n),path.join(dst,n));return;}
        if(!st.isFile())throw Error('Unsupported persistent entry');
        const input=fs.openSync(src,'r'),output=fs.openSync(dst,'w',384|(st.mode&64));
        try{const b=Buffer.alloc(1048576);let count;while((count=fs.readSync(input,b,0,b.length,null))>0){let offset=0;while(offset<count)offset+=fs.writeSync(output,b,offset,count-offset);}fs.fsyncSync(output);}finally{fs.closeSync(input);fs.closeSync(output);}
        fs.utimesSync(dst,st.atime,st.mtime);
      };
      const own=(p)=>{if(fs.lstatSync(p).isSymbolicLink())return;fs.chownSync(p,+uid,+gid);if(fs.statSync(p).isDirectory()){fs.chmodSync(p,448);for(const n of fs.readdirSync(p))own(path.join(p,n));}else fs.chmodSync(p,384|(fs.statSync(p).mode&64));};
      (async()=>{
        if(op==='identity')console.log(fs.readFileSync('/managed-data/update-instance-id','utf8'));
        if(op==='retired-outputs'&&fs.existsSync('/managed-data/switchboard.db')){const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('/managed-data/switchboard.db');try{if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='audit_outputs'").get()){db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE; UPDATE audit_log SET output_state='expired' WHERE id IN (SELECT audit_id FROM audit_outputs); DELETE FROM audit_outputs; DELETE FROM audit_output_unlinks; COMMIT;");}}finally{db.close();}}
        if(op==='unlock')fs.rmSync('/managed-data/.server-lock',{force:true});
        const backedUp=n=>n!=='isolated-private'&&n!=='isolated-cache';
        if(op==='snapshot'){check('/managed-data');for(const n of fs.readdirSync('/managed-data'))if(backedUp(n))copy('/managed-data/'+n,'/transfer/'+n);own('/transfer');}
        if(op==='restore'){for(const n of fs.readdirSync('/managed-data'))if(n!=='isolated-private')fs.rmSync('/managed-data/'+n,{recursive:true,force:true});for(const n of fs.readdirSync('/transfer'))if(backedUp(n))copy('/transfer/'+n,'/managed-data/'+n);fs.rmSync('/managed-data/.server-lock',{force:true});const p='/managed-data/update-control.json';if(fs.existsSync(p)){const s=JSON.parse(fs.readFileSync(p));if(s.job)s.job.state='rolled-back';fs.writeFileSync(p,JSON.stringify(s),{mode:384});}}
        if(op==='rehearse'){const {DatabaseSync,backup}=require('node:sqlite');const db=new DatabaseSync('/managed-data/switchboard.db',{readOnly:true});try{await backup(db,'/transfer/switchboard.db');}finally{db.close();}own('/transfer');}
      })().catch(error=>{console.error('Data helper failed',error.code??'unknown',error.syscall??'unknown');process.exit(1);});`;
    const stateVolume = this.s.compose!.stateVolume;
    const relative = path.relative(this.s.stateDir, directory);
    if (stateVolume && (relative.startsWith('..') || path.isAbsolute(relative))) throw Error('Transfer must be inside updater state');
    const helperScript = script.replaceAll("'/transfer/'", "(transfer+'/')").replaceAll("'/transfer/switchboard.db'", "(transfer+'/switchboard.db')").replaceAll("'/transfer'", 'transfer');
    return command('docker', ['run', '--rm', '--network=none', '--read-only', '--user', '0:0', '--entrypoint', 'node', '--mount', `type=${this.s.compose!.dataVolume ? 'volume' : 'bind'},src=${this.s.compose!.dataVolume ?? fs.realpathSync(this.s.dataDir)},dst=/managed-data${['snapshot', 'rehearse', 'identity'].includes(operation) ? ',readonly' : ''}`, '--mount', stateVolume ? `type=volume,src=${stateVolume},dst=/state${operation === 'restore' ? ',readonly' : ''}` : `type=bind,src=${fs.realpathSync(directory)},dst=/transfer${operation === 'restore' ? ',readonly' : ''}`, image, '-e', helperScript, operation, String(process.getuid?.() ?? 0), String(process.getgid?.() ?? 0), stateVolume ? path.posix.join('/state', relative) : '/transfer']);
  }
  async snapshot() {
    if (this.s.mode !== 'compose') assertNoExternalData(this.s.dataDir);
    const dir = path.join(this.s.stateDir, 'backups', this.journal!.job.id); fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
    fs.rmSync(dir, { recursive: true, force: true }); if (this.s.mode === 'compose') { fs.mkdirSync(dir, { mode: 0o700 }); await this.dataHelper('snapshot', dir, this.journal!.previous); }
    else fs.cpSync(this.s.dataDir, dir, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, filter: p => !(path.dirname(p) === this.s.dataDir && ['isolated-private','isolated-cache'].includes(path.basename(p))) && !/^Singleton/.test(path.basename(p)) && !(path.dirname(p) === this.s.dataDir && /^\.server-lease\.db(?:-|$)/.test(path.basename(p))) });
    // Restrict every backup entry, even if original data had permissive modes.
    const restrict = (p: string) => { const st = fs.lstatSync(p); if (st.isSymbolicLink()) return; fs.chmodSync(p, st.isDirectory() ? 0o700 : 0o600 | (st.mode & 0o100)); if (st.isDirectory()) for (const name of fs.readdirSync(p)) restrict(path.join(p, name)); }; restrict(dir);
    fs.rmSync(path.join(dir, '.server-lock'), { force: true });
    const sync = (p: string) => { const st = fs.lstatSync(p); if (st.isSymbolicLink()) return; if (st.isDirectory()) for (const n of fs.readdirSync(p)) sync(path.join(p, n)); if (process.platform === 'win32' && st.isDirectory()) return; const fd = fs.openSync(p, process.platform === 'win32' ? 'r+' : 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }; sync(dir);
    const j = this.journal!;
    j.backup = dir;
    if (this.desktopRuntime()) {
      try {
        syncDirectory(path.dirname(dir));
        j.backupIdentity = directoryIdentity(dir);
        j.backupDigest = snapshotDigest(dir);
      } catch { console.error('Desktop runtime snapshot could not be verified for retention. Older artifacts will be kept.'); }
    }
    this.save();
  }
  async rollback() {
    const j = this.journal!;
    if (j.opened) { await this.report('recovery-required').catch(() => {}); return; }
    try {
      await this.stop();
      if (j.backup) {
        await this.invalidateOutputs();
        // Copy before replacing data; preserve failed candidate data for explicit recovery.
        const failed = path.join(this.s.stateDir, `failed-data-${j.job.id}`);
        if (this.s.mode === 'compose') {
          if (!fs.existsSync(failed)) { fs.mkdirSync(failed, { mode: 0o700 }); await this.dataHelper('snapshot', failed, j.previous); }
          await this.dataHelper('restore', j.backup, j.previous);
        } else {
          const restore = path.join(this.s.stateDir, 'restore'); fs.rmSync(restore, { recursive: true, force: true }); fs.cpSync(j.backup, restore, { recursive: true, verbatimSymlinks: true });
          const excluded = ['isolated-private','isolated-cache'];
          if (fs.existsSync(this.s.dataDir)) {
            if (!fs.existsSync(failed)) fs.cpSync(this.s.dataDir, failed, { recursive: true, verbatimSymlinks: true,
              filter: p => path.dirname(p) !== this.s.dataDir || !excluded.includes(path.basename(p)) });
            for (const name of fs.readdirSync(this.s.dataDir)) {
              if (name !== 'isolated-private') fs.rmSync(path.join(this.s.dataDir,name), {recursive:true,force:true});
            }
          }
          fs.cpSync(restore, this.s.dataDir, { recursive: true, verbatimSymlinks: true,
            filter: p => path.dirname(p) !== restore || !excluded.includes(path.basename(p)) }); fs.rmSync(restore, { recursive: true });
        }
      }
      await this.start(j.previous); await this.ready();
      // Rollback startup also crosses an external-side-effect boundary.
      j.opened = true; this.save(); await this.api('open', {});
      if (this.s.mode === 'compose') this.override(j.previous, false);
      // A pre-open failure leaves any native Settings rollback metadata valid.
      if (!this.desktopRuntime() || this.current() !== j.previous) {
        atomic(path.join(this.s.stateDir, 'current.json'), { release: j.previous });
      }
      j.durations.total = Date.now() - j.startedAt; if (j.outageAt) j.durations.outage = Date.now() - j.outageAt;
      await this.report('rolled-back');
    } catch (error) { j.failure = { phase: 'rollback', reason: error instanceof Error ? error.message.slice(0, 500) : 'Rollback failed' }; this.save(); await this.report('recovery-required').catch(() => {}); }
  }
  async verifyInstance(previous?: string) {
    const poll = await this.api('poll', {});
    const expected = this.s.mode === 'compose'
      ? await this.dataHelper('identity', this.s.stateDir, previous ?? await this.identifyCurrent())
      : fs.readFileSync(path.join(this.s.dataDir, 'update-instance-id'), 'utf8').trim();
    if (poll.protocol !== 1 || poll.instance !== this.s.instance || poll.dataIdentity !== expected || poll.build?.mode !== this.s.mode) throw Error('Configured data directory, deployment mode or instance does not match the enrolled application');
    return poll;
  }
  async execute(job: Job) {
    let handoff: { legacy: Journal; native: NativeFirstInstall } | undefined;
    if (this.pendingDesktopSelection(false, (legacy, native) => { handoff = { legacy, native }; })) return;
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(job.id)) throw Error('Invalid job identity');
    assertTarget(job.target);
    if (this.journal?.phase === 'recovery-required') throw Error('Owner recovery is required');
    if (this.journal && !['succeeded', 'rolled-back', 'failed', 'cancelled', 'recovery-required'].includes(this.journal.phase)) throw Error('Recover the pending journal first');
    let previous: string;
    try {
      previous = await this.identifyCurrent();
      const poll = await this.verifyInstance(previous);
      if (handoff) {
        const { legacy, native } = handoff;
        const target = legacy.job.target;
        if (!this.child?.connected || previous !== legacy.target || poll.lifecycle !== 'open' ||
            poll.build.custom !== false || poll.build.revision !== target.revision || poll.build.version !== target.version ||
            job.target.baseRevision !== target.revision || poll.job?.state !== 'queued' || !sameUpdate(poll.job, job) ||
            !this.validLegacyRuntime(previous, target.revision, target)) return;
        // This records only which selection the successor verified. The
        // legacy rollback pair stays unverified and the native marker stays
        // in place until the successor commits a verified replacement.
        if (!verifiedFirstInstallSelection(this.s.stateDir, legacy, native)) {
          atomic(path.join(this.s.stateDir, 'history', legacy.job.id + '.json'),
            { ...legacy, firstInstallSelectionVerified: native });
        }
        if (this.pendingDesktopSelection()) return;
      }
    } catch (error) {
      // No application change has happened. Persist the failure before reporting so
      // an API outage cannot cause repeated preflight attempts for the same job.
      atomic(path.join(this.s.stateDir, 'last-preflight-error.json'), { jobId: job.id, at: Date.now(), reason: error instanceof Error ? error.message.slice(0, 500) : 'Preflight failed' });
      console.error('Updater preflight failed; the server was left running. Inspect last-preflight-error.json in the owner-only updater state directory.');
      await this.api('report', { id: job.id, state: 'failed', reason: 'preflight' });
      return;
    }
    this.journal = { job, previous, phase: 'preparing', startedAt: Date.now(), durations: {} }; this.save();
    let cutover = false;
    try {
      const preparation = await this.report('preparing');
      if (preparation?.cancel) { await this.report('cancelled'); return; }
      const start = Date.now(); this.journal.target = await this.prepare(job.target); this.save();
      await this.rehearse(this.journal.target); this.journal.durations.preparation = Date.now() - start;
      const poll = await this.api('poll', {}); if (poll.build?.revision !== job.target.baseRevision || poll.build.custom) throw Error('Running build changed during preparation'); if (poll.job?.id !== job.id) throw Error('Job changed');
      if (poll.job.cancel) { await this.report('cancelled'); return; }
      this.journal.outageAt = Date.now(); const claim = await this.report('draining'); if (claim?.cancel) { await this.report('cancelled'); return; } cutover = true;
      await this.api('drain', {}); await this.stop(); await this.report('snapshot').catch(() => {});
      const snapshotAt = Date.now(); await this.snapshot(); this.journal.durations.backup = Date.now() - snapshotAt;
      this.journal.phase = 'starting'; this.save();
      await this.start(this.journal.target); await this.ready(job.target.revision);
      // Persist BEFORE asking the candidate to load extensions or accept requests.
      this.journal.opened = true; this.journal.phase = 'opening'; this.save();
      await this.api('report', { id: job.id, state: 'opening' }); await this.api('open', {});
      if (this.s.mode === 'compose') this.override(this.journal.target, false);
      atomic(path.join(this.s.stateDir, 'current.json'), { release: this.journal.target });
      this.journal.durations.outage = Date.now() - this.journal.outageAt;
      this.journal.durations.total = Date.now() - this.journal.startedAt;
      atomic(path.join(this.s.stateDir, 'last-success.json'), { jobId: job.id, previous: this.journal.previous, release: this.journal.target, backup: this.journal.backup, durations: this.journal.durations, completedAt: Date.now() });
      await this.report('succeeded');
    } catch (error) {
      this.journal.failure = { phase: this.journal.phase, reason: error instanceof Error ? error.message.slice(0, 500) : 'Controller operation failed' }; this.save();
      if (cutover || this.journal.opened) await this.rollback(); else await this.report('failed').catch(() => {});
      return;
    }
    this.finishRuntimeUpdate();
  }
  async recover() {
    const j = this.journal; if (!j || ['succeeded', 'rolled-back', 'failed', 'cancelled', 'recovery-required'].includes(j.phase)) return;
    if (j.opened) { j.phase = 'recovery-required'; this.save(); await this.report('recovery-required').catch(() => {}); return; }
    if (j.phase === 'draining') {
      try { const poll = await this.api('poll', {}); if (poll.job?.id === j.job.id && ['preparing', 'queued'].includes(poll.job.state)) { await this.report(poll.job.cancel ? 'cancelled' : 'failed'); return; } } catch { /* A stopped application needs pre-open recovery. */ }
    }
    if (j.phase === 'preparing') { await this.report('failed').catch(() => {}); return; }
    await this.rollback();
  }
}
