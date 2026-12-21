import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backup } from 'node:sqlite';

process.env.SWITCHBOARD_INSTALL_MODE = 'compose';
const { config } = await import('../server/config.ts');
const sql = await import('../server/db.ts');
const { initKey } = await import('../server/crypto.ts');
const output = await import('../server/activity-output.ts');
const { createUser, deleteUser } = await import('../server/users.ts');
const { record, prune } = await import('../server/audit.ts');

let tmp: string, root: string, owner: string;
const marker = () => JSON.parse(fs.readFileSync(path.join(root, 'generation.json'), 'utf8'));
const files = () => fs.readdirSync(root).filter(name => name.endsWith('.enc'));
function capture(userId = owner) {
  const id = record({ userId, method: 'GET', url: 'https://service.example.test/result', status: 200,
    caller: { source: 'proxy', tokenId: null, tokenName: null, ip: null, userAgent: null } });
  assert.equal(output.beginOutputCapture(id, userId, [])?.capture({ result: 'example' }), true);
  return id;
}
function start() {
  sql.initDb();
  initKey();
  output.initOutputStore();
}
function restart(restore?: () => void) {
  sql.db.close();
  restore?.();
  start();
  assert.deepEqual(output.outputCaptureAvailability(), { available: true, reason: 'ready' });
}
function assertRetired(id: number) {
  assert.equal(output.readOutput(owner, id, true).state, 'unavailable');
  assert.equal(sql.one('SELECT 1 FROM audit_outputs'), undefined);
  assert.equal(sql.one('SELECT 1 FROM audit_output_unlinks'), undefined);
  assert.deepEqual(files(), []);
  assert.deepEqual(output.readOutput(owner, capture(), true).preview, { result: 'example' });
}
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-preview-'));
  config.dataDir = path.join(tmp, 'data');
  config.previewRoot = root = path.join(tmp, 'volume');
  fs.mkdirSync(config.dataDir);
  fs.mkdirSync(root, { mode: 0o700 });
  start();
  owner = createUser('preview-owner', 'admin').id;
});
afterEach(() => {
  sql.db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('ordinary restarts preserve the checkpoint, payload and shortened expiry', () => {
  const id = capture();
  const before = marker();
  output.setOutputRetention(1);
  const shortened = marker();
  assert.notEqual(shortened.checkpoint, before.checkpoint);
  assert.equal(shortened.generation, before.generation);
  const expiry = output.readOutput(owner, id, false).expiresAt;
  restart();
  assert.deepEqual(marker(), shortened);
  assert.equal(output.readOutput(owner, id, false).expiresAt, expiry);
  assert.deepEqual(output.readOutput(owner, id, true).preview, { result: 'example' });
});

for (const side of ['database', 'volume']) {
  test('restoring only the ' + side + ' invalidates even matching ciphertext from the same generation', async () => {
    const id = capture(), initial = marker(), revision = output.outputRetentionSettings().revision;
    const snapshot = path.join(tmp, 'snapshot');
    if (side === 'database') await backup(sql.db, snapshot);
    else fs.cpSync(root, snapshot, { recursive: true });
    output.setOutputRetention(1);
    assert.equal(initial.generation, marker().generation);
    assert.equal(files().length, 1);
    restart(() => {
      if (side === 'database') fs.copyFileSync(snapshot, path.join(config.dataDir, 'switchboard.db'));
      else fs.cpSync(snapshot, root, { recursive: true });
      fs.writeFileSync(path.join(root, 'sentinel'), 'unrelated');
      fs.mkdirSync(path.join(root, 'unrelated-directory'));
    });
    assert.notEqual(initial.generation, marker().generation);
    assert.equal(output.outputPolicy().hours, side === 'database' ? 4 : 1);
    assert.throws(() => output.setOutputRetention(8, revision), /retention changed/);
    assert.equal(fs.readFileSync(path.join(root, 'sentinel'), 'utf8'), 'unrelated');
    assert.ok(fs.statSync(path.join(root, 'unrelated-directory')).isDirectory());
    assertRetired(id);
  });
}

test('a process killed after a cascade but before commit leaves a detectable mismatch', () => {
  const id = capture(), initial = marker();
  sql.db.close();
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { config } from './server/config.ts';
    import { initDb, db } from './server/db.ts';
    import { initKey } from './server/crypto.ts';
    import { initOutputStore } from './server/activity-output.ts';
    config.previewRoot = process.argv[1];
    initDb(); initKey(); initOutputStore();
    db.exec('BEGIN IMMEDIATE; DELETE FROM users');
    process.kill(process.pid, 'SIGKILL');
  `, root], { encoding: 'utf8', env: { ...process.env, SWITCHBOARD_DATA_DIR: config.dataDir } });
  const interrupted = marker();
  start();
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.notEqual(interrupted.checkpoint, initial.checkpoint);
  assert.ok(sql.one('SELECT 1 FROM users WHERE id = ?', owner));
  assertRetired(id);
});

test('rollback blocks reads and further captures until the mismatched store has recovered', () => {
  const id = capture();
  const pending = output.outputCaptureFence();
  sql.db.exec('BEGIN; DELETE FROM audit_log; ROLLBACK');
  assert.equal(output.readOutput(owner, id, true).state, 'unavailable');
  assert.equal(output.outputCaptureFence(), undefined);
  output.maintainOutputs();
  assert.notEqual(output.outputCaptureFence()?.generation, pending?.generation);
  assertRetired(id);
});

test('committed user and audit cascades advance checkpoints and keep unrelated previews', async () => {
  const id = capture(), before = marker();
  const other = createUser('other-owner', 'user').id;
  capture(other);
  const added = marker();
  assert.notEqual(before.checkpoint, added.checkpoint);
  await deleteUser(other);
  assert.notEqual(added.checkpoint, marker().checkpoint);
  const old = capture();
  sql.run('UPDATE audit_log SET created_at = 0 WHERE id = ?', old);
  const prior = marker();
  prune();
  assert.notEqual(marker().checkpoint, prior.checkpoint);
  restart();
  assert.equal(files().length, 1);
  assert.equal(output.readOutput(owner, id, true).state, 'retained');
});

test('a policy change while the volume is offline invalidates old previews on reconnect', () => {
  const id = capture();
  config.previewRoot = undefined;
  output.initOutputStore();
  assert.equal(output.outputCaptureAvailability().available, false);
  output.setOutputRetention(1);
  config.previewRoot = root;
  output.maintainOutputs();
  assertRetired(id);
});

test('a failed checkpoint write cannot acknowledge a new retention policy or overwrite a symlink target', () => {
  const id = capture(), previous = marker();
  const target = path.join(tmp, 'unrelated');
  fs.writeFileSync(target, 'preserve');
  const staging = path.join(root, 'generation.tmp');
  fs.symlinkSync(target, staging);
  assert.throws(() => output.setOutputRetention(1), /preview storage/);
  assert.throws(() => output.setOutputRetention(1), /preview storage/);
  sql.run('UPDATE audit_log SET created_at = 0 WHERE id = ?', id);
  prune();
  assert.equal(output.outputPolicy().hours, 4);
  assert.deepEqual(marker(), previous);
  assert.equal(output.readOutput(owner, id, true).state, 'unavailable');
  assert.equal(fs.readFileSync(target, 'utf8'), 'preserve');
  fs.unlinkSync(staging);
  output.maintainOutputs();
  assert.equal(output.readOutput(owner, id, true).state, 'retained');
  fs.linkSync(target, staging);
  output.setOutputRetention(1);
  assert.equal(fs.readFileSync(target, 'utf8'), 'preserve');
  assert.equal(output.outputPolicy().hours, 1);
});

test('interrupted retirement resumes without publishing an old preview or touching unknown files', () => {
  const id = capture(), current = marker();
  fs.writeFileSync(path.join(root, 'unrelated'), 'keep');
  fs.writeFileSync(path.join(root, 'generation.json'), JSON.stringify({ ...current, retiring: true }));
  restart();
  assert.notEqual(marker().generation, current.generation);
  assert.equal(fs.readFileSync(path.join(root, 'unrelated'), 'utf8'), 'keep');
  assertRetired(id);
});

test('a new empty volume replaces lost previews without replacing the account', () => {
  const id = capture(), previous = marker();
  restart(() => {
    fs.renameSync(root, root + '-old');
    fs.mkdirSync(root, { mode: 0o700 });
  });
  assert.notEqual(previous.storeId, marker().storeId);
  assertRetired(id);
});

test('a foreign instance, unrecognized directory or overlapping path cannot be claimed', () => {
  const id = capture(), before = marker();
  const original = config.dataDir;
  config.dataDir = path.join(tmp, 'other');
  fs.mkdirSync(config.dataDir);
  sql.db.close();
  start();
  assert.equal(output.outputCaptureAvailability().available, false);
  assert.deepEqual(marker(), before);
  assert.equal(files().length, 1);
  config.previewRoot = config.dataDir;
  output.initOutputStore();
  assert.equal(output.outputCaptureAvailability().available, false);
  assert.ok(!fs.existsSync(path.join(config.dataDir, 'store.json')));
  const unknown = config.previewRoot = path.join(tmp, 'unknown');
  fs.mkdirSync(unknown, { mode: 0o700 });
  fs.writeFileSync(path.join(unknown, 'sentinel'), 'unrelated');
  output.initOutputStore();
  assert.equal(output.outputCaptureAvailability().available, false);
  assert.deepEqual(fs.readdirSync(unknown), ['sentinel']);
  config.previewRoot = root;
  config.dataDir = original;
  restart();
  assert.equal(output.readOutput(owner, id, true).state, 'retained');
});
