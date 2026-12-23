// Offline conversion of one connection. Only the reviewed Deno worker sees
// the legacy bytes, and only after approval of this exact source and snapshot.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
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
    if (!lstatSync(join(root, parent)).isDirectory() || !lstatSync(join(root, parent, plugin)).isDirectory())
      throw Error();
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

async function convert(plugin: string, id: string, approved?: string) {
  const { row, key, pkg, bytes, review, manifest, dir, source } = inspect(plugin, id);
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
    if (!service || !localOperations.has(service) || !service.authMethods.some((m) => m.id === 'isolated'))
      throw Error();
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
  db.exec('BEGIN IMMEDIATE');
  try {
    if (inspect(plugin, id).review !== approved) throw Error();
    const store = storageFor(config.dataDir, pkg.identity, row.user_id, id, true);
    if (store(batch) !== true)
      throw new MigrationError('Destination differs from the proposed snapshot. No connection changed.');
    const sourceBinding = sha256(pkg.identity);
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
main().catch((error) => {
  if (error instanceof MigrationError) console.error(error.message);
  console.error(
    'Migration stopped. Check the instance lock, current schema, approved storage-only package, legacy binding, source files and review code.',
  );
  process.exitCode = 1;
});
