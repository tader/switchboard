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

const { initDb, one, run } = await import('../server/db.ts');
const { initKey, encrypt } = await import('../server/crypto.ts');
const { canonical } = await import('../server/contracts/store.ts');
const { contractDescriptor, resolveContract } = await import('../server/contracts/registry.ts');
const { plugins } = await import('../server/plugins/manager.ts');
const { activeGeneration } = await import('../server/plugins/contract-packages.ts');
const { applyPlan, install, previewInstall, previewInstalls, rollbackContract, uninstall, update } = await import('../server/plugins/github.ts');

const key = generateKeyPairSync('ed25519');
const publishers = [{ id: 'example', prefixes: ['example'], key: key.publicKey.export({ type: 'spki', format: 'pem' }) }];
const releases: { release: object; signature: string }[] = [];
const archives = new Map<string, Buffer>();
const deniedCommits = new Set<string>();
const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const trustFile = path.join(root, 'contract-trust.json');
const repo = 'example/contracts';
const saveTrust = (trusted = releases, authority = publishers) =>
  fs.writeFileSync(trustFile, JSON.stringify({ publishers: authority, releases: trusted }));

async function fixture(sequence: number, options: {
  id?: string; revision?: number; version?: string; manifest?: object;
  operation?: object; descriptor?: object; alter?: boolean; executable?: boolean;
  builtin?: NonNullable<ReturnType<typeof contractDescriptor>>;
  replaceWithExecutable?: boolean;
  publisher?: string;
  signingKey?: typeof key.privateKey;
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
  const builtin = options.builtin;
  const descriptor = builtin ? JSON.stringify({
    id: builtin.selector.id, major, revision, operations: builtin.operations, changeEvents: builtin.changeEvents,
  }) : JSON.stringify({ id, major, revision, operations, changeEvents: false, ...options.descriptor });
  const digest = sha(descriptor);
  const selector = { id: builtin?.selector.id ?? id, major, revision, digest };
  const publisher = options.publisher ?? (builtin ? 'switchboard' : 'example');
  const manifest = JSON.stringify({
    kind: 'contract', format: 1, id, name: id, version, publisher,
    contract: selector, descriptor: 'descriptor.json', requiresFeatures: ['shared-contracts-v1'], ...options.manifest,
  });
  const release = {
    publisher, packageId: id, version, repo, commit, path: '',
    manifestDigest: sha(manifest), descriptorDigest: digest,
  };
  releases.push({ release, signature: sign(null, Buffer.from(canonical(release)), options.signingKey ?? key.privateKey).toString('base64') });
  const folder = path.join(root, commit);
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'plugin.json'), options.replaceWithExecutable
    ? JSON.stringify({ id, version, name: id }) : manifest);
  fs.writeFileSync(path.join(folder, 'descriptor.json'), options.alter ? descriptor + '\n' : descriptor);
  if (options.executable || options.replaceWithExecutable) fs.writeFileSync(path.join(folder, 'index.ts'), 'throw Error("executed data package");');
  const archive = folder + '.tgz';
  await tar.c({ cwd: root, gzip: true, file: archive }, [commit]);
  archives.set(commit, fs.readFileSync(archive));
  saveTrust();
  return { selector, request: { repo, ref: commit, channel: 'branch' as const }, id };
}

async function installProvider(input: Parameters<typeof previewInstall>[0]) {
  const plan = await previewInstall(input);
  await applyPlan(plan.planId,{},plan.changes.map(c=>({id:c.id,features:[],unrestricted:true})));
}

const fetchBefore = globalThis.fetch;
before(async () => {
  globalThis.fetch = async (input) => {
    const match = /^https:\/\/api\.github\.com\/repos\/example\/contracts\/(commits|tarball)\/([a-f0-9]{40})$/.exec(String(input));
    if (!match || !archives.has(match[2]) || (match[1] === 'commits' && deniedCommits.has(match[2]))) return new Response('Not found', { status: 404 });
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
  await installProvider(request);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'started');
  await assert.rejects(uninstall(requirement.packageId), { code: 'contract_dependency_missing' });
  await uninstall(providerId);
});

test('late transitive ranges reconsider automatic releases but preserve explicit pins', async () => {
  const lower = await fixture(23, { id: 'example-leaf', version: '1.0.0' });
  const upper = await fixture(24, { id: lower.id, version: '1.1.0' });
  const edge = { packageId: lower.id, id: lower.id, major: 1, range: '^1.0.0', digests: [lower.selector.digest] };
  const branch = await fixture(25, { id: 'example-branch', manifest: { contractDependencies: [{ ...edge, range: '<1.1.0' }] } });
  const root = await fixture(26, { id: 'example-tree', manifest: { contractDependencies: [
    edge, { ...edge, packageId: branch.id, id: branch.id, digests: [branch.selector.digest] },
  ] } });
  await assert.rejects(previewInstalls([
    { ...root.request, expectedId: root.id }, { ...upper.request, expectedId: upper.id },
  ]), { code: 'contract_dependency_conflict' });
  const plan = await previewInstall(root.request);
  assert.equal(plan.changes.find(change => change.id === lower.id)?.version, '1.0.0');
  await applyPlan(plan.planId);
  for (const item of [root, branch, lower]) await uninstall(item.id);
});

test('automatic helpers backtrack against installed and explicit package pins', async () => {
  const leaf = await fixture(34, { id: 'example-pinned-leaf', version: '1.0.0' });
  const requirement = { packageId: leaf.id, id: leaf.id, major: 1, range: '^1.0.0', digests: [leaf.selector.digest] };
  const helper = await fixture(35, { id: 'example-pick-helper', version: '1.0.0', manifest: { contractDependencies: [requirement] } });
  await fixture(36, { id: helper.id, version: '1.1.0', manifest: { contractDependencies: [{ ...requirement, range: '^2.0.0' }] } });
  const consumer = await fixture(37, { id: 'example-pick-root', manifest: { contractDependencies: [{
    ...requirement, packageId: helper.id, id: helper.id, digests: [helper.selector.digest],
  }] } });
  const explicit = await previewInstalls([
    { ...consumer.request, expectedId: consumer.id }, { ...leaf.request, expectedId: leaf.id },
  ]);
  assert.equal(explicit.changes.find(change => change.id === helper.id)?.version, '1.0.0');
  await install(leaf.request);
  const installed = await previewInstall(consumer.request);
  assert.equal(installed.changes.find(change => change.id === helper.id)?.version, '1.0.0');
  await applyPlan(installed.planId);
  for (const item of [consumer, helper, leaf]) await uninstall(item.id);
});

test('quarantined packages can be removed individually while their shared key remains revoked', async () => {
  const revokedKey = generateKeyPairSync('ed25519');
  const owner = { id: 'retired', prefixes: ['retired'], key: revokedKey.publicKey.export({ type: 'spki', format: 'pem' }) };
  publishers.push(owner);
  const options = { publisher: owner.id, signingKey: revokedKey.privateKey };
  const first = await fixture(38, { id: 'retired-first', ...options });
  const second = await fixture(39, { id: 'retired-second', ...options });
  await install(first.request);
  await install(second.request);
  publishers.splice(publishers.indexOf(owner), 1);
  saveTrust();
  assert.equal(plugins.get(first.id).status, 'error');
  assert.equal(plugins.get(second.id).status, 'error');
  await uninstall(first.id);
  assert.equal(plugins.get(second.id).status, 'error');
  assert.equal(resolveContract(second.selector), undefined);
  await uninstall(second.id);
  assert.throws(() => plugins.get(first.id), /not found/);
  assert.throws(() => plugins.get(second.id), /not found/);
  saveTrust();
});

test('trust coordinates prevent an altered contract archive from reaching executable setup', async () => {
  const item = await fixture(27, { id: 'example-kind', replaceWithExecutable: true });
  await assert.rejects(install(item.request), { code: 'contract_package_invalid' });
  const active = plugins.get('example-notes');
  const dir = path.join(root, 'plugins', active.id);
  fs.mkdirSync(dir);
  const marker = path.join(root, 'collision-started');
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({ id: active.id, name: active.id, version: '1.0.0' }));
  fs.writeFileSync(path.join(dir, 'index.ts'),
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'started'); export default () => ({});`);
  const bootRoot = path.join(root, 'collision-boot');
  fs.mkdirSync(bootRoot);
  run('VACUUM INTO ?', path.join(bootRoot, 'switchboard.db'));
  fs.cpSync(path.join(root, 'plugins'), path.join(bootRoot, 'plugins'), { recursive: true });
  fs.copyFileSync(trustFile, path.join(bootRoot, 'contract-trust.json'));
  const boot = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { initDb } from './server/db.ts';
    import { initKey } from './server/crypto.ts';
    import { plugins } from './server/plugins/manager.ts';
    initDb(); initKey();
    await plugins.start();
    if (plugins.plugins.get(${JSON.stringify(active.id)})?.status !== 'blocked' ||
        plugins.list().filter(plugin => plugin.id === ${JSON.stringify(active.id)}).length !== 1) process.exitCode = 1;
    await plugins.stop();
  `], { env: { ...process.env, SWITCHBOARD_DATA_DIR: bootRoot }, encoding: 'utf8' });
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);
  assert.equal(fs.existsSync(marker), false);
  await plugins.reload([active.id]);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(plugins.plugins.get(active.id)?.status, 'blocked');
  assert.equal(plugins.get(active.id).manifest.kind, 'contract');
  fs.rmSync(dir, { recursive: true });
  await plugins.reload([active.id]);
});

test('apply rechecks repository access at the exact commit and bounds schema compilation', async () => {
  const ordinary = await fixture(28, { id: 'example-access' });
  const plan = await previewInstall(ordinary.request);
  deniedCommits.add(ordinary.request.ref);
  await assert.rejects(applyPlan(plan.planId), /inaccessible/);
  deniedCommits.delete(ordinary.request.ref);
  const before = activeGeneration();
  let nested: object = { type: 'string' };
  for (let i = 0; i < 13; i++) nested = { type: 'object', properties: { sub: nested } };
  const excessive = await fixture(29, { id: 'example-deep', operation: { inputSchema: nested } });
  await assert.rejects(install(excessive.request), { code: 'contract_descriptor_invalid' });
  const tuple = await fixture(40, { id: 'example-tuple', operation: { inputSchema: {
    type: 'array', items: [{ $ref: '#/definitions/value' }], definitions: { value: { type: 'string' } },
  } } });
  await assert.rejects(install(tuple.request), /Tuple schemas/);
  assert.deepEqual(activeGeneration(), before);

  await install(ordinary.request);
  const updated = await fixture(33, { id: ordinary.id, revision: 2 });
  await install(updated.request);
  deniedCommits.add(ordinary.request.ref);
  await assert.rejects(rollbackContract(ordinary.id, {}), /inaccessible/);
  assert.equal(plugins.get(ordinary.id).manifest.version, '1.0.2');
  deniedCommits.delete(ordinary.request.ref);
  await rollbackContract(ordinary.id, {});
  await uninstall(ordinary.id);
});

test('a provider can keep the exact trusted built-in when a coalesced package is removed', async () => {
  const builtin = contractDescriptor('messaging')!;
  const pkg = await fixture(30, { id: 'contract-messaging-v1', builtin, version: '1.0.0' });
  publishers.push({ ...publishers[0], id: 'switchboard', prefixes: ['messaging'] });
  saveTrust();
  await install(pkg.request);
  assert.equal(resolveContract(pkg.selector), builtin);

  const id = 'example-fallback';
  const commit = 'd'.repeat(40);
  const dir = path.join(root, commit);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({
    id, name: id, version: '1.0.0', contractDependencies: [{
      packageId: pkg.id, id: 'messaging', major: 1, range: '^1.0.0', digests: [pkg.selector.digest],
    }],
  }));
  fs.writeFileSync(path.join(dir, 'index.ts'), 'export default () => ({});');
  const archive = dir + '.tgz';
  await tar.c({ cwd: root, gzip: true, file: archive }, [commit]);
  archives.set(commit, fs.readFileSync(archive));
  await installProvider({ repo, ref: commit, channel: 'branch' });
  const instance = plugins.get(id).instance;
  await uninstall(pkg.id);
  assert.equal(plugins.get(id).instance, instance);
  assert.equal(resolveContract(pkg.selector), builtin);
  await uninstall(id);
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test('provider admission fences writes, collectors and watchers against lifecycle changes and revocation', { timeout: 10_000 }, async t => {
  const { callContract } = await import('../server/contracts/engine.ts');
  const { createUser, createToken } = await import('../server/users.ts');
  const { bindActivity, collectors, pushSources } = await import('../server/contracts/service.ts');
  const { ContractStore } = await import('../server/contracts/store.ts');
  const { db } = await import('../server/db.ts');
  const user = createUser('admission-fixture', 'admin');
  const dependency = await fixture(31, { id: 'example-lease' });
  const independent = await fixture(32, { id: 'example-independent' });
  await install(dependency.request);
  await install(independent.request);
  const provider = 'example-live';
  const hooks = { writes: 0, disposed: 0, before: async () => {}, invoke: async () => {},
    collect: async () => {}, watch: async () => {}, watchDone: () => {},
    transport: false, authorize: async (_force: boolean) => {} };
  const globals = globalThis as typeof globalThis & { switchboardAdmissionFixture?: typeof hooks };
  globals.switchboardAdmissionFixture = hooks;
  const commit = 'f'.repeat(40);
  const dir = path.join(root, commit);
  fs.mkdirSync(dir);
  const helperId = 'example-live-helper';
  const helperCommit = 'c'.repeat(40);
  const helperDir = path.join(root, helperCommit);
  fs.mkdirSync(helperDir);
  fs.writeFileSync(path.join(helperDir, 'plugin.json'), JSON.stringify({
    id: helperId, name: helperId, version: '1.0.0', contractDependencies: [{
      packageId: dependency.id, id: dependency.id, major: 1, range: '^1.0', digests: [dependency.selector.digest],
    }],
  }));
  fs.writeFileSync(path.join(helperDir, 'index.ts'), 'export default () => ({});');
  const helperArchive = helperDir + '.tgz';
  await tar.c({ cwd: root, gzip: true, file: helperArchive }, [helperCommit]);
  archives.set(helperCommit, fs.readFileSync(helperArchive));
  await installProvider({ repo, ref: helperCommit, channel: 'branch' });

  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({
    id: provider, name: provider, version: '1.0.0', dependencies: [helperId],
  }));
  fs.writeFileSync(path.join(dir, 'index.ts'), `
    const hooks = globalThis.switchboardAdmissionFixture;
    const batch = { checkpoint: 'next', events: [{
      sourceId: 'event', event: { category: 'messaging', type: 'invalidated', resourceType: 'messages' },
    }] };
    export default () => ({
      dispose: () => { hooks.disposed++; },
      services: [{ id: '${provider}', name: 'Admission fixture', baseUrl: 'https://fixture.invalid',
        authMethods: [{ id: 'fixture', connect() {}, async authorize(_req, _conn, options) { await hooks.authorize(options.force); } }],
        contracts: {
          version: 1,
          async available() { await hooks.before(); return ['messaging.messages.send', 'messaging.messages.list']; },
          async collect(_input, context) {
            await hooks.collect();
            await context.checkAccess();
            return batch;
          },
          async watch(_input, context) {
            try {
              await hooks.watch(context.signal);
              await context.publish(batch);
            } finally { hooks.watchDone(); }
          },
          operations: {
            'messaging.messages.list': { category: 'messaging', readOnly: true, inputSchema: {}, outputSchema: {}, async invoke() { return {}; } },
            'messaging.messages.send': {
              category: 'messaging', readOnly: false, inputSchema: {}, outputSchema: {},
              async invoke(_input, context) {
                if (hooks.transport) {
                  await context.request({ method: 'POST', url: '/send', body: 'fixture' });
                  return { status: 'accepted', resourceId: 'message' };
                }
                await hooks.invoke();
                await context.checkAccess();
                hooks.writes++;
                return { status: 'accepted', resourceId: 'message' };
              },
            },
          },
        },
      }],
    });
  `);
  const archive = dir + '.tgz';
  await tar.c({ cwd: root, gzip: true, file: archive }, [commit]);
  archives.set(commit, fs.readFileSync(archive));
  const request = { repo, ref: commit, channel: 'branch' as const };
  await installProvider(request);
  run(`INSERT INTO connections(id,user_id,service_id,method_id,name,config_enc,credentials_enc,status,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`, provider, user.id, provider, 'fixture', provider, encrypt({}), encrypt({}), 'ok', Date.now(), Date.now());
  const call = (idempotencyKey: string) => callContract(
    { user, principal: 'fixture', check() {} }, provider,
    { operation: 'messaging.messages.send', arguments: { conversationId: 'fixture', text: 'hello' }, idempotencyKey },
    new AbortController().signal, undefined,
    collectors(),
  );

  const entered = gate();
  const finish = gate();
  hooks.invoke = async () => { entered.resolve(); await finish.promise; };
  const pending = call('first');
  await Promise.race([entered.promise, pending]);
  const original = plugins.service(provider);
  const busy = { code: 'contract_binding_busy' };
  await assert.rejects(plugins.setEnabled(provider, false), busy);
  await assert.rejects(plugins.reload([provider]), busy);
  await assert.rejects(update(provider, { ref: commit }), busy);
  await assert.rejects(uninstall(provider), busy);
  assert.equal(plugins.service(provider), original);
  assert.equal(hooks.disposed, 0);
  finish.resolve();
  assert.equal((await pending).result.status, 'accepted');
  await plugins.reload([provider]);
  assert.equal(hooks.disposed, 1);
  assert.equal((await call('first')).result.status, 'accepted');
  assert.equal(hooks.writes, 1);

  const subscription = new ContractStore(db).create(user.id, [provider]);
  const { token } = createToken(user.id, 'admission-test', [provider]);
  bindActivity(user.id, subscription.id, `token:${token.id}`);
  run('UPDATE contract_subscriptions SET poll_until=? WHERE id=?', Date.now() + 60_000, subscription.id);

  const watching = gate();
  const finishWatch = gate();
  const watcherEnded = gate();
  let watchSignal: AbortSignal | undefined;
  hooks.watch = async (signal?: AbortSignal) => {
    watchSignal = signal;
    watching.resolve();
    await finishWatch.promise;
  };
  hooks.watchDone = watcherEnded.resolve;
  await pushSources().tick();
  await watching.promise;
  await assert.rejects(plugins.reload([helperId]), busy);
  assert.equal(watchSignal?.aborted, true);
  finishWatch.resolve();
  await watcherEnded.promise;
  await pushSources().stop();

  const revokeWatch = gate();
  const watchCanPublish = gate();
  const watchEndedAfterRevoke = gate();
  hooks.watch = async () => { revokeWatch.resolve(); await watchCanPublish.promise; };
  hooks.watchDone = watchEndedAfterRevoke.resolve;
  pushSources().start();
  await pushSources().tick();
  await revokeWatch.promise;
  const awaitingCollect = gate();
  const awaitingAuthority = gate();
  const resume = gate();
  hooks.collect = async () => { awaitingCollect.resolve(); await resume.promise; };
  hooks.invoke = async () => { awaitingAuthority.resolve(); await resume.promise; };
  const refresh = collectors().refresh(provider, true);
  await Promise.race([awaitingCollect.promise, refresh]);
  const revoked = call('blocked');
  await Promise.race([awaitingAuthority.promise, revoked]);
  assert.equal(plugins.get(provider).manifest.contractDependencies, undefined);
  saveTrust(releases.filter(entry => (entry.release as { packageId: string }).packageId !== dependency.id));
  assert.equal(plugins.service(provider), undefined);
  watchCanPublish.resolve();
  await watchEndedAfterRevoke.promise;
  // Let the watcher runtime classify the error before shutdown can mask it.
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(pushSources().state(provider).status, 'backoff');
  assert.notEqual(collectors().state(provider).status, 'auth_required');
  await pushSources().stop();
  await assert.rejects(plugins.reload([helperId]), busy);
  resume.resolve();
  await assert.rejects(revoked, /contract_binding_unavailable/);
  assert.equal((await refresh).status, 'failed');
  assert.notEqual(collectors().state(provider).status, 'auth_required');
  assert.equal(one('SELECT 1 FROM contract_events WHERE connection=?', provider), undefined);
  assert.equal(one('SELECT 1 FROM contract_checkpoints WHERE connection=?', provider), undefined);
  assert.equal(one('SELECT 1 FROM contract_push_checkpoints WHERE connection=?', provider), undefined);
  await assert.rejects(call('first'), /contract_binding_unavailable/);
  assert.equal(resolveContract(dependency.selector), undefined);
  assert.ok(resolveContract(independent.selector));
  assert.equal(hooks.writes, 1);

  saveTrust();
  assert.equal((await call('first')).result.status, 'accepted');
  assert.equal((await call('blocked')).result.status, 'uncertain');
  hooks.transport = true;
  let sends = 0;
  let upstreamStatus = 200;
  const mockedGithub = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input) !== 'https://fixture.invalid/send') return mockedGithub(input, init);
    assert.equal(init?.method, 'POST');
    sends++;
    return new Response('', { status: upstreamStatus });
  });
  const revokeTrust = () => saveTrust(releases.filter(entry =>
    (entry.release as { packageId: string }).packageId !== dependency.id));
  for (const forceRetry of [false, true]) {
    const authorizing = gate();
    const authorizationFinished = gate();
    upstreamStatus = forceRetry ? 401 : 200;
    hooks.authorize = async force => {
      if (force !== forceRetry) return;
      authorizing.resolve();
      await authorizationFinished.promise;
    };
    const id = forceRetry ? 'transport-retry' : 'transport-first';
    const blocked = call(id);
    await Promise.race([authorizing.promise, blocked]);
    assert.equal(sends, forceRetry ? 1 : 0);
    revokeTrust();
    authorizationFinished.resolve();
    await assert.rejects(blocked, /contract_binding_unavailable/);
    assert.equal(sends, forceRetry ? 1 : 0);
    saveTrust();
    assert.equal((await call(id)).result.status, 'uncertain');
  }
  assert.equal((await call('first')).result.status, 'accepted');
  assert.equal(hooks.writes, 1);
  await uninstall(provider);
  await uninstall(helperId);
  await uninstall(dependency.id);
  await uninstall(independent.id);
  delete globals.switchboardAdmissionFixture;
});

test('a legacy upload retains its provider through the idle window between calls', async t => {
  const { fenceContracts, retainUploadBinding } = await import('../server/contracts/admission.ts');
  const clock = t.mock.method(Date, 'now', () => 10_000);
  retainUploadBinding('upload-fixture');
  await assert.rejects(fenceContracts(['upload-fixture'], async () => {}), { code: 'contract_binding_busy' });
  clock.mock.mockImplementation(() => 10_000 + 30 * 60_000);
  await fenceContracts(['upload-fixture'], async () => {});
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
