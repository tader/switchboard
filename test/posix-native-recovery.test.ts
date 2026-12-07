import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const platform = process.platform;
const prefix = platform === 'linux' ? 'SWITCHBOARD_LINUX_FIXTURE_' : 'SWITCHBOARD_DARWIN_FIXTURE_';
const provider = process.env[prefix + 'PROVIDER'];
const addon = process.env[prefix + 'ADDON'];
const phase = process.env[prefix + 'PHASE'] ?? 'published';
assert.ok(['published', 'before-dispatch', 'preparing', 'authorized'].includes(phase));
const publishedBeforeExit = phase === 'published';

test(`an installed ${platform} fixture reconciles ${phase} after exact core retirement`, {
  timeout: 45000,
  skip: !['darwin', 'linux'].includes(platform) || !provider || !addon
    ? 'Requires the pinned provider source and a compiled Linux or Darwin addon' : false,
}, async t => {
  const base = await mkdtemp(path.join(await realpath(tmpdir()), `switchboard-${platform}-core-`));
  const stopChildren: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    await Promise.all(stopChildren.map(stop => stop()));
    await rm(base, { recursive: true, force: true });
  });
  const data = path.join(base, 'data');
  const root = path.join(base, 'managed');
  const stage = path.join(base, 'staging');
  const published = path.join(base, 'publication-marker');
  const recoveryUnavailable = path.join(base, 'recovery-unavailable');
  const pluginId = 'posix-recovery-fixture';
  const installed = path.join(data, 'plugins', pluginId);
  const moduleName = 'modules/fixture.node';
  await mkdir(installed, { recursive: true });
  await mkdir(stage, { mode: 0o700 });
  await mkdir(root);
  await cp(path.join(provider!, 'native'), path.join(installed, 'native'), { recursive: true });
  await mkdir(path.join(installed, 'native', 'modules'), { recursive: true });
  const binary = await readFile(addon!);
  await writeFile(path.join(installed, 'native', moduleName), binary);
  await writeFile(path.join(installed, 'native', 'manifest.json'), JSON.stringify({
    protocolVersion: 1,
    targets: [{ platform, arch: process.arch, runtime: platform === 'linux' ? 'linux-glibc' : platform, napiVersion: 8,
      module: moduleName, sha256: createHash('sha256').update(binary).digest('hex') }],
  }));
  await writeFile(path.join(installed, 'plugin.json'), JSON.stringify({
    id: pluginId, name: 'Native recovery fixture', version: '1.0.0', retirementMustSucceed: true, nativeWorkerThreadsOnly: true,
  }));
  await writeFile(path.join(installed, 'filesystem-v1.json'), await readFile(new URL('../server/contracts/filesystem-v1.json', import.meta.url)));
  await writeFile(path.join(installed, 'index.js'), `
    import { appendFile, stat } from 'node:fs/promises';
    import { spawnNativeFolderWorker } from './native/client.ts';
    import { nativeFolderSettings } from './native/folder-settings.ts';
    import { publishInline } from './native/inline-publication.ts';
    import { folderPublicationRecovery } from './native/publication-recovery.ts';
    import spec from './filesystem-v1.json' with { type: 'json' };
    const options = ${JSON.stringify({ roots: [root], privatePaths: [stage], stagingPath: stage })};
    export default async function setup() {
      const worker = await spawnNativeFolderWorker(options);
      const operation = 'filesystem.files.create';
      const schema = spec.operations[operation];
      return {
        dispose: () => worker.close(),
        reconcileFolderPublication: folderPublicationRecovery(options, process.platform, async options => {
          if (await stat(${JSON.stringify(recoveryUnavailable)}).then(() => true, () => false)) {
            throw Error('Recovery worker unavailable');
          }
          return spawnNativeFolderWorker(options);
        }),
        services: [{
          id: ${JSON.stringify(pluginId)}, name: 'Native recovery fixture',
          authMethods: [{ id: 'folder', name: 'Folder', folderSettings: nativeFolderSettings(worker),
            folderDataPlane: true, connect() { throw Error('Use folder settings'); }, authorize() {} }],
          contracts: {
            version: 1, available: () => [operation],
            operations: { [operation]: {
              category: 'filesystem', readOnly: false,
              inputSchema: { ...schema.input, definitions: spec.definitions },
              outputSchema: { ...schema.output, definitions: spec.definitions },
              authorize() {},
              async invoke(args, context) {
                const phase = ${JSON.stringify(phase)};
                const mark = () => appendFile(${JSON.stringify(published)}, context.publicationId + '\\n');
                if (phase === 'before-dispatch') {
                  await mark();
                  return new Promise(() => {});
                }
                const publishing = (phase === 'preparing' || phase === 'authorized') ? { ...worker, async invoke(operation, input) {
                  if (phase === 'authorized' && operation === 'publication.publish') {
                    await mark();
                    return new Promise(() => {});
                  }
                  const value = await worker.invoke(operation, input);
                  if (phase === 'preparing' && operation === 'publication.prepare') {
                    await mark();
                    return new Promise(() => {});
                  }
                  return value;
                }} : worker;
                await publishInline(publishing, 'create', args, context);
                await mark();
                return new Promise(() => {});
              },
            } },
          },
        }],
      };
    }
  `);

  const reserve = createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const address = reserve.address();
  assert.ok(address && typeof address === 'object');
  const { port } = address;
  await new Promise<void>(resolve => reserve.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env, SWITCHBOARD_DATA_DIR: data, SWITCHBOARD_PUBLIC_URL: origin,
    SWITCHBOARD_PORT: String(port), SWITCHBOARD_HOST: '127.0.0.1', SWITCHBOARD_SHARED_CONTRACTS: '1',
    SWITCHBOARD_WATCH_PLUGINS: 'false', SWITCHBOARD_UPDATE_CHECKS: 'false',
    SWITCHBOARD_BUILTIN_PLUGINS_DIR: path.join(base, 'no-builtins'),
  };
  Object.assign(process.env, env);
  const { workerProcessRetired } = await import('../server/plugins/worker-process.ts');
  const database = await import('../server/db.ts');
  (await import('../server/crypto.ts')).initKey();
  database.initDb();
  const { createUser, createSession, setPassword } = await import('../server/users.ts');
  const owner = createUser('fixture-owner', 'admin');
  setPassword(owner.id, 'fixture-password');
  const session = createSession(owner.id);
  database.db.close();

  async function start() {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../server/main.ts', import.meta.url))], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = once(child, 'exit');
    let log = '';
    child.stdout.on('data', value => { log += value; });
    child.stderr.on('data', value => { log += value; });
    const stop = async (signal: NodeJS.Signals = 'SIGTERM') => {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
      return exited;
    };
    stopChildren.push(() => stop('SIGKILL'));
    for (let count = 0; count < 200; count++) {
      if (child.exitCode !== null || child.signalCode !== null) assert.fail(log);
      try {
        if ((await fetch(origin + '/readyz', { signal: AbortSignal.timeout(250) })).ok) return { child, stop };
      } catch { /* Wait for the process to listen. */ }
      await delay(40);
    }
    assert.fail('Core startup timed out: ' + log);
  }

  async function call(url: string, method: string, body?: unknown) {
    const response = await fetch(origin + '/api' + url, {
      method, signal: AbortSignal.timeout(10000), headers: {
        origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
        cookie: 'switchboard_session=' + session,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await response.json() as any;
    assert.ok(response.ok, `${method} ${url} returned ${response.status}: ${JSON.stringify(json)}`);
    return json;
  }

  function query(sql: string, ...args: string[]) {
    const db = new DatabaseSync(path.join(data, 'switchboard.db'));
    try { return db.prepare(sql).get(...args); }
    finally { db.close(); }
  }

  function setIdentity(generation: string, identity: string) {
    const db = new DatabaseSync(path.join(data, 'switchboard.db'));
    try { db.prepare('UPDATE plugin_retirement_fences SET worker_process = ? WHERE plugin_id = ? AND generation = ?')
      .run(identity, pluginId, generation); }
    finally { db.close(); }
  }

  const first = await start();
  const drafts = '/connection-folder-drafts';
  const draft = await call(drafts, 'POST', { serviceId: pluginId, methodId: 'folder' });
  const browse = (location: string) => call(`${drafts}/${draft.draftId}/browse`, 'POST', { location });
  const places = await browse(draft.location);
  const selected = await browse(places.children[0].location);
  const saved = await call('/connections', 'POST', { name: 'Project files', service: pluginId, method: 'folder',
    folderSettings: { draftId: draft.draftId, mutationId: draft.mutationId, selection: selected.selection, allowWrite: platform === "darwin" },
  });
  const id = saved.connection.id;
  if (platform === 'linux') {
    // The test alone enables this already-verified binding. Linux setup keeps write mode unavailable.
    const db = new DatabaseSync(path.join(data, 'switchboard.db'));
    try { db.prepare('UPDATE folder_connection_settings SET allow_write = 1 WHERE connection_id = ?').run(id); }
    finally { db.close(); }
  }
  const rootId = query('SELECT root_id FROM folder_connection_settings WHERE connection_id = ?', id)?.root_id;
  assert.equal(typeof rootId, 'string');
  const invoke = () => call(`/connections/${id}/contracts/v1/call`, 'POST', {
    operation: 'filesystem.files.create', arguments: { rootId, path: ['published.txt'], data: Buffer.from('published once').toString('base64') },
    idempotencyKey: 'fixture-publication',
  });
  const request = invoke().then(() => false, () => true);
  let publicationId: string | undefined;
  for (let count = 0; count < 150 && !publicationId; count++) {
    publicationId = (await readFile(published, 'utf8').catch(() => '')).trim() || undefined;
    if (!publicationId) await delay(40);
  }
  assert.match(publicationId ?? '', /^[a-f0-9]{64}$/);
  const admission = query('SELECT receipt_key,dispatch_authorized FROM folder_publication_admissions WHERE id = ?', publicationId!);
  const durableKey = admission?.receipt_key;
  assert.equal(typeof durableKey, 'string');
  assert.equal(admission?.dispatch_authorized, publishedBeforeExit || phase === 'authorized' ? 1 : 0);
  const visible = path.join(root, 'published.txt');
  const visibleBefore = publishedBeforeExit ? await stat(visible, { bigint: true }) : undefined;
  if (!publishedBeforeExit) await assert.rejects(stat(visible), { code: 'ENOENT' });
  assert.deepEqual(await invoke(), { status: 'uncertain' });

  const fence = query('SELECT generation,worker_process FROM plugin_retirement_fences WHERE plugin_id = ?', pluginId);
  const identity = fence?.worker_process as string;
  const generation = fence?.generation as string;
  assert.equal(JSON.parse(identity).pid, first.child.pid);
  assert.equal(workerProcessRetired(identity), false);
  assert.deepEqual(await first.stop('SIGKILL'), [null, 'SIGKILL']);
  assert.equal(await request, true);
  assert.equal(workerProcessRetired(identity), true);

  const unverifiable = JSON.stringify({ ...JSON.parse(identity), boot: '00000000-0000-0000-0000-000000000000' });
  setIdentity(generation, unverifiable);
  const blocked = await start();
  await assert.rejects(invoke, /returned 403.*contract_binding_unavailable/);
  assert.equal(query('SELECT worker_process FROM plugin_retirement_fences WHERE generation = ?', generation)?.worker_process, unverifiable);
  await blocked.stop();
  setIdentity(generation, identity);

  if (phase === 'preparing') {
    await writeFile(recoveryUnavailable, '');
    const unavailable = await start();
    await assert.rejects(invoke, /returned 503.*source_unavailable/);
    assert.ok(query('SELECT id FROM folder_publication_admissions WHERE id = ?', publicationId!));
    assert.ok(await stat(path.join(stage, 'stage-' + publicationId)));
    await unavailable.stop();
    await rm(recoveryUnavailable);
  }
  if (platform === 'linux' && (phase === 'authorized' || phase === 'published')) {
    // Hide the native journal through one restart, then restore it. An
    // unresolved worker result must preserve the admission and stage.
    const journal = path.join(stage, 'evidence-' + publicationId);
    await rename(journal, journal + '.held');
    const unresolved = await start();
    assert.deepEqual(await invoke(), { status: 'uncertain' });
    assert.ok(query('SELECT id FROM folder_publication_admissions WHERE id = ?', publicationId!));
    if (!publishedBeforeExit) assert.ok(await stat(path.join(stage, 'stage-' + publicationId)));
    await unresolved.stop();
    await rename(journal + '.held', journal);
  }
  if (platform === 'linux' && phase === 'before-dispatch') {
    // An empty replacement staging directory cannot establish absence.
    await rename(stage, stage + '.held');
    await mkdir(stage, { mode: 0o700 });
    const replaced = await start();
    await assert.rejects(invoke, /returned 503.*source_unavailable/);
    assert.ok(query('SELECT id FROM folder_publication_admissions WHERE id = ?', publicationId!));
    await replaced.stop();
    await rm(stage, { recursive: true });
    await rename(stage + '.held', stage);
  }
  await start();
  if (platform === 'darwin' && phase === 'before-dispatch') {
    await assert.rejects(invoke, /returned 503.*source_unavailable/);
    assert.ok(query('SELECT id FROM folder_publication_admissions WHERE id = ?', publicationId!));
    assert.equal((await readFile(published, 'utf8')).trim(), publicationId);
    return;
  }
  if (publishedBeforeExit) assert.deepEqual(await invoke(), { status: 'uncertain' });
  else await assert.rejects(invoke, /returned 503.*source_unavailable/);
  const pending = (await call(`/connections/${id}`, 'DELETE')).accessChange;
  const confirm = () => call(`/connection-folder-access-changes/${pending.id}/confirm`, 'POST', { affectedRevision: pending.affectedRevision });
  assert.equal((await confirm()).state, 'confirmed');
  assert.equal(query('SELECT state FROM folder_publication_settlements WHERE id = ?', publicationId!)?.state, publishedBeforeExit ? 'completed' : 'fenced');
  assert.equal(query('SELECT id FROM folder_publication_admissions WHERE id = ?', publicationId!), undefined);
  const receipt = query('SELECT result FROM contract_receipts WHERE connection = ? AND key = ?', id, String(durableKey));
  assert.ok(receipt);
  assert.equal(query('SELECT generation FROM plugin_retirement_fences WHERE generation = ?', generation), undefined);
  if (visibleBefore) {
    assert.equal((await stat(visible, { bigint: true })).ino, visibleBefore.ino);
    assert.equal(await readFile(visible, 'utf8'), 'published once');
  } else {
    assert.equal(JSON.parse(String(receipt.result)).status, 'rejected');
    await assert.rejects(stat(visible), { code: 'ENOENT' });
    await assert.rejects(stat(path.join(stage, 'stage-' + publicationId)), { code: 'ENOENT' });
    await assert.rejects(stat(path.join(stage, 'fenced-' + publicationId)), { code: 'ENOENT' });
  }
  assert.equal((await readFile(published, 'utf8')).trim(), publicationId);
});
