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
  await writeFile(path.join(pluginDir, 'plugin.json'), JSON.stringify({ id, name: 'Native fixture', version: '1.0.0', retirementMustSucceed: true }));
  const source = (fail: boolean) => `export default () => ({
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

  const lateId = 'fixture-native-late';
  const lateDir = path.join(dir, 'plugins', lateId);
  await mkdir(lateDir, { recursive: true });
  await writeFile(path.join(lateDir, 'plugin.json'), JSON.stringify({ id: lateId, name: 'Late native fixture', version: '1.0.0', retirementMustSucceed: true }));
  let entered!: () => void;
  let finish!: () => void;
  const enteredSetup = new Promise<void>(resolve => { entered = resolve; });
  const finishSetup = new Promise<void>(resolve => { finish = resolve; });
  const fixture = { entered, finishSetup, setupCalls: 0 };
  const key = '__lateNativeRetirementFixture';
  Object.assign(globalThis, { [key]: fixture });
  await writeFile(path.join(lateDir, 'index.js'), `export default async () => {
    const fixture = globalThis.${key};
    fixture.setupCalls++;
    fixture.entered();
    await fixture.finishSetup;
    return { dispose() { throw Error('Unconfirmed late retirement'); } };
  };`);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const loading = plugins.reload([lateId]);
    await enteredSetup;
    assert.ok(database.one('SELECT 1 FROM plugin_retirement_fences WHERE plugin_id = ?', lateId));
    t.mock.timers.tick(15000);
    await loading;
    await plugins.reload([lateId]);
    assert.equal(fixture.setupCalls, 1);
    finish();
    await new Promise(resolve => setImmediate(resolve));
    await plugins.reload([lateId]);
    assert.equal(fixture.setupCalls, 1);
    assert.match(plugins.plugins.get(lateId)?.error ?? '', /retirement was not confirmed/);
  } finally {
    finish();
    Reflect.deleteProperty(globalThis, key);
    t.mock.timers.reset();
  }

});
