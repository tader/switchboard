import { test, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { lockInstance } from '../server/updates/instance-lock.ts';

const dir = fs.mkdtempSync(join(tmpdir(), 'plugin-backup-'));
process.env.SWITCHBOARD_DATA_DIR = dir;
const { initKey } = await import('../server/crypto.ts');
const { initDb } = await import('../server/db.ts');
const { createUpgradeBackup } = await import('../server/plugins/upgrade-backup.ts');
initKey();
initDb();
const { db } = await import('../server/db.ts');
after(() => {
  if (db.isOpen) db.close();
  fs.rmSync(dir, { force: true, recursive: true });
});

test('rejects links, validates the whole snapshot and restores only offline with the original key', () => {
  const roots = ['plugins', 'plugin-data', 'isolated-persistent'];
  for (const folder of [...roots, 'isolated-private', 'isolated-cache']) {
    fs.mkdirSync(join(dir, folder));
    fs.writeFileSync(join(dir, folder, 'value'), 'before');
  }
  const link = join(dir, 'plugin-data', 'linked');
  fs.symlinkSync(join(dir, 'isolated-private'), link, 'junction');
  assert.throws(createUpgradeBackup);
  fs.unlinkSync(link);
  db.exec("CREATE TABLE example (v TEXT); INSERT INTO example VALUES ('old')");
  const id = createUpgradeBackup();
  const backup = join(dir, 'upgrade-backups', id);
  assert.deepEqual(fs.readdirSync(backup).sort(), [...roots, 'switchboard.db', 'manifest'].sort());
  db.exec("UPDATE example SET v='new'");
  db.close();
  for (const folder of [...roots, 'isolated-private', 'isolated-cache'])
    fs.writeFileSync(join(dir, folder, 'value'), 'after');
  const restore = (...args: string[]) =>
    spawnSync(process.execPath, ['server/plugins/upgrade-backup.ts', id, ...args]).status;
  const wrongKey = spawnSync(process.execPath, ['server/plugins/upgrade-backup.ts', id, '--apply'], {
    env: { ...process.env, SWITCHBOARD_SECRET_KEY: '55'.repeat(32) },
  });
  assert.equal(wrongKey.status, 1);
  const unlock = lockInstance(dir);
  try {
    assert.equal(restore('--apply'), 1);
  } finally {
    unlock();
  }
  assert.equal(restore(), 0);
  assert.equal(fs.readFileSync(join(dir, 'plugins', 'value'), 'utf8'), 'after');
  const file = join(backup, 'plugins', 'value');
  fs.writeFileSync(file, 'changed');
  assert.equal(restore('--apply'), 1);
  assert.equal(fs.readFileSync(join(dir, 'plugins', 'value'), 'utf8'), 'after');
  fs.writeFileSync(file, 'before');
  assert.equal(restore('--apply'), 0);
  for (const folder of roots) assert.equal(fs.readFileSync(join(dir, folder, 'value'), 'utf8'), 'before');
  for (const folder of ['isolated-private', 'isolated-cache'])
    assert.equal(fs.readFileSync(join(dir, folder, 'value'), 'utf8'), 'after');
  const restored = new DatabaseSync(join(dir, 'switchboard.db'), { readOnly: true });
  try {
    assert.equal(restored.prepare('SELECT v FROM example').get()?.v, 'old');
  } finally {
    restored.close();
  }
});
