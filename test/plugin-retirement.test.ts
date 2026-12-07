import { spawn } from 'node:child_process';
import { once } from 'node:events';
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
  const { initKey, encrypt } = await import('../server/crypto.ts');
  const { plugins } = await import('../server/plugins/manager.ts');
  initKey();
  database.initDb();
  const { recoverFolderAccessChange } = await import('../server/folder-root-access.ts');
  const { createUser } = await import('../server/users.ts');
  const ownerId = createUser('folder-owner', 'user').id;
  const version = database.one('PRAGMA user_version').user_version;
  database.db.exec(`DROP TABLE folder_publication_settlements;
    ALTER TABLE folder_publication_admissions DROP COLUMN dispatch_authorized;
    ALTER TABLE folder_publication_admissions DROP COLUMN provider_generation;
    DROP TABLE received_folder_peer_grants;
    DROP TABLE received_folder_token_grants;
    ALTER TABLE folder_access_changes DROP COLUMN recovery_after;
    ALTER TABLE plugin_retirement_fences DROP COLUMN worker_process;
    PRAGMA user_version = ${version - 4}`);
  database.run(`INSERT INTO folder_access_changes(id,user_id,connection_id,label,kind,created_at,affected_revision,direct_only)
    VALUES('historical',?,'previous-folder','Folder','disconnect',0,'previous-revision',0),
      ('unknown',?,'unknown-folder','Folder','disconnect',0,'previous-revision',0)`, ownerId, ownerId);
  database.run(`INSERT INTO folder_publication_admissions(id,connection_id,revision,provider_id,root_id,principal)
    VALUES('proof','previous-folder','previous-revision','fixture-native','root','session:owner')`);
  database.db.close();
  database.initDb();
  assert.equal(database.one("SELECT direct_only FROM folder_access_changes WHERE id = 'historical'").direct_only, 1);
  assert.equal(database.one("SELECT direct_only FROM folder_access_changes WHERE id = 'unknown'").direct_only, 0);
  assert.deepEqual(await recoverFolderAccessChange(ownerId, 'historical', 'previous-revision', () => {}), { state: 'pending' });
  database.run("DELETE FROM folder_publication_admissions WHERE id = 'proof'");
  assert.deepEqual(await recoverFolderAccessChange(ownerId, 'historical', 'previous-revision', () => {}), { state: 'confirmed' });
  const id = 'fixture-native';
  const pluginDir = path.join(dir, 'plugins', id);
  await mkdir(pluginDir, { recursive: true });
  await writeFile(path.join(pluginDir, 'plugin.json'), JSON.stringify({ id, name: 'Native fixture', version: '1.0.0', retirementMustSucceed: true }));
  let recoveries = 0;
  let cleanupAvailable = false;
  const recovery = (request: { publicationId: string; currentBinding: unknown }) => {
    if (request.publicationId === 'cleanup-obligation') return cleanupAvailable ? 'fenced' : 'unresolved';
    if (request.publicationId.startsWith('blocked-')) return 'unresolved';
    assert.deepEqual(request.currentBinding, { identity: 'original-folder' });
    recoveries++;
    return 'completed';
  };
  Object.assign(globalThis, { __nativeRecoveryFixture: recovery });
  t.after(() => { Reflect.deleteProperty(globalThis, '__nativeRecoveryFixture'); });
  const source = (fail: boolean) => `export default () => ({
    async reconcileFolderPublication(request) { return globalThis.__nativeRecoveryFixture(request); },
    dispose() { if (${fail}) throw new Error('Worker exited before acknowledging retirement'); },
    services: [{ id: 'fixture-native', name: 'Native fixture', authMethods: [{ id: 'fixture', name: 'Fixture', connect() { return { credentials: {} }; }, authorize() {} }] }]
  });`;
  await writeFile(path.join(pluginDir, 'index.js'), source(false));
  t.after(async () => { await plugins.stop(); database.db.close(); await rm(dir, { recursive: true, force: true }); });
  await plugins.start();
  assert.ok(plugins.service(id));
  const publishingGeneration = plugins.folderGeneration(id)!;
  database.run(`INSERT INTO folder_access_changes(id,user_id,connection_id,label,kind,created_at,affected_revision,direct_only)
    VALUES('change',?,'removed-folder','Folder','disconnect',0,'revision',1)`, ownerId);
  database.run(`INSERT INTO folder_publication_admissions(id,connection_id,revision,provider_id,provider_generation,binding_enc)
    VALUES('original-admission','removed-folder','revision',?,?,?)`, id, publishingGeneration, encrypt({ identity: 'original-folder' }));
  database.run("INSERT INTO folder_access_change_admissions VALUES('change','original-admission')");
  const confirm = () => recoverFolderAccessChange(ownerId, 'change', 'revision', () => {});
  assert.deepEqual(await confirm(), { state: 'pending' });
  assert.equal(recoveries, 0);
  await writeFile(path.join(pluginDir, 'index.js'), source(true));
  await plugins.reload([id]);
  assert.ok(plugins.service(id), 'confirmed retirement allows the next generation');
  assert.notEqual(plugins.folderGeneration(id), publishingGeneration);
  assert.deepEqual(await confirm(), { state: 'confirmed' });
  assert.equal(recoveries, 1);
  assert.equal(database.one("SELECT state FROM folder_publication_settlements WHERE id = 'original-admission'").state, 'completed');
  assert.equal(database.one("SELECT 1 FROM folder_publication_admissions WHERE id = 'original-admission'"), undefined);
  assert.deepEqual(await confirm(), { state: 'confirmed' });
  assert.equal(recoveries, 1);
  database.run(`INSERT INTO folder_access_changes(id,user_id,connection_id,label,kind,created_at,affected_revision,direct_only)
    VALUES('paged',?,'paged-folder','Folder','disconnect',0,'revision',1)`, ownerId);
  for (const publicationId of [...Array.from({ length: 32 }, (_, i) => 'blocked-' + i), 'later-admission']) {
    database.run(`INSERT INTO folder_publication_admissions(id,connection_id,revision,provider_id,provider_generation,binding_enc)
      VALUES(?,'paged-folder','revision',?,?,?)`, publicationId, id, publishingGeneration, encrypt({ identity: 'original-folder' }));
    database.run("INSERT INTO folder_access_change_admissions VALUES('paged',?)", publicationId);
  }
  const confirmPage = () => recoverFolderAccessChange(ownerId, 'paged', 'revision', () => {});
  assert.deepEqual(await confirmPage(), { state: 'pending' });
  assert.equal(recoveries, 1);
  database.db.close();
  database.initDb();
  assert.deepEqual(await confirmPage(), { state: 'pending' });
  assert.equal(recoveries, 2);
  assert.equal(database.one("SELECT state FROM folder_publication_settlements WHERE id = 'later-admission'").state, 'completed');
  assert.deepEqual(await confirmPage(), { state: 'pending' });
  assert.equal(recoveries, 2);

  assert.equal(await plugins.recoverFolderPublication(id, publishingGeneration, {
    publicationId: 'blocked-cleanup', currentBinding: { identity: 'original-folder' },
  }, true), 'not-dispatched', 'unresolved cleanup is not a native fence');
  assert.equal(await plugins.recoverFolderPublication(id, publishingGeneration, {
    publicationId: 'blocked-authorized', currentBinding: { identity: 'original-folder' },
  }, false), undefined, 'authorized publication still requires native evidence');

  const { recoverFolderReceipt } = await import('../server/folder-root-access.ts');
  const { ContractStore } = await import('../server/contracts/store.ts');
  new ContractStore(database.db).intent('active-folder', 'cleanup-key', {});
  database.run(`INSERT INTO folder_publication_admissions
    (id,connection_id,revision,provider_id,provider_generation,binding_enc,dispatch_authorized,receipt_key)
    VALUES('cleanup-obligation','active-folder','revision',?,?,?,0,'cleanup-key')`,
    id, publishingGeneration, encrypt({ identity: 'original-folder' }));
  const recoverCleanup = () => recoverFolderReceipt('active-folder', 'cleanup-key', () => {});
  await recoverCleanup();
  assert.ok(database.one("SELECT 1 FROM folder_publication_admissions WHERE id = 'cleanup-obligation'"));
  assert.equal(JSON.parse(database.one("SELECT result FROM contract_receipts WHERE key = 'cleanup-key'").result).code, 'source_unavailable');
  database.db.close();
  database.initDb();
  await recoverCleanup();
  assert.ok(database.one("SELECT 1 FROM folder_publication_admissions WHERE id = 'cleanup-obligation'"));
  cleanupAvailable = true;
  await recoverCleanup();
  assert.equal(database.one("SELECT 1 FROM folder_publication_admissions WHERE id = 'cleanup-obligation'"), undefined);
  assert.equal(database.one("SELECT state FROM folder_publication_settlements WHERE id = 'cleanup-obligation'").state, 'fenced');

  const unconfirmedGeneration = plugins.folderGeneration(id)!;
  await writeFile(path.join(pluginDir, 'index.js'), source(false));
  await plugins.reload([id]);
  assert.equal(plugins.service(id), undefined);
  assert.match(plugins.plugins.get(id)?.error ?? '', /retirement was not confirmed/);
  database.db.close();
  database.initDb();
  await plugins.reload([id]);
  assert.equal(plugins.service(id), undefined, 'an unresolved generation remains fenced across database reopen');
  assert.equal(await plugins.recoverFolderPublication(id, unconfirmedGeneration, {
    publicationId: 'original-admission', currentBinding: { identity: 'original-folder' },
  }), undefined);
  assert.equal(recoveries, 2);
  assert.ok(database.one('SELECT 1 FROM plugin_retirement_fences WHERE plugin_id = ? AND generation = ?', id, unconfirmedGeneration));

  if (process.platform === 'linux') {
    const { workerProcessIdentity, workerProcessRetired } = await import('../server/plugins/worker-process.ts');
    if (workerProcessIdentity()) {
      // The exact worker-thread host publishes its identity and exits abruptly.
      const childSource = `import { workerProcessIdentity } from ${JSON.stringify(new URL('../server/plugins/worker-process.ts', import.meta.url).href)};
        import { Worker } from 'node:worker_threads';
        const worker = new Worker('setInterval(() => {}, 1000)', { eval: true });
        worker.once('online', () => console.log(workerProcessIdentity()));`;
      const child = spawn(process.execPath, ['--input-type=module', '-e', childSource]);
      const exited = once(child, 'exit');
      try {
        const [raw] = await Promise.race([
          once(child.stdout, 'data'),
          exited.then(() => { throw Error('Crash fixture exited before worker startup'); }),
        ]);
        const identity = String(raw).trim();
        const processIdentity = JSON.parse(identity);
        assert.equal(processIdentity.pid, child.pid);
        const incomparable = JSON.stringify({ ...processIdentity, timeNamespace: 'time:[0]', start: '0' });
        assert.equal(workerProcessRetired(incomparable), false);
        assert.equal(workerProcessRetired(JSON.stringify({ ...processIdentity, start: Number(processIdentity.start) })), false);
        assert.equal(workerProcessRetired(JSON.stringify({ ...processIdentity, start: '0' + processIdentity.start })), false);
        const crashId = 'crash-fixture';
        const crashDir = path.join(dir, 'plugins', crashId);
        await mkdir(crashDir);
        await writeFile(path.join(crashDir, 'plugin.json'), JSON.stringify({
          id: crashId, name: 'Crash fixture', version: '1.0.0', retirementMustSucceed: true, nativeWorkerThreadsOnly: true,
        }));
        await writeFile(path.join(crashDir, 'index.js'), source(false).replaceAll(id, crashId));
        database.run('INSERT INTO plugin_retirement_fences(plugin_id,generation,worker_process) VALUES(?,?,?)', crashId, 'crashed', identity);
        database.run(`INSERT INTO folder_access_changes(id,user_id,connection_id,label,kind,created_at,affected_revision,direct_only)
          VALUES('crash-change',?,'crash-folder','Folder','disconnect',0,'revision',1)`, ownerId);
        database.run(`INSERT INTO folder_publication_admissions(id,connection_id,revision,provider_id,provider_generation,binding_enc)
          VALUES('crash-admission','crash-folder','revision',?,'crashed',?)`, crashId, encrypt({ identity: 'original-folder' }));
        database.run("INSERT INTO folder_access_change_admissions VALUES('crash-change','crash-admission')");
        const confirmCrash = () => recoverFolderAccessChange(ownerId, 'crash-change', 'revision', () => {});
        await plugins.reload([crashId]);
        assert.match(plugins.plugins.get(crashId)?.error ?? '', /retirement was not confirmed/);
        assert.deepEqual(await confirmCrash(), { state: 'pending' });
        child.kill('SIGKILL');
        await exited;
        database.db.close();
        database.initDb();
        await plugins.reload([crashId]);
        assert.equal(plugins.plugins.get(crashId)?.status, 'active');
        assert.equal(database.one('SELECT 1 FROM plugin_retirement_fences WHERE plugin_id = ? AND generation = ?', crashId, 'crashed'), undefined);
        assert.ok(database.one('SELECT 1 FROM plugin_retirement_fences WHERE plugin_id = ?', crashId));
        assert.deepEqual(await confirmCrash(), { state: 'confirmed' });
        assert.equal(database.one("SELECT state FROM folder_publication_settlements WHERE id = 'crash-admission'").state, 'completed');
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exited;
      }
    }
  }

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
