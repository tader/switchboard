import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('classic databases upgrade and existing schema 40 decisions survive reopening', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-schema-'));
  process.env.SWITCHBOARD_DATA_DIR = dir;
  const database = await import('../server/db.ts');
  const { initDb, one } = database;
  try {
    initDb();
    database.db.exec(`
      INSERT INTO plugins(id, enabled, settings_enc) VALUES ('example', 1, 'opaque-settings');
      DROP TABLE plugin_approvals;
      PRAGMA user_version = 39;
    `);
    database.db.close();
    initDb();
    assert.equal(one('PRAGMA user_version').user_version, 40);
    database.db.exec("INSERT INTO plugin_approvals VALUES ('example', 'opaque-decision')");
    database.db.close();
    initDb();
    assert.equal(one("SELECT decision FROM plugin_approvals WHERE plugin_id='example'").decision, 'opaque-decision');
    assert.equal(one("SELECT settings_enc FROM plugins WHERE id='example'").settings_enc, 'opaque-settings');
    assert.equal(one('PRAGMA integrity_check').integrity_check, 'ok');
  } finally {
    if (database.db?.isOpen) database.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
