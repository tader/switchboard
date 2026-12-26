import type { PluginManifest } from '../server/plugins/api.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'settings-upgrade-'));
process.env.SWITCHBOARD_DATA_DIR = root;
process.env.SWITCHBOARD_WATCH_PLUGINS = 'false';
const { encrypt, decrypt, initKey } = await import('../server/crypto.ts');
const { protectSettings, recoveryKey, upgradeNotice } = await import('../server/plugins/upgrade-settings.ts');
const { initDb, run, one } = await import('../server/db.ts');
initKey();
initDb();
after(async () => {
  const { db } = await import('../server/db.ts');
  db.close();
  rmSync(root, { recursive: true, force: true });
});
const source = { type: 'github' as const, repo: 'owner/example', path: 'plugins/example', commit: 'a'.repeat(40) };
const manifest = { id: 'example', name: 'Example', version: '1.0.0', settings: [
  { key: 'name', label: 'Name' }, { key: 'key', label: 'Key', type: 'secret' as const }
] };
const before = { source, manifest };
const stored = encrypt({ name: 'demo', key: 'old-value' });

test('compatible updates retain encrypted bytes, new origins receive no previous values', () => {
  const update = { ...before, source: { ...source, commit: 'b'.repeat(40) } };
  assert.equal(upgradeNotice(before, update), undefined);
  assert.equal(protectSettings(before, update, stored), stored);
  for (const change of [{ repo: 'other/example' }, { path: 'other' }]) {
    const target = { ...before, source: { ...source, ...change } };
    assert.match(upgradeNotice(before, target)!, /source changes/);
    const result = decrypt(protectSettings(before, target, stored));
    assert.deepEqual(Object.keys(result), [recoveryKey]);
    assert.deepEqual(result[recoveryKey][0].values, decrypt(stored));
  }
});

test('a secret redefined as text cannot appear in settings and survives a subsequent save', async () => {
  const { plugins } = await import('../server/plugins/manager.ts');
  const target = { ...before, manifest: { ...manifest, settings: [{ key: 'key', label: 'New text' }, manifest.settings[0]] } };
  const protectedBlob = protectSettings(before, target, stored);
  run('INSERT INTO plugins(id,settings_enc) VALUES(?,?)', manifest.id, protectedBlob);
  plugins.plugins.set(manifest.id, { ...target, id: manifest.id, dir: root, origin: 'installed', enabled: false,
    overridesBuiltin: false, services: [], logs: [], status: 'disabled' });
  assert.deepEqual(plugins.settingsForAdmin(manifest.id).values, { name: 'demo' });
  await plugins.saveSettings(manifest.id, { name: 'replacement' });
  const result = decrypt(one('SELECT settings_enc FROM plugins WHERE id=?', manifest.id).settings_enc);
  assert.equal(result.name, 'replacement');
  assert.equal(result[recoveryKey][0].values.key, 'old-value');
});

test('reviewed host migration retains the same connection, tokens and grants without running plugin code', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { db } = await import('../server/db.ts');
  const { inspectHost } = await import('../server/plugins/migrate-host.ts');
  const { connectionStamp } = await import('../server/plugins/upgrade-settings.ts');
  const { hostFields } = await import('../server/plugins/sandbox/host-api.ts');
  const { approve, isolatedPackage, saveDecision } = await import('../server/plugins/sandbox/approval.ts');
  const id = 'inbox';
  const dir = join(root, 'plugins', id);
  mkdirSync(dir, {recursive:true});
  const permissions = {version:1, required:[{type:'network.http',rules:[{
    origin:'https://api.example.org',path:'/v1',methods:['GET'],hostApi:{identityPath:'/v1/me',signIn:{
      authorizeUrl:'https://login.example.org/auth',tokenUrl:'https://login.example.org/token',scopes:['read'],confidential:true
    }}
  }]}]};
  const next = { id, name:'Inbox', version:'2.0.0', permissions };
  const target = {...source,commit:'b'.repeat(40)};
  writeFileSync(join(dir,'plugin.json'), JSON.stringify(next));
  writeFileSync(join(dir,'index.ts'), 'throw Error("must not execute")');
  const pin = {id, repo:source.repo, path:source.path, from:source.commit, to:target.commit, methods:['oauth'], permissions};
  run("INSERT INTO users(id,username,created_at) VALUES('u','sample',1)");
  const creds = encrypt({accessToken:'sample-access', refreshToken:'sample-refresh',scope:'read'});
  run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,config_enc,credentials_enc,created_at,updated_at)
       VALUES('c_one','u',?,'oauth','one','subject',?,?,1,1)`,id,encrypt({scopes:'read'}),creds);
  const connection = () => one("SELECT * FROM connections WHERE id='c_one'");
  const original = connection();
  const settings = protectSettings({...before,manifest:{...manifest,id}}, {manifest:next as PluginManifest,source:target},
    encrypt({clientId:'client',clientSecret:'private-value'}),[connectionStamp(original)]);
  run('INSERT INTO plugins(id,source,settings_enc) VALUES(?,?,?)',id,JSON.stringify(target),settings);
  await assert.rejects(inspectHost(pin,'c_one'));
  const pkg = isolatedPackage(dir,next as PluginManifest,target);
  saveDecision(id,approve(pkg,'admin',[]));
  for (const change of [{path:'other'}, {repo:'other/example'}, {from:target.commit}, {permissions:{}}, {methods:['token']}])
    await assert.rejects(inspectHost({...pin,...change},'c_one'));
  const preview = await inspectHost(pin,'c_one');
  assert.doesNotMatch(JSON.stringify(preview), /sample-access|sample-refresh|private-value/);
  assert.deepEqual(connection(), original);
  db.exec('BEGIN IMMEDIATE');
  try {
    await assert.rejects(inspectHost(pin,'c_one','wrong'));
    await inspectHost(pin,'c_one',preview.review);
    db.exec('COMMIT');
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); }
  const migrated = connection();
  assert.match(migrated.method_id, /^oauth-[a-f0-9]{32}$/);
  for (const field of ['id','user_id','account_id','credentials_enc','binding_revision']) assert.equal(migrated[field], original[field]);
  const fields = hostFields({id,source:target,manifest:next as PluginManifest});
  const saved = decrypt(one('SELECT settings_enc FROM plugins WHERE id=?',id).settings_enc);
  assert.equal(saved[fields[0].key],'client');
  assert.equal(saved[fields[1].key],'private-value');
  await assert.rejects(inspectHost(pin,'c_one'));
});
