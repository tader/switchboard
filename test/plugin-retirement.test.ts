import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('native plugin reload requires definitive retirement of its previous generation', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'plugin-retirement-'));
  process.env.SWITCHBOARD_DATA_DIR = dir;
  process.env.SWITCHBOARD_BUILTIN_PLUGINS_DIR = path.join(dir, 'no-builtins');
  process.env.SWITCHBOARD_WATCH_PLUGINS = 'false';
  const database = await import('../server/db.ts');
  const { initKey } = await import('../server/crypto.ts');
  const { plugins } = await import('../server/plugins/manager.ts');
  initKey();
  database.initDb();
  const id = 'fixture-native';
  const pluginDir = path.join(dir, 'plugins', id);
  await mkdir(pluginDir, { recursive: true });
  await writeFile(path.join(pluginDir, 'plugin.json'), JSON.stringify({ id, name: 'Native fixture', version: '1.0.0' }));
  const source = (fail: boolean) => `export default () => ({
    retirementMustSucceed: true,
    dispose() { if (${fail}) throw new Error('Worker exited before acknowledging retirement'); },
    services: [{ id: 'fixture-native', name: 'Native fixture', authMethods: [{ id: 'fixture', name: 'Fixture', connect() { return { credentials: {} }; }, authorize() {} }] }]
  });`;
  await writeFile(path.join(pluginDir, 'index.js'), source(false));
  t.after(async () => { await plugins.stop(); database.db.close(); await rm(dir, { recursive: true, force: true }); });
  await plugins.start();
  assert.ok(plugins.service(id));
  await writeFile(path.join(pluginDir, 'index.js'), source(true));
  await plugins.reload([id]);
  assert.ok(plugins.service(id), 'confirmed retirement allows the next generation');
  await writeFile(path.join(pluginDir, 'index.js'), source(false));
  await plugins.reload([id]);
  assert.equal(plugins.service(id), undefined);
  assert.match(plugins.plugins.get(id)?.error ?? '', /retirement was not confirmed/);
  database.db.close();
  database.initDb();
  await plugins.reload([id]);
  assert.equal(plugins.service(id), undefined, 'an unresolved generation remains fenced across database reopen');
});
