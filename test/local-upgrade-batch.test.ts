import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginManifest } from '../server/plugins/api.ts';

test('local upgrade stages all workers, rechecks source, rolls back a late failure and preserves originals', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'local-upgrade-'));
  process.env.SWITCHBOARD_DATA_DIR = root;
  const { initKey, encrypt } = await import('../server/crypto.ts');
  const { initDb, one, run } = await import('../server/db.ts');
  initKey();
  initDb();
  const { db } = await import('../server/db.ts');
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { prepareLocalBatch, migrateLocalBatch } = await import('../server/plugins/migrate-local.ts');
  const { bindingStorageKey } = await import('../server/local-clients.ts');
  const { approve, isolatedPackage, saveDecision } = await import('../server/plugins/sandbox/approval.ts');
  const { connectionStamp, protectSettings } = await import('../server/plugins/upgrade-settings.ts');
  const { storageFor } = await import('../server/plugins/sandbox/storage.ts');
  const plugin = 'records';
  const dir = join(root, 'plugins', plugin);
  const old = join(root, 'plugin-data', plugin);
  mkdirSync(dir, { recursive: true });
  mkdirSync(old, { recursive: true });
  const manifest: PluginManifest = {
    id: plugin,
    name: 'Records',
    version: '2.0.0',
    modules: ['schema.ts'],
    permissions: { version: 1, required: [{ type: 'storage' }] },
  };
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest));
  writeFileSync(join(dir, 'schema.ts'), 'export const schema = {type:"object",properties:{},additionalProperties:false}');
  writeFileSync(
    join(dir, 'index.ts'),
    `
    import {schema} from './schema.ts'
    export default async ({storage},{action, storageKey}) => {
      if (action==='describe') return {name:'Records', localOperations:[
        {id:'read',summary:'Read',readOnly:true,inputSchema:schema,outputSchema:schema}
      ]}
      if (action==='migrate') {
        const value = await Deno.readTextFile('./legacy/'+storageKey+'.db')
        return storage.persistent.batch([{op:'set',key:'data',value}])
      }
    }`,
  );
  const source = { type: 'github' as const, repo: 'owner/sample', path: 'plugins/records', commit: 'a'.repeat(40) };
  const target = { ...source, commit: 'b'.repeat(40) };
  const pkg = isolatedPackage(dir, manifest, target);
  run("INSERT INTO users(id,username,created_at) VALUES('u','sample',1)");
  const ids = ['c_one', 'c_two'];
  const row = (id: string) => one('SELECT * FROM connections WHERE id=?', id);
  const path = (id: string) => join(old, bindingStorageKey(plugin, row(id)) + '.db');
  for (const id of ids) {
    run(
      `INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,account_label,config_enc,credentials_enc,policy_identity_enc,created_at,updated_at)
      VALUES(?,'u',?,'local',?,'subject','Subject',?,?,?,1,1)`,
      id,
      plugin,
      id,
      encrypt({}),
      encrypt({}),
      encrypt(JSON.stringify([plugin, 'local', 'subject', 'subject'])),
    );
    writeFileSync(path(id), id);
  }
  const original = ids.map(row);
  const settings = protectSettings(
    { manifest: { id: plugin, name: 'Records', version: '1.0.0' }, source },
    { manifest, source: target },
    encrypt({}),
    original.map(connectionStamp),
  );
  run('INSERT INTO plugins(id,source,settings_enc) VALUES(?,?,?)', plugin, JSON.stringify(target), settings);
  saveDecision(plugin, approve(pkg, 'admin', []));
  const { upgradeImpact } = await import('../server/plugins/upgrade-impact.ts');
  const current = {
    id: plugin,
    source: target,
    manifest,
    enabled: true,
    dir,
    origin: 'installed' as const,
    overridesBuiltin: false,
    status: 'active' as const,
    services: [],
    logs: [],
  };
  const change = {
    id: plugin,
    name: 'Records',
    fromVersion: '1.0.0',
    version: '2.0.0',
    action: 'update' as const,
    dependency: false,
    source: target,
    permissions: pkg.declaration,
  };
  const oldPackage = { ...current, source, manifest: { id: plugin, name: 'Records', version: '1.0.0' } };
  const impact = upgradeImpact([change], [], new Map([[plugin, oldPackage]]));
  assert.deepEqual(impact.local.get(plugin), ids);
  assert.equal(impact.view?.services[0].owners, 1);
  assert.equal(impact.view?.services[0].count, 2);
  const later = () =>
    upgradeImpact([{ ...change, source: { ...target, commit: 'c'.repeat(40) } }], [], new Map([[plugin, current]]));
  assert.equal(later().view?.blocked, true);
  const batch = await prepareLocalBatch(plugin, ids);
  assert.deepEqual(ids.map(row), original);
  writeFileSync(path(ids[1]), 'changed');
  db.exec('BEGIN IMMEDIATE');
  try {
    assert.throws(() => batch.apply(), /source changed/);
  } finally {
    db.exec('ROLLBACK');
    batch.cleanup(false);
  }
  assert.deepEqual(ids.map(row), original);
  assert.deepEqual(readdirSync(join(root, 'isolated-persistent')), []);
  writeFileSync(path(ids[1]), ids[1]);
  await migrateLocalBatch(plugin, ids);
  assert.equal(later().view?.blocked, false);
  for (const id of ids) {
    assert.equal(row(id).method_id, 'isolated');
    assert.equal(readFileSync(path(id), 'utf8'), id);
    assert.equal(
      storageFor(root, pkg.identity, 'u', id)({ type: 'storage', area: 'persistent', op: 'get', key: 'data' }),
      id,
    );
  }
  assert.ok(!readdirSync(root).some((n) => n.startsWith('.local-upgrade-')));
});
