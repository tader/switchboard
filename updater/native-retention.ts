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
    if (!record || name !== record.job?.id + '.json') throw Error('Invalid updater history record');
    if (!terminal.has(record.phase)) {
      protectedPaths.push(...[record.previous, record.target, record.backup].filter((p): p is string => typeof p === 'string'));
    }
  }
  return protectedPaths;
}

export function sweepIdentity(file: string) {
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info) return undefined;
  return `${info.dev}:${info.ino}:${info.birthtimeNs / 1_000_000_000n}:${info.birthtimeNs % 1_000_000_000n}`;
}

type Sweep = { removeChild(state: string, root: string, entry: string, rootIdentity: string, identity: string): number };
const sweep = (() => {
  if (process.platform !== 'darwin') return undefined;
  try { return createRequire(import.meta.url)('./native-sweep.node') as Sweep; }
  catch { return undefined; }
})();
export const nativeRetentionVersion = sweep ? 2 : 0;

function pathKey(file: string) { return path.resolve(file).normalize('NFC').toLowerCase(); }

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
  if (!sweep) return;
  const state = s.stateDir;
  if (path.resolve(state) === path.parse(state).root || !stat(state)?.isDirectory()) return;
  const file = path.join(state, 'runtime-retention.json');
  if (!stat(file)?.isFile() || stat(path.join(state, 'runtime-install.json'))) return;
  const retention = readJson<Retention>(file);
  if (!retention || retention.release !== current || (retention.sweepVersion !== undefined && retention.sweepVersion !== 2)) return;
  if (!retention.started) {
    retention.started = true;
    atomic(file, retention);
  }
  // A v1 intent can record readiness, but only Swift may migrate its plan.
  if (retention.sweepVersion !== 2) return;
  const { release, previous, backup, snapshot, sweep: plan } = retention;
  if (retention.conflicts?.length || !previous || !backup || !snapshot || !Array.isArray(plan)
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
  if (!sameRecord(observed, replacement)) atomic(successPath, replacement);
  const unfinished: typeof plan = [];
  let warning = false;
  for (const artifact of plan) {
    const match = /^(backups|releases)\/([^/]+)$/.exec(artifact.path);
    if (!match || ['.', '..'].includes(match[2]!)) continue;
    const folder = match[1]!, name = match[2]!;
    const target = path.join(state, folder, name);
    // Use the lexical entry path for the removal decision. A symlink's target
    // is protected separately, but an unreferenced link can be unlinked.
    const keys = [pathKey(target)];
    const root = path.dirname(target);
    if (stat(root)?.isDirectory()) keys.push(pathKey(path.join(fs.realpathSync(root), name)));
    if (kept.some(p => keys.some(key => p === key || p.startsWith(key + path.sep)))) continue;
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
  if (unfinished.length) {
    retention.sweep = unfinished;
    atomic(file, retention);
  } else {
    fs.rmSync(file);
  }
  return warning;
}
