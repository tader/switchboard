import fs from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.ts';
import { decrypt, encrypt, initKey } from '../crypto.ts';
import { db } from '../db.ts';
import { lockInstance } from '../updates/instance-lock.ts';

const root = config.dataDir;
const backups = join(root, 'upgrade-backups');
const database = 'switchboard.db';
// Never archive private storage, the key, local approval markers or caches.
const folders = ['plugins', 'plugin-data', 'isolated-persistent'];
const entries = [database, ...folders];
const exists = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });
const mkdir = (dir: string) => fs.mkdirSync(dir, { mode: 0o700 });
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Invalid or unstable plugin backup');
}

function checkDirectory(dir: string) {
  const stat = fs.lstatSync(dir);
  check(stat.isDirectory() && (process.platform === 'win32' || !(stat.mode & 0o077)));
}

function copyTree(from: string, names: string[], to?: string) {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(128 * 1024);
  function visit(rel: string) {
    const source = join(from, rel);
    const stat = fs.lstatSync(source);
    if (stat.isDirectory()) {
      hash.update(JSON.stringify(['dir', rel]));
      if (to) mkdir(join(to, rel));
      for (const child of fs.readdirSync(source).sort()) visit(join(rel, child));
      return;
    }
    check(stat.isFile() && stat.nlink === 1);
    const fd = fs.openSync(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const current = fs.fstatSync(fd);
      check(current.isFile() && current.ino === stat.ino && current.dev === stat.dev && current.nlink === 1);
      const executable = !!(stat.mode & 0o100);
      hash.update(JSON.stringify(['file', rel, executable, stat.size]));
      const out = to ? fs.openSync(join(to, rel), 'wx', executable ? 0o700 : 0o600) : undefined;
      try {
        for (let left = stat.size; left > 0; ) {
          const n = fs.readSync(fd, buf, 0, Math.min(buf.length, left), null);
          check(n > 0);
          hash.update(buf.subarray(0, n));
          if (out !== undefined) check(fs.writeSync(out, buf, 0, n) === n);
          left -= n;
        }
        const after = fs.fstatSync(fd);
        check(after.size === stat.size && after.ctimeMs === stat.ctimeMs);
      } finally {
        if (out !== undefined) fs.closeSync(out);
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  for (const name of names) {
    const stat = exists(join(from, name));
    if (!stat) continue;
    check(name === database ? stat.isFile() : stat.isDirectory());
    visit(name);
  }
  return hash.digest('hex');
}

function validateDatabase(file: string) {
  const snapshot = new DatabaseSync(file);
  try {
    snapshot.exec('PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE');
    check(snapshot.prepare('PRAGMA quick_check').get()?.quick_check === 'ok');
    check(snapshot.prepare('SELECT count(*) FROM plugins').get());
  } finally {
    snapshot.close();
  }
}

export function createUpgradeBackup(): string {
  const id = randomUUID();
  if (!exists(backups)) mkdir(backups);
  checkDirectory(backups);
  const stage = join(backups, '.pending-' + id);
  mkdir(stage);
  try {
    const file = join(stage, database);
    db.prepare('VACUUM INTO ?').run(file);
    validateDatabase(file);
    const before = copyTree(root, folders, stage);
    check(before === copyTree(root, folders) && before === copyTree(stage, folders));
    const digest = copyTree(stage, entries);
    fs.writeFileSync(join(stage, 'manifest'), encrypt({ format: 1, id, digest }), { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(stage, join(backups, id));
    return id;
  } catch (error) {
    fs.rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

function restore(id: string, apply: boolean) {
  checkDirectory(backups);
  const source = join(backups, id);
  checkDirectory(source);
  const manifest = join(source, 'manifest');
  const stat = fs.lstatSync(manifest);
  check(stat.isFile() && stat.nlink === 1 && stat.size < 4096);
  if (!config.secretKey) {
    const key = fs.lstatSync(join(root, 'secret.key'));
    check(key.isFile() && key.nlink === 1);
  }
  initKey();
  const proof = decrypt(fs.readFileSync(manifest, 'utf8'));
  check(proof.format === 1 && proof.id === id);
  const stage = join(backups, '.restore-' + randomUUID());
  mkdir(stage);
  try {
    check(copyTree(source, entries, stage) === proof.digest && copyTree(stage, entries) === proof.digest);
    validateDatabase(join(stage, database));
    if (!apply) return;
    const previous = join(backups, 'before-restore-' + randomUUID());
    mkdir(previous);
    const moves: [string, string][] = [];
    function move(from: string, to: string, name: string) {
      const file = join(from, name);
      if (!exists(file)) return;
      const dest = join(to, name);
      fs.renameSync(file, dest);
      moves.push([file, dest]);
    }
    try {
      for (const name of [...entries, database + '-wal', database + '-shm', database + '-journal'])
        move(root, previous, name);
      for (const name of entries) move(stage, root, name);
    } catch (error) {
      for (const [file, dest] of moves.reverse()) fs.renameSync(dest, file);
      throw error;
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [id, flag, ...extra] = process.argv.slice(2);
  try {
    check(
      id &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) &&
        !extra.length &&
        (flag === undefined || flag === '--apply'),
    );
    for (const name of [
      '.server-lease.db',
      '.server-lease.db-journal',
      '.server-lease.db-shm',
      '.server-lease.db-wal',
      '.server-lock',
    ]) {
      const file = exists(join(root, name));
      check(!file || (file.isFile() && file.nlink === 1));
    }
    const unlock = lockInstance(root);
    try {
      restore(id, !!flag);
    } finally {
      unlock();
    }
    console.log(
      flag
        ? 'Restored. Review plugin approvals before use.'
        : 'Verified. Add --apply to replace the entire database, plugins, plugin-data and isolated-persistent. Later changes will be displaced.',
    );
  } catch {
    console.error('Restore failed. Stop Switchboard and check the backup ID, integrity, original key and available space.');
    process.exitCode = 1;
  }
}
