// Offline conversion and staged upgrades. Only the reviewed Deno worker sees
// the legacy bytes, and only after approval of this exact source and snapshot.
import { createHash } from 'node:crypto';
import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.ts';
import { db, one, openCurrentDb, run } from '../db.ts';
import { initKey, encrypt, decrypt, sha256 } from '../crypto.ts';
import { bindingStorageKey } from '../local-clients.ts';
import { lockInstance } from '../updates/instance-lock.ts';
import { isolatedPackage } from './sandbox/approval.ts';
import { runIsolated } from './sandbox/run.ts';
import { storageFor } from './sandbox/storage.ts';
import { localOperations } from './sandbox/local.ts';
import { isolatedInstance } from './sandbox/instance.ts';
import { connectionStamp, recoveryKey } from './upgrade-settings.ts';
import { validateManifest } from './manager.ts';
import { validateViews } from '../view-schema.ts';

class MigrationError extends Error {}

function regular(path: string, max: number) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > max) throw Error();
  return readFileSync(path);
}

function inspect(plugin: string, id: string) {
  const row = one(
    `SELECT * FROM connections WHERE id=? AND service_id=? AND method_id!='isolated'
    AND status='ok' AND peer_id IS NULL AND credential_id IS NULL AND browser_profile_id IS NULL`,
    id,
    plugin,
  );
  if (
    !row?.binding_revision ||
    !row.account_id ||
    !row.account_label ||
    decrypt(row.policy_identity_enc) !== JSON.stringify([plugin, row.method_id, row.account_id, row.account_id]) ||
    Object.keys(decrypt(row.config_enc) ?? {}).length ||
    Object.keys(decrypt(row.credentials_enc) ?? {}).length
  )
    throw Error();
  const key = bindingStorageKey(plugin, row);
  const root = config.dataDir;
  for (const parent of ['plugins', 'plugin-data']) {
    if (!lstatSync(join(root, parent)).isDirectory() || !lstatSync(join(root, parent, plugin)).isDirectory()) throw Error();
  }
  const dir = join(root, 'plugins', plugin);
  const manifest = JSON.parse(regular(join(dir, 'plugin.json'), 700000).toString());
  validateManifest(manifest);
  const installed = one('SELECT enabled,source FROM plugins WHERE id=?', plugin);
  if (manifest.id !== plugin || (installed && !installed.enabled) || manifest.dependencies?.length) throw Error();
  const source = installed?.source ? JSON.parse(installed.source) : undefined;
  const pkg = isolatedPackage(dir, manifest, source);
  if (
    !pkg.bundle ||
    pkg.review.requiresReview ||
    pkg.previous?.digest !== pkg.digest ||
    pkg.declaration.optional.length ||
    pkg.declaration.required.length !== 1 ||
    pkg.declaration.required[0].type !== 'storage'
  )
    throw new MigrationError('Approve the installed storage-only package before migration.');
  const file = join(root, 'plugin-data', plugin, key + '.db');
  for (const suffix of ['-wal', '-shm', '-journal'])
    if (lstatSync(file + suffix, { throwIfNoEntry: false }))
      throw new MigrationError('The source has SQLite sidecars. Close the source cleanly and retry.');
  const bytes = regular(file, 32 * 1024 * 1024);
  const fingerprint = createHash('sha256').update(bytes).digest('hex');
  const review = sha256(
    JSON.stringify([
      id,
      row.user_id,
      row.account_id,
      row.method_id,
      key,
      pkg.identity,
      pkg.digest,
      pkg.previous,
      fingerprint,
    ]),
  );
  return { row, key, pkg, bytes, review, manifest, dir, source };
}

async function runImporter(snapshot: ReturnType<typeof inspect>) {
  const { row, key, pkg, bytes, manifest, dir, source } = snapshot;
  const plugin = manifest.id;
  const worker = { source: pkg.code, bundle: pkg.bundle };
  const instance = await isolatedInstance({
    id: plugin,
    dir,
    manifest,
    source,
    origin: 'installed',
    overridesBuiltin: false,
    enabled: true,
    status: 'active',
    services: [],
    logs: [],
  });
  try {
    const service = instance.services?.[0];
    if (!service || !localOperations.has(service) || !service.authMethods.some((m) => m.id === 'isolated')) throw Error();
    validateViews(service);
  } finally {
    await instance.dispose?.();
  }
  let batch: unknown;
  const ready = await runIsolated({
    ...worker,
    migration: { key, bytes },
    timeoutMs: 15000,
    args: { action: 'migrate', method: row.method_id, storageKey: key, features: [] },
    storage(message) {
      const part = message as { area: string; op: string };
      if (batch || part.area !== 'persistent' || part.op !== 'batch') throw Error();
      batch = message;
      return true;
    },
  });
  if (!batch || ready !== true) throw Error();
  return batch;
}

function bind(plugin: string, id: string, row: ReturnType<typeof inspect>['row'], identity: string) {
  const sourceBinding = sha256(identity);
  const result = run(
    `UPDATE connections SET method_id='isolated',config_enc=?,policy_identity_enc=?,updated_at=?
    WHERE id=? AND binding_revision=? AND method_id=?`,
    encrypt({ sourceBinding }),
    encrypt(JSON.stringify([plugin, 'isolated', row.account_id, sourceBinding])),
    Date.now(),
    id,
    row.binding_revision,
    row.method_id,
  );
  if (result.changes !== 1) throw Error();
}

// The automatic path only accepts records pinned by this same-source upgrade.
// A manually reviewed offline migration remains available for earlier installs.
function reviewed(plugin: string, id: string) {
  const snapshot = inspect(plugin, id);
  const { source, row } = snapshot;
  const records = decrypt(one('SELECT settings_enc FROM plugins WHERE id=?', plugin).settings_enc)?.[recoveryKey];
  const last = Array.isArray(records) ? records.at(-1) : undefined;
  if (
    !source?.repo ||
    !source.commit ||
    !last?.source?.commit ||
    last.source.repo.toLowerCase() !== source.repo.toLowerCase() ||
    last.source.path !== source.path ||
    last.destination?.repo !== source.repo ||
    last.destination.path !== source.path ||
    last.destination.commit !== source.commit ||
    !last.connections?.includes(connectionStamp(row))
  ) {
    throw new MigrationError('The original connection or package changed. Review the migration offline.');
  }
  return snapshot;
}

// Run workers before opening the shared transaction. Each output is validated
// in a private directory with the same storage rules as the live destination.
export async function prepareLocalBatch(plugin: string, ids: string[]) {
  if (
    !/^[a-z][a-z0-9-]{0,95}$/.test(plugin) ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => !/^c_[a-zA-Z0-9_-]+$/.test(id))
  )
    throw new MigrationError('Invalid local migration.');
  const root = mkdtempSync(join(config.dataDir, '.local-upgrade-'));
  const staged: { id: string; review: string; file: string; name: string }[] = [];
  const created: string[] = [];
  function cleanup(committed: boolean) {
    // A transient cleanup error after COMMIT must never roll back the package
    // while leaving connections bound to its new method.
    for (const file of committed ? [root] : [...created, root]) {
      try {
        rmSync(file, { recursive: file === root, force: true, maxRetries: 3 });
      } catch {
        console.warn('Local upgrade cleanup incomplete. Check the instance storage before retrying.');
      }
    }
  }
  try {
    for (const id of ids) {
      const snapshot = reviewed(plugin, id);
      const batch = await runImporter(snapshot);
      const dir = join(root, String(staged.length));
      const store = storageFor(dir, snapshot.pkg.identity, snapshot.row.user_id, id, true);
      if (store(batch) !== true) throw new MigrationError('Invalid local snapshot.');
      const [name, ...extra] = readdirSync(join(dir, 'isolated-persistent'));
      if (extra.length || !/^[a-f0-9]{64}\.db$/.test(name)) throw new MigrationError('Incomplete local snapshot.');
      staged.push({ id, review: snapshot.review, name, file: join(dir, 'isolated-persistent', name) });
    }
  } catch (e) {
    cleanup(false);
    throw e;
  }

  return {
    cleanup,
    apply() {
      if (!db.isTransaction) throw new MigrationError('Missing migration transaction.');
      const dir = join(config.dataDir, 'isolated-persistent');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!lstatSync(dir).isDirectory()) throw new MigrationError('Invalid destination.');
      for (const item of staged) {
        const { review, row, pkg } = reviewed(plugin, item.id);
        if (review !== item.review) throw new MigrationError('The source changed during migration.');
        const dest = join(dir, item.name);
        for (const suffix of ['', '-wal', '-shm', '-journal'])
          if (lstatSync(dest + suffix, { throwIfNoEntry: false }))
            throw new MigrationError('Existing storage requires offline review.');
        copyFileSync(item.file, dest, constants.COPYFILE_EXCL);
        created.push(dest);
        bind(plugin, item.id, row, pkg.identity);
      }
    },
  };
}

export async function migrateLocalBatch(plugin: string, ids: string[]) {
  const batch = await prepareLocalBatch(plugin, ids);
  let committed = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      batch.apply();
      db.exec('COMMIT');
      committed = true;
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
    }
  } finally {
    batch.cleanup(committed);
  }
}

async function convert(plugin: string, id: string, approved?: string) {
  const snapshot = inspect(plugin, id);
  const { row, pkg, bytes, review } = snapshot;
  if (!approved) {
    console.log(
      JSON.stringify({
        plugin,
        connection: id,
        source: JSON.parse(pkg.identity),
        digest: pkg.digest,
        bytes: bytes.length,
        access: 'Read a copy of this connection database and initialize persistent storage',
        review,
      }),
    );
    return;
  }
  if (review !== approved) throw new MigrationError('Review code no longer matches. Preview the connection again.');
  const batch = await runImporter(snapshot);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (inspect(plugin, id).review !== approved) throw Error();
    const store = storageFor(config.dataDir, pkg.identity, row.user_id, id, true);
    if (store(batch) !== true)
      throw new MigrationError('Destination differs from the proposed snapshot. No connection changed.');
    bind(plugin, id, row, pkg.identity);
    db.exec('COMMIT');
    console.log('Connection migrated. The original database was preserved.');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

async function main() {
  const [plugin, id, flag, approval, ...extra] = process.argv.slice(2);
  if (
    !plugin ||
    !id ||
    !/^[a-z][a-z0-9-]{0,95}$/.test(plugin) ||
    !/^c_[a-zA-Z0-9_-]+$/.test(id) ||
    extra.length ||
    (flag !== undefined && (flag !== '--apply' || !approval || !/^[a-f0-9]{64}$/.test(approval)))
  )
    throw new MigrationError('Usage: npm run migrate:local -- PLUGIN CONNECTION [--apply REVIEW_CODE]');
  if (!config.secretKey) regular(join(config.dataDir, 'secret.key'), 1024);
  const release = lockInstance(config.dataDir);
  try {
    initKey();
    openCurrentDb(!approval);
    try {
      await convert(plugin, id, approval);
    } finally {
      db.close();
    }
  } finally {
    release();
  }
}
if (import.meta.main)
  main().catch((error) => {
    if (error instanceof MigrationError) console.error(error.message);
    console.error(
      'Migration stopped. Check the instance lock, current schema, approved storage-only package, legacy binding, source files and review code.',
    );
    process.exitCode = 1;
  });
