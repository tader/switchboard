import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('live prepare and discard failures keep cleanup durable until verified recovery', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'folder-cleanup-'));
  process.env.SWITCHBOARD_DATA_DIR = dir;
  process.env.SWITCHBOARD_SHARED_CONTRACTS = '1';
  process.env.SWITCHBOARD_BUILTIN_PLUGINS_DIR = path.join(dir, 'no-builtins');
  process.env.SWITCHBOARD_WATCH_PLUGINS = 'false';
  const database = await import('../server/db.ts');
  const { initKey, encrypt } = await import('../server/crypto.ts');
  const { createUser } = await import('../server/users.ts');
  const { plugins } = await import('../server/plugins/manager.ts');
  const { callContract } = await import('../server/contracts/engine.ts');
  const { filesystemOperations } = await import('../server/contracts/filesystem-schema.ts');
  const { recoverFolderAccessChange } = await import('../server/folder-root-access.ts');
  const { recordFolderAccessChange } = await import('../server/folder-access-changes.ts');
  initKey();
  database.initDb();
  const owner = createUser('cleanup-owner', 'user');
  const pluginId = 'cleanup-fixture';
  const connectionId = 'cleanup-connection';
  let invocations = 0;
  let denyFinalCheck = false;
  let cleanupAvailable = false;
  let reclaimed = 0;
  const staged = new Map<string, { file: string; ino: number; dev: number }>();
  const operation = 'filesystem.files.create';
  // Synthetic private payloads exercise the core lifecycle, not OS containment.
  const fixture = {
    service: {
      id: pluginId, name: 'Cleanup fixture',
      authMethods: [{ id: 'fixture', name: 'Fixture', folderDataPlane: true, connect() { return { credentials: {} }; }, authorize() {} }],
      contracts: { version: 1, available: () => [operation], operations: {
        [operation]: {
          category: 'filesystem', readOnly: false, ...filesystemOperations[operation], authorize() {},
          async invoke(args: any, ctx: any) {
            invocations++;
            const file = path.join(dir, ctx.publicationId);
            await writeFile(file, 'private staged bytes', { flag: 'wx' });
            const identity = await stat(file);
            staged.set(ctx.publicationId, { file, ino: identity.ino, dev: identity.dev });
            if (args.path[0] === 'lost-prepare') throw Error('Prepare reply lost');
            try {
              denyFinalCheck = true;
              await ctx.checkAccess();
              assert.fail('Final check should deny publication');
            } catch (error: any) {
              assert.equal(error.message, 'Final access check denied');
              // The provider cannot acknowledge reclamation after discard fails.
              throw Object.assign(Error('Discard failed'), { code: 'source_unavailable', definitive: true });
            } finally { denyFinalCheck = false; }
          },
        },
      } },
    },
    async recover(request: { publicationId: string; currentBinding: unknown }) {
      if (!cleanupAvailable) return 'unresolved';
      assert.deepEqual(request.currentBinding, { identity: 'original-folder' });
      const payload = staged.get(request.publicationId)!;
      const identity = await stat(payload.file);
      assert.equal(identity.ino, payload.ino);
      assert.equal(identity.dev, payload.dev);
      await unlink(payload.file);
      reclaimed++;
      return 'fenced';
    },
  };
  Object.assign(globalThis, { __folderCleanupFixture: fixture });
  const pluginDir = path.join(dir, 'plugins', pluginId);
  await mkdir(pluginDir, { recursive: true });
  await writeFile(path.join(pluginDir, 'plugin.json'), JSON.stringify({
    id: pluginId, name: 'Cleanup fixture', version: '1.0.0', retirementMustSucceed: true,
  }));
  await writeFile(path.join(pluginDir, 'index.js'), `export default () => ({
    services: [globalThis.__folderCleanupFixture.service],
    reconcileFolderPublication(request) { return globalThis.__folderCleanupFixture.recover(request); },
    dispose() {}
  });`);
  t.after(async () => {
    await plugins.stop();
    database.db.close();
    Reflect.deleteProperty(globalThis, '__folderCleanupFixture');
    await rm(dir, { recursive: true, force: true });
  });
  await plugins.start();
  database.run(`INSERT INTO connections(id,user_id,service_id,method_id,name,config_enc,credentials_enc,created_at,updated_at)
    VALUES(?,? ,?,'fixture','Folder',?,?,0,0)`, connectionId, owner.id, pluginId, encrypt({}), encrypt({ identity: 'original-folder' }));
  database.run(`INSERT INTO folder_connection_settings(connection_id,revision,allow_write,display_label,provider_id,root_id)
    VALUES(?,'original',1,'Project files',?,'root')`, connectionId, pluginId);
  const access = { user: owner, principal: 'session:fixture', check() {
    if (denyFinalCheck) throw Error('Final access check denied');
  } };
  const auth = { state: () => ({ status: 'idle' as const, lastSuccess: null, nextAllowed: 0 }), pauseAuthentication() {} };
  const publish = (name: string) => callContract(access, connectionId, {
    operation, arguments: { rootId: 'root', path: [name], data: '' }, idempotencyKey: name,
  }, new AbortController().signal, undefined, auth);
  assert.deepEqual(await publish('lost-prepare'), { status: 202, result: { status: 'uncertain' } });
  await assert.rejects(publish('failed-discard'), /source_unavailable/);
  const admissions = database.all<{ id: string; receipt_key: string; dispatch_authorized: number }>('SELECT * FROM folder_publication_admissions');
  assert.equal(admissions.length, 2);
  assert.ok(admissions.every(row => row.dispatch_authorized === 0));
  assert.deepEqual(await publish('lost-prepare'), { status: 202, result: { status: 'uncertain' } });
  await assert.rejects(publish('failed-discard'), /source_unavailable/);
  assert.equal(invocations, 2, 'used keys never prepare again');
  const change = recordFolderAccessChange(owner.id, connectionId, 'Project files', 'reduce', 'original', true);
  database.run("UPDATE folder_connection_settings SET revision = 'revised' WHERE connection_id = ?", connectionId);
  const confirm = () => recoverFolderAccessChange(owner.id, change.id, 'original', () => {});
  assert.deepEqual(await confirm(), { state: 'pending' });
  await plugins.stop();
  database.db.close();
  database.initDb();
  await plugins.start();
  assert.deepEqual(await confirm(), { state: 'pending' });
  assert.equal(database.one('SELECT COUNT(*) n FROM folder_publication_admissions').n, 2);
  for (const payload of staged.values()) assert.equal((await stat(payload.file)).size, 20);
  cleanupAvailable = true;
  assert.deepEqual(await confirm(), { state: 'confirmed' });
  assert.equal(database.one('SELECT COUNT(*) n FROM folder_publication_admissions').n, 0);
  assert.equal(database.one('SELECT COUNT(*) n FROM folder_publication_settlements').n, 2);
  assert.equal(reclaimed, 2);
  assert.deepEqual(await confirm(), { state: 'confirmed' });
  assert.equal(reclaimed, 2, 'verified cleanup settles each admission exactly once');
  await assert.rejects(publish('lost-prepare'), /source_unavailable/);
  await assert.rejects(publish('failed-discard'), /source_unavailable/);
  assert.equal(invocations, 2);
});
