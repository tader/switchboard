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

function ownsBackup(state: string, backup: string, identity: string) {
  const name = path.basename(backup);
  if (/^native-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(name)) {
    const root = path.join(state, 'snapshot-ownership');
    const marker = path.join(root, name + '.json');
    return stat(root)?.isDirectory() && stat(marker)?.isFile()
      && readJson<Receipt>(marker)?.inode === identity;
  }
  if (!/^[a-f0-9]{32}$/.test(name)) return false;
  const history = path.join(state, 'history', name + '.json');
  const control = path.join(backup, 'update-control.json');
  if (!stat(history)?.isFile() || !stat(control)?.isFile()) return false;
  const record = readJson<Journal>(history);
  return record?.job?.id === name && terminal.has(record.phase)
    && !!record.backup && fs.existsSync(record.backup) && fs.realpathSync(record.backup) === fs.realpathSync(backup)
    && readJson<{ job?: { id: string } }>(control)?.job?.id === name;
}

function pathKeys(file: string) {
  return [path.resolve(file), ...(fs.existsSync(file) ? [fs.realpathSync(file)] : [])]
    .map(p => p.normalize('NFC').toLowerCase());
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
  const kept = [release, previous, backup, s.initialRelease, ...readRecoveryPaths(state)]
    .filter((p): p is string => !!p).flatMap(pathKeys);
  if (!sameRecord(observed, replacement)) atomic(successPath, replacement);
  for (const artifact of plan) {
    const match = /^(backups|releases)\/([^/]+)$/.exec(artifact.path);
    if (!match || ['.', '..'].includes(match[2]!)) continue;
    const folder = match[1]!, name = match[2]!;
    const root = path.join(state, folder);
    const target = path.join(root, name);
    if (!stat(root)?.isDirectory()) continue;
    if (typeof artifact.inode !== 'string' || inode(target) !== artifact.inode) continue;
    if (pathKeys(target).some(key => kept.some(p => p === key || p.startsWith(key + path.sep)))) continue;
    if (folder === 'backups') {
      try {
        if (!ownsBackup(state, target, artifact.inode)) continue;
      } catch (error) {
        if (error instanceof SyntaxError) continue;
        throw error;
      }
      if (/^[a-f0-9]{32}$/.test(name)) {
        // Keep the embedded proof until the snapshot payload is gone.
        for (const child of fs.readdirSync(target)) {
          if (child !== 'update-control.json') remove(path.join(target, child));
        }
      }
    }
    remove(target);
    if (folder === 'backups' && stat(directory)?.isDirectory()) {
      fs.rmSync(path.join(directory, name + '.json'), { force: true });
    }
  }
  fs.rmSync(file);
}
