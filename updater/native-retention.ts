import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { atomic, readJson, snapshotDigest, type Journal, type Settings } from './engine.ts';

type Rollback = { release: string; previous?: string; backup?: string; jobId?: string };
type Receipt = { inode: string; digest: string };
type Retention = Rollback & {
  started: boolean;
  coreJob?: string;
  snapshot?: Receipt;
  baseline?: Rollback;
  conflicts?: Rollback[];
  sweepVersion?: number;
  sweepRoots?: Record<string, string>;
  sweep?: { path: string; identity: string; rootIdentity: string }[];
};

const terminal = new Set(['succeeded', 'rolled-back', 'failed', 'cancelled']);
function stat(file: string) { return fs.lstatSync(file, { throwIfNoEntry: false }); }
function inode(file: string) {
  const entry = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return entry?.isDirectory() ? String(entry.ino) : undefined;
}
function sameRecord(left?: Rollback, right?: Rollback) {
  if (!left || !right) return left === right;
  return left.release === right.release && left.previous === right.previous
    && left.backup === right.backup && left.jobId === right.jobId;
}

function readRecoveryPaths(state: string) {
  const history = path.join(state, 'history');
  const directory = stat(history);
  if (!directory) return [];
  if (!directory.isDirectory()) throw Error('Invalid updater history directory');
  const protectedPaths: string[] = [];
  for (const name of fs.readdirSync(history)) {
    if (!/^[a-zA-Z0-9_-]{1,100}[.]json$/.test(name)) continue;
    const file = path.join(history, name);
    const record = stat(file)?.isFile() ? readJson<Journal>(file) : undefined;
    if (!record || typeof record.phase !== 'string' || name !== record.job?.id + '.json') throw Error('Invalid updater history record');
    if (!terminal.has(record.phase)) {
      const refs = [record.previous, record.target, record.backup];
      if (record.previous === undefined || refs.some(p => p !== undefined &&
          (typeof p !== 'string' || !path.isAbsolute(p) || p.includes('\0')))) {
        throw Error('Invalid unresolved updater reference');
      }
      protectedPaths.push(...refs.filter((p): p is string => p !== undefined));
    }
  }
  return protectedPaths;
}

export function sweepIdentity(file: string) {
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info) return undefined;
  return `${info.dev}:${info.ino}:${info.birthtimeNs / 1_000_000_000n}:${info.birthtimeNs % 1_000_000_000n}`;
}

type Sweep = {
  removeChild(state: string, root: string, entry: string, rootIdentity: string, identity: string): number;
  listChildren(state: string, root: string, rootIdentity: string): {
    caseSensitive: boolean; entries: { name: string; identity: string }[];
  } | null;
};
const sweep = (() => {
  if (process.platform !== 'darwin') return undefined;
  try { return createRequire(import.meta.url)('./native-sweep.node') as Sweep; }
  catch { return undefined; }
})();
export const nativeRetentionVersion = sweep?.listChildren ? 3 : 0;

function pathKey(file: string) { return path.resolve(file).normalize('NFC'); }

function pathKeys(file: string) {
  const absolute = path.resolve(file);
  const keys = [absolute, ...(fs.existsSync(file) ? [fs.realpathSync(file)] : [])];
  let parent: string = path.sep, parts = absolute.split(path.sep).filter(Boolean), hops = 0;
  while (parts.length && hops < 40) {
    const name = parts.shift()!;
    if (name === '.') continue;
    if (name === '..') { parent = path.dirname(parent); continue; }
    const next = path.join(parent, name);
    if (stat(next)?.isSymbolicLink()) {
      keys.push(next);
      const link = fs.readlinkSync(next);
      if (path.isAbsolute(link)) parent = path.sep;
      parts = [...link.split(path.sep).filter(Boolean), ...parts];
      hops++;
    } else { parent = next; }
  }
  return keys.map(pathKey);
}

// Called after readiness and bootstrap while the desktop supervisor owns the
// controller lease. The running server owns the separate server lease.
export function finishNativeRetention(s: Settings, current: string, journal?: Journal,
  remove?: (target: string) => void) {
  if (!sweep?.listChildren) return;
  const state = s.stateDir;
  if (path.resolve(state) === path.parse(state).root || !stat(state)?.isDirectory()) return;
  const file = path.join(state, 'runtime-retention.json');
  if (!stat(file)?.isFile() || stat(path.join(state, 'runtime-install.json'))) return;
  const retention = readJson<Retention>(file);
  if (!retention || retention.release !== current || (retention.sweepVersion !== undefined && ![2, 3].includes(retention.sweepVersion))) return;
  if (!retention.started) {
    retention.started = true;
    atomic(file, retention);
  }
  // Older intents can record readiness, but only Swift may migrate their plan.
  if (retention.sweepVersion !== 3) return;
  const { release, previous, backup, snapshot, sweepRoots } = retention;
  if (retention.conflicts?.length || !previous || !backup || !snapshot || !sweepRoots || typeof sweepRoots !== 'object' || Array.isArray(sweepRoots)
      || (journal && (!terminal.has(journal.phase)
        || (journal.phase === 'succeeded' && journal.job.id !== retention.coreJob)))) return;
  const backups = path.join(state, 'backups');
  if (!stat(backups)?.isDirectory() || !stat(s.dataDir)?.isDirectory()
      || ![release, previous, backup].every(p => path.isAbsolute(p) && stat(p)?.isDirectory())
      || fs.realpathSync(path.dirname(backup)) !== fs.realpathSync(backups)
      || !/^native-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(path.basename(backup))) return;

  const directory = path.join(state, 'snapshot-ownership');
  const marker = path.join(directory, path.basename(backup) + '.json');
  if (!stat(directory)?.isDirectory() || !stat(marker)?.isFile()) return;
  const receipt = readJson<Receipt>(marker);
  if (receipt?.inode !== snapshot.inode || receipt.digest !== snapshot.digest
      || inode(backup) !== snapshot.inode || snapshotDigest(backup) !== snapshot.digest) return;

  const successPath = path.join(state, 'last-success.json');
  const successInfo = stat(successPath);
  if (successInfo && !successInfo.isFile()) return;
  const observed = readJson<Rollback>(successPath);
  const replacement = { release, previous, backup, jobId: path.basename(backup) };
  if (!sameRecord(observed, retention.baseline) && !sameRecord(observed, replacement)) return;
  const currentFile = path.join(state, 'current.json');
  if (!stat(currentFile)?.isFile()) return;
  const selected = readJson<Rollback>(currentFile);
  if (selected?.release !== release) return;
  if (selected.previous && (!fs.existsSync(selected.previous) || fs.realpathSync(selected.previous) !== fs.realpathSync(previous))) return;
  if (selected.backup && (!fs.existsSync(selected.backup) || fs.realpathSync(selected.backup) !== fs.realpathSync(backup))) return;
  const kept = [release, previous, backup, s.initialRelease, selected.previous, selected.backup, ...readRecoveryPaths(state)]
    .filter((p): p is string => !!p).flatMap(pathKeys);
  let warning = false;
  const plan: NonNullable<Retention['sweep']> = [];
  const deferred = new Set<string>();
  for (const folder of ['backups', 'releases']) {
    const rootIdentity = sweepRoots[folder];
    if (typeof rootIdentity !== 'string') continue;
    const root = path.join(state, folder);
    let inventory;
    try {
      if (!stat(root)) continue;
      inventory = sweep.listChildren(state, folder, rootIdentity);
    } catch {
      deferred.add(folder);
      warning = true;
      console.error('Could not enumerate an updater sweep root. Cleanup will retry.');
      continue;
    }
    if (!inventory) {
      warning = true;
      console.error('Skipping an unsafe or substituted updater sweep root.');
      continue;
    }
    const fold = (value: string) => inventory.caseSensitive ? value : value.toLowerCase();
    const protectedKeys = kept.map(fold);
    for (const { name, identity } of inventory.entries) {
      const keys = [pathKey(path.join(root, name)), pathKey(path.join(fs.realpathSync(root), name))].map(fold);
      if (protectedKeys.some(p => keys.some(key => p === key || p.startsWith(key + path.sep)))) continue;
      plan.push({ path: folder + '/' + name, identity, rootIdentity });
    }
  }
  const deferredWork = (retention.sweep ?? []).filter(entry => deferred.has(entry.path.split('/')[0]!));
  retention.sweep = [...plan, ...deferredWork];
  atomic(file, retention);
  if (!sameRecord(observed, replacement)) atomic(successPath, replacement);
  const unfinished = deferredWork;
  for (const artifact of plan) {
    const [folder, name] = artifact.path.split('/') as [string, string];
    const root = path.join(state, folder);
    const target = path.join(root, name);
    try {
      const rootInfo = stat(root);
      if (!rootInfo) continue;
      if (!rootInfo.isDirectory() || sweepIdentity(root) !== artifact.rootIdentity) {
        warning = true;
        console.error('Skipping an unsafe or substituted updater sweep root.');
        continue;
      }
      const identity = sweepIdentity(target);
      if (!identity) continue;
      if (identity !== artifact.identity) {
        unfinished.push({ ...artifact, identity });
        continue;
      }
      if (remove) remove(target);
      else if (sweep.removeChild(state, folder, name, artifact.rootIdentity, artifact.identity)) throw Error('Removal failed');
    } catch {
      unfinished.push(artifact);
      warning = true;
      console.error('An updater artifact could not be removed. Cleanup will retry.');
    }
  }
  if (unfinished.length || deferred.size) {
    retention.sweep = unfinished;
    atomic(file, retention);
  } else {
    fs.rmSync(file);
  }
  return warning;
}
