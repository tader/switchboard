import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as tar from 'tar';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-contract-packages-'));
process.env.SWITCHBOARD_DATA_DIR = root;
process.env.SWITCHBOARD_SHARED_CONTRACTS = '1';
process.env.SWITCHBOARD_WATCH_PLUGINS = 'false';

const { initDb } = await import('../server/db.ts');
const { initKey } = await import('../server/crypto.ts');
const { canonical } = await import('../server/contracts/store.ts');
const { resolveContract } = await import('../server/contracts/registry.ts');
const { plugins } = await import('../server/plugins/manager.ts');
const { activeGeneration } = await import('../server/plugins/contract-packages.ts');
const { applyPlan, install, previewInstall, previewInstalls, rollbackContract, uninstall } = await import('../server/plugins/github.ts');

const key = generateKeyPairSync('ed25519');
const publishers = [{ id: 'example', prefixes: ['example'], key: key.publicKey.export({ type: 'spki', format: 'pem' }) }];
const releases: { release: object; signature: string }[] = [];
const archives = new Map<string, Buffer>();
const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const trustFile = path.join(root, 'contract-trust.json');
const repo = 'example/contracts';
const saveTrust = (trusted = releases, authority = publishers) =>
  fs.writeFileSync(trustFile, JSON.stringify({ publishers: authority, releases: trusted }));

async function fixture(sequence: number, options: {
  id?: string; revision?: number; version?: string; manifest?: object;
  operation?: object; descriptor?: object; alter?: boolean; executable?: boolean;
} = {}) {
  const id = options.id ?? 'example-notes';
  const major = 1;
  const revision = options.revision ?? 1;
  const commit = sequence.toString(16).padStart(40, '0');
  const version = options.version ?? `1.0.${revision}`;
  const operations = [{
    name: id + '.notes.list', category: id, policy: 'standard-v1', effect: 'read',
    inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, ...options.operation,
  }];
  const descriptor = JSON.stringify({ id, major, revision, operations, changeEvents: false, ...options.descriptor });
  const digest = sha(descriptor);
  const selector = { id, major, revision, digest };
  const manifest = JSON.stringify({
    kind: 'contract', format: 1, id, name: id, version, publisher: 'example',
    contract: selector, descriptor: 'descriptor.json', requiresFeatures: ['shared-contracts-v1'], ...options.manifest,
  });
  const release = {
    publisher: 'example', packageId: id, version, repo, commit, path: '',
    manifestDigest: sha(manifest), descriptorDigest: digest,
  };
  releases.push({ release, signature: sign(null, Buffer.from(canonical(release)), key.privateKey).toString('base64') });
  const folder = path.join(root, commit);
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'plugin.json'), manifest);
  fs.writeFileSync(path.join(folder, 'descriptor.json'), options.alter ? descriptor + '\n' : descriptor);
  if (options.executable) fs.writeFileSync(path.join(folder, 'index.ts'), 'throw Error("executed data package");');
  const archive = folder + '.tgz';
  await tar.c({ cwd: root, gzip: true, file: archive }, [commit]);
  archives.set(commit, fs.readFileSync(archive));
  saveTrust();
  return { selector, request: { repo, ref: commit, channel: 'branch' as const }, id };
}

const fetchBefore = globalThis.fetch;
before(async () => {
  globalThis.fetch = async (input) => {
    const match = /^https:\/\/api\.github\.com\/repos\/example\/contracts\/(commits|tarball)\/([a-f0-9]{40})$/.exec(String(input));
    if (!match || !archives.has(match[2])) return new Response('Not found', { status: 404 });
    return new Response(match[1] === 'commits' ? match[2] : new Uint8Array(archives.get(match[2])!));
  };
  initKey();
  initDb();
  await plugins.start();
});
after(async () => {
  globalThis.fetch = fetchBefore;
  await plugins.stop();
  fs.rmSync(root, { force: true, recursive: true });
});

test('direct and catalog plans share the same trust, exact bytes and descriptor checks', async () => {
  const good = await fixture(1);
  saveTrust([]);
  await assert.rejects(install(good.request), { code: 'contract_signature_invalid' });
  await assert.rejects(previewInstalls([{ ...good.request, expectedId: good.id }]), { code: 'contract_signature_invalid' });
  saveTrust(releases.map(entry => ({ ...entry, signature: Buffer.alloc(64).toString('base64') })));
  await assert.rejects(install(good.request), { code: 'contract_signature_invalid' });
  saveTrust(releases, [...publishers, { ...publishers[0], id: 'overlapping' }]);
  await assert.rejects(previewInstall(good.request), { code: 'contract_namespace_denied' });
  for (const [sequence, options, code] of [
    [2, { alter: true }, 'contract_digest_mismatch'],
    [3, { id: 'filesystem' }, 'contract_namespace_denied'],
    [4, { descriptor: { revision: 15 } }, 'contract_descriptor_invalid'],
    [5, { operation: { policy: 'unknown' } }, 'core_upgrade_required'],
    [6, { executable: true }, 'contract_package_invalid'],
    [7, { manifest: { dependencies: ['api-key'] } }, 'contract_package_invalid'],
  ] as const) {
    const item = await fixture(sequence, options);
    await assert.rejects(install(item.request), { code });
  }
  assert.equal(activeGeneration().generation, 0);
});

test('apply rechecks trust and admits one of two concurrent previews without starting providers', async () => {
  const good = await fixture(8);
  const plan = await previewInstall(good.request);
  saveTrust([]);
  await assert.rejects(applyPlan(plan.planId), { code: 'contract_signature_invalid' });
  saveTrust();
  const tampered = await previewInstall(good.request);
  const staged = fs.readdirSync(path.join(root, 'tmp')).find(name => name.startsWith('plugin-download-'))!;
  fs.appendFileSync(path.join(root, 'tmp', staged, 'descriptor.json'), '\n');
  await assert.rejects(applyPlan(tampered.planId), { code: 'contract_digest_mismatch' });
  const providerIds = [...plugins.services.keys()];
  const runtime = fs.readdirSync(path.join(root, 'runtime'));
  const [first, second] = await Promise.all([previewInstall(good.request), previewInstall(good.request)]);
  const results = await Promise.allSettled([applyPlan(first.planId), applyPlan(second.planId)]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.match((results[1] as PromiseRejectedResult).reason.message, /preview expired/);
  assert.deepEqual([...plugins.services.keys()], providerIds);
  assert.deepEqual(fs.readdirSync(path.join(root, 'runtime')), runtime);
  assert.deepEqual(fs.readdirSync(path.join(root, 'plugins')), []);
  assert.equal(plugins.get(good.id).instance, undefined);
  assert.deepEqual(plugins.get(good.id).services, []);
  assert.deepEqual(resolveContract(good.selector)?.selector, good.selector);
  assert.equal(resolveContract({ ...good.selector, revision: 2 }), undefined);
});

test('reload withdraws a revoked descriptor and restores it only after verification', async () => {
  const selector = (await fixture(21)).selector;
  assert.ok(resolveContract(selector));
  saveTrust([]);
  await plugins.reload([selector.id]);
  assert.equal(plugins.get(selector.id).status, 'error');
  assert.equal(resolveContract(selector), undefined);
  saveTrust();
  await plugins.reload([selector.id]);
  assert.equal(plugins.get(selector.id).status, 'active');
  assert.ok(resolveContract(selector));
});

test('a standalone plan selects the highest signed satisfying release for a missing dependency', async () => {
  const older = await fixture(17, { id: 'example-helper' });
  const newer = await fixture(18, { id: older.id, version: '1.1.0' });
  const consumer = await fixture(19, { id: 'example-consumer', manifest: { contractDependencies: [{
    packageId: older.id, id: older.id, major: 1, range: '^1.0.0', digests: [older.selector.digest],
  }] } });
  const plan = await previewInstall(consumer.request);
  assert.deepEqual(plan.changes.map(change => [change.id, change.version, change.dependency]), [
    [consumer.id, '1.0.1', false], [newer.id, '1.1.0', true],
  ]);
  await applyPlan(plan.planId);
  await uninstall(consumer.id);
  await uninstall(older.id);
});

test('exact dependency locks block removal and incompatible changes; rollback restores the verified release', async () => {
  const dependency = plugins.get('example-notes');
  const descriptor = JSON.parse(activeGeneration().packages).find((lock: { manifestBytes: string }) => JSON.parse(lock.manifestBytes).id === dependency.id).descriptorBytes;
  const digest = sha(descriptor);
  const requires = { packageId: dependency.id, id: dependency.id, major: 1, range: '^1.0.0', digests: [digest] };
  const dependant = await fixture(9, { id: 'example-reader', manifest: { contractDependencies: [requires] } });
  const incompatible = await fixture(10, { id: 'example-wrong', manifest: { contractDependencies: [{ ...requires, digests: ['0'.repeat(64)] }] } });
  await assert.rejects(install(incompatible.request), { code: 'contract_dependency_conflict' });
  const missing = await fixture(11, { id: 'example-missing', manifest: { contractDependencies: [{ ...requires, packageId: 'absent' }] } });
  await assert.rejects(install(missing.request), { code: 'contract_dependency_missing' });
  const cycle = await fixture(12, { id: dependant.id, revision: 2 });
  const self = await fixture(13, { id: 'example-self', manifest: { contractDependencies: [] } });
  // Install two interoperable packages, then update the first to require the
  // second while the second still accepts the first's unchanged descriptor.
  await install(dependant.request);
  await assert.rejects(uninstall(dependency.id), { code: 'contract_dependency_missing' });
  await assert.rejects(plugins.setEnabled(dependency.id, false), { code: 'contract_dependency_missing' });
  const next = await fixture(14, { revision: 2 });
  await assert.rejects(install(next.request), { code: 'contract_dependency_conflict' });
  await plugins.setEnabled(dependant.id, false);
  await install(next.request);
  await assert.rejects(plugins.setEnabled(dependant.id, true), { code: 'contract_dependency_conflict' });
  await rollbackContract(dependency.id, {});
  assert.equal(plugins.get(dependency.id).manifest.version, dependency.manifest.version);
  assert.equal(resolveContract(next.selector), undefined);
  await plugins.setEnabled(dependant.id, true);
  assert.equal(plugins.get(dependant.id).status, 'active');
  await uninstall(dependant.id);
  // A digest can remain unchanged across package releases, so cycle
  // detection cannot depend on a descriptor revision changing.
  const second = await fixture(15, { id: self.id, version: '1.0.2', manifest: { contractDependencies: [{ ...requires, packageId: dependant.id, id: dependant.id, digests: [cycle.selector.digest] }] } });
  await install(cycle.request);
  await install(second.request);
  const circular = await fixture(16, { id: dependant.id, revision: 2, version: '1.0.3', manifest: {
    contractDependencies: [{ ...requires, packageId: self.id, id: self.id, digests: [second.selector.digest] }],
  } });
  await assert.rejects(install(circular.request), { code: 'contract_dependency_cycle' });
});

test('provider preflight checks typed dependencies before importing an executable module', async () => {
  const descriptor = resolveContract((await fixture(20)).selector)!;
  const providerId = 'example-provider';
  const commit = 'e'.repeat(40);
  const folder = path.join(root, commit);
  const marker = path.join(root, 'provider-started');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'index.ts'),
    `import fs from 'node:fs'; export default () => { fs.writeFileSync(${JSON.stringify(marker)}, 'started'); return {}; };`);
  const requirement = {
    packageId: descriptor.selector.id, id: descriptor.selector.id, major: 1,
    range: '^1.0.0', digests: [descriptor.selector.digest],
  };
  const publish = async (range: string) => {
    fs.writeFileSync(path.join(folder, 'plugin.json'), JSON.stringify({
      id: providerId, name: providerId, version: '1.0.0',
      contractDependencies: [{ ...requirement, range }],
    }));
    const archive = folder + '.tgz';
    await tar.c({ cwd: root, gzip: true, file: archive }, [commit]);
    archives.set(commit, fs.readFileSync(archive));
  };
  const request = { repo, ref: commit, channel: 'branch' as const };
  await publish('^2.0.0');
  await assert.rejects(install(request), { code: 'contract_dependency_conflict' });
  assert.equal(fs.existsSync(marker), false);
  await publish('^1.0.0');
  await install(request);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'started');
  await assert.rejects(uninstall(requirement.packageId), { code: 'contract_dependency_missing' });
  await uninstall(providerId);
});

test('process interruption on either side of the active pointer commit recovers a complete generation', () => {
  const original = activeGeneration();
  const child = (body: string) => spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { db, initDb } from './server/db.ts';
    import { activeGeneration, commitContracts, currentLocks, recoverContracts, activeContractPackages, replaceLock } from './server/plugins/contract-packages.ts';
    initDb();
    ${body}
  `], { encoding: 'utf8' });
  const remove = `
    const locks = replaceLock(currentLocks(), undefined, 'example-self');
    commitContracts(activeGeneration().generation, locks, []);
  `;
  const before = child(`
    db.function('interrupt', () => process.kill(process.pid, 'SIGKILL'));
    db.exec('CREATE TEMP TRIGGER interruption BEFORE UPDATE ON active_contract_generation BEGIN SELECT interrupt(); END;');
    ${remove}
  `);
  assert.equal(before.signal, 'SIGKILL', before.stderr);
  assert.deepEqual(activeGeneration(), original);
  const after = child(`
    const exec = db.exec.bind(db);
    db.exec = sql => {
      exec(sql);
      if (sql === 'COMMIT') process.kill(process.pid, 'SIGKILL');
    };
    ${remove}
  `);
  assert.equal(after.signal, 'SIGKILL', after.stderr);
  assert.equal(activeGeneration().generation, original.generation + 1);
  const boot = child('recoverContracts(); console.log(JSON.stringify([...activeContractPackages().keys()]));');
  assert.equal(boot.status, 0, boot.stderr);
  assert.deepEqual(JSON.parse(boot.stdout).sort(), ['example-notes', 'example-reader']);
});
