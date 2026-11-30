import fs from 'node:fs';
import path from 'node:path';
import { atomic, readJson, readRecoveryPaths, snapshotDigest, type Journal, type Settings } from './engine.ts';
import { desktopSweep, planSweep, removeSweep, type Artifact, type SweepRoots } from './retention-sweep.ts';
export { sweepIdentity } from './retention-sweep.ts';

const sweep = process.platform === 'darwin' ? desktopSweep : undefined;
export const nativeRetentionVersion = sweep?.listChildren ? 3 : 0;

type Rollback = { release: string; previous?: string; backup?: string; jobId?: string };
type Receipt = { inode: string; digest: string };
type Retention = Rollback & {
  started: boolean;
  coreJob?: string;
  snapshot?: Receipt;
  baseline?: Rollback;
  conflicts?: Rollback[];
  sweepVersion?: number;
  sweepRoots?: SweepRoots;
  sweep?: Artifact[];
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
  const { plan, deferred, warning } = planSweep(sweep, state, sweepRoots,
    [release, previous, backup, s.initialRelease, selected.previous, selected.backup, ...readRecoveryPaths(state)]);
  const deferredWork = (retention.sweep ?? []).filter(entry => deferred.has(entry.path.split('/')[0]!));
  retention.sweep = [...plan, ...deferredWork];
  atomic(file, retention);
  if (!sameRecord(observed, replacement)) atomic(successPath, replacement);
  const removed = removeSweep(sweep, state, plan, remove);
  if (removed.unfinished.length || deferred.size) {
    retention.sweep = [...removed.unfinished, ...deferredWork];
    atomic(file, retention);
  } else {
    fs.rmSync(file);
  }
  return warning || removed.warning;
}
