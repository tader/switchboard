import fs from 'node:fs';
import path from 'node:path';
import { atomic, readJson, snapshotDigest, type Journal, type Settings } from './engine.ts';

type Rollback = { release: string; previous?: string; backup?: string; jobId?: string };
type Receipt = { inode: string; digest: string };
type Retention = Rollback & {
  started: boolean;
  coreJob?: string;
  snapshot?: Receipt;
  baseline?: Rollback;
  conflicts?: Rollback[];
  plan?: { path: string; inode: string }[];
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
  remove = (target: string) => fs.rmSync(target, { recursive: true })) {
  const state = s.stateDir;
  const file = path.join(state, 'runtime-retention.json');
  if (!stat(file)?.isFile() || stat(path.join(state, 'runtime-install.json'))) return;
  const retention = readJson<Retention>(file);
  if (!retention || retention.release !== current) return;
  if (!retention.started) {
    retention.started = true;
    atomic(file, retention);
  }
  const { release, previous, backup, snapshot, plan } = retention;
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
  const observed = readJson<Rollback>(successPath);
  const replacement = { release, previous, backup, jobId: path.basename(backup) };
  if (!sameRecord(observed, retention.baseline) && !sameRecord(observed, replacement)) return;
  if (!sameRecord(observed, replacement)) atomic(successPath, replacement);

  const kept = [release, previous, backup, s.initialRelease]
    .filter((p): p is string => !!p && fs.existsSync(p)).map(p => fs.realpathSync(p));
  for (const artifact of plan) {
    const match = /^(backups|releases)\/([^/]+)$/.exec(artifact.path);
    if (!match || ['.', '..'].includes(match[2]!)) continue;
    const folder = match[1]!, name = match[2]!;
    const root = path.join(state, folder);
    const target = path.join(root, name);
    if (!stat(root)?.isDirectory()) continue;
    if (typeof artifact.inode !== 'string' || inode(target) !== artifact.inode) continue;
    const resolved = fs.realpathSync(target);
    if (kept.some(p => p === resolved || p.startsWith(resolved + path.sep))) continue;
    remove(target);
    if (folder === 'backups' && stat(directory)?.isDirectory()) {
      fs.rmSync(path.join(directory, name + '.json'), { force: true });
    }
  }
  fs.rmSync(file);
}
