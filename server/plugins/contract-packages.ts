import { createHash, createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Ajv } from 'ajv';
import { satisfies, valid, validRange } from 'semver';
import { config } from '../config.ts';
import { contractDescriptor, publishContractPackages, type ContractDescriptor, type ContractSelector } from '../contracts/registry.ts';
import { canonical } from '../contracts/store.ts';
import { all, db, one, run } from '../db.ts';
import { HttpError } from '../http.ts';
import type { ContractRequirement, PluginManifest } from './api.ts';
import type { GithubSource } from './manager.ts';

const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const shaPattern = /^[a-f0-9]{64}$/;
const artifactLimit = 1024 * 1024;
const maxPackages = 32;
const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const positive = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const ownKeys = (value: object, keys: string[]) => Object.keys(value).every(key => keys.includes(key));
const fail = (code: string, message: string): never => {
  throw Object.assign(new HttpError(409, message), { code });
};

interface Lock {
  manifestBytes: string;
  descriptorBytes: string;
  source: GithubSource;
  enabled: boolean;
}

interface VerifiedPackage {
  lock: Lock;
  manifest: PackageManifest;
  descriptor: ContractDescriptor<string>;
}

interface SignedRelease {
  publisher: string;
  packageId: string;
  version: string;
  repo: string;
  commit: string;
  path: string;
  manifestDigest: string;
  descriptorDigest: string;
}

interface Trust {
  publishers: { id: string; key: string; prefixes: string[] }[];
  releases: { release: SignedRelease; signature: string }[];
}

type PackageManifest = ReturnType<typeof parseManifest>;

const emptyTrust: Trust = { publishers: [], releases: [] };

// The file is owned by the operator. Release records are detached so the
// signature can cover the immutable source commit without a self-reference.
export const contractTrustFilename = 'contract-trust.json';

function trust(): Trust {
  const file = path.join(config.dataDir, contractTrustFilename);
  if (!fs.existsSync(file)) return emptyTrust;
  const parsed = parseJson(readUtf8(file, 4 * artifactLimit), 'contract_trust_invalid');
  if (!record(parsed) || !Array.isArray(parsed.publishers) || !Array.isArray(parsed.releases))
    return fail('contract_trust_invalid', 'Invalid contract trust configuration');
  const ids = new Set<string>();
  for (const publisher of parsed.publishers) {
    if (!record(publisher) || typeof publisher.id !== 'string' || !idPattern.test(publisher.id) ||
        ids.has(publisher.id) || typeof publisher.key !== 'string' || !Array.isArray(publisher.prefixes) ||
        publisher.prefixes.some(prefix => typeof prefix !== 'string' || !idPattern.test(prefix)))
      return fail('contract_trust_invalid', 'Invalid contract publisher configuration');
    ids.add(publisher.id);
  }
  return parsed as unknown as Trust;
}

function readUtf8(file: string, limit = artifactLimit): string {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > limit)
    return fail('contract_package_invalid', 'Contract resources must be bounded regular UTF-8 files');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file));
}

function parseJson(bytes: string, code: string): unknown {
  try {
    return JSON.parse(bytes);
  } catch {
    return fail(code, 'Invalid contract JSON');
  }
}

function parseManifest(bytes: string): PluginManifest & { publisher: string; descriptor: string; contract: ContractSelector } {
  const m = parseJson(bytes, 'contract_package_invalid');
  if (!record(m) || !ownKeys(m, ['kind', 'format', 'id', 'name', 'version', 'description',
    'publisher', 'contract', 'descriptor', 'requiresFeatures', 'contractDependencies']) ||
    m.kind !== 'contract' || typeof m.id !== 'string' || !idPattern.test(m.id) ||
    typeof m.name !== 'string' || !m.name.trim() || typeof m.version !== 'string' || !valid(m.version) ||
    (m.description !== undefined && typeof m.description !== 'string') ||
    typeof m.publisher !== 'string' || !idPattern.test(m.publisher) ||
    typeof m.descriptor !== 'string' || !/^[a-z0-9][a-z0-9.-]*\.json$/.test(m.descriptor) || m.descriptor === 'plugin.json' ||
    !record(m.contract) || !ownKeys(m.contract, ['id', 'major', 'revision', 'digest']) ||
    typeof m.contract.id !== 'string' || !idPattern.test(m.contract.id) ||
    !positive(m.contract.major) || !positive(m.contract.revision) ||
    typeof m.contract.digest !== 'string' || !shaPattern.test(m.contract.digest))
    return fail('contract_package_invalid', 'Invalid data-only contract manifest');
  if (m.format !== 1 || !Array.isArray(m.requiresFeatures) ||
      m.requiresFeatures.some(feature => feature !== 'shared-contracts-v1'))
    return fail('core_upgrade_required', 'This package requires a newer Switchboard contract loader');
  validateRequirements(m.contractDependencies);
  return m as unknown as ReturnType<typeof parseManifest>;
}

export function readContractPackage(dir: string, source: GithubSource): Lock {
  const manifestBytes = readUtf8(path.join(dir, 'plugin.json'));
  const manifest = parseManifest(manifestBytes);
  if (fs.readdirSync(dir).some(name => name !== 'plugin.json' && name !== manifest.descriptor))
    return fail('contract_package_invalid', 'Contract folders may contain only the manifest and descriptor');
  const lock = { manifestBytes, descriptorBytes: readUtf8(path.join(dir, manifest.descriptor)), source, enabled: true };
  verifyPackage(lock, trust());
  return lock;
}

export function validateRequirements(value: unknown): asserts value is ContractRequirement[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > maxPackages)
    return fail('contract_dependency_invalid', 'Invalid contract dependencies');
  const ids = new Set<string>();
  for (const req of value) {
    if (!record(req) || !ownKeys(req, ['packageId', 'id', 'major', 'range', 'digests']) ||
        typeof req.packageId !== 'string' || !idPattern.test(req.packageId) || ids.has(req.packageId) ||
        typeof req.id !== 'string' || !idPattern.test(req.id) || !positive(req.major) ||
        typeof req.range !== 'string' || !req.range.trim() || !validRange(req.range) ||
        !Array.isArray(req.digests) || !req.digests.length || req.digests.length > maxPackages ||
        req.digests.some(digest => typeof digest !== 'string' || !shaPattern.test(digest)))
      return fail('contract_dependency_invalid', 'Invalid contract dependency lock requirement');
    ids.add(req.packageId);
  }
}

function publisherFor(id: string, claimed: string, authority: Trust) {
  const builtin = contractDescriptor(id);
  const claims = authority.publishers.filter(p => p.prefixes.some(prefix => id === prefix || id.startsWith(prefix + '-')));
  if (claims.length !== 1 || claims[0].id !== claimed || (builtin && claimed !== 'switchboard'))
    return fail('contract_namespace_denied', `Publisher cannot register contract namespace ${id}`);
  return claims[0];
}

function signedBy(entry: Trust['releases'][number], keyPem: string) {
  try {
    const key = createPublicKey(keyPem);
    return key.asymmetricKeyType === 'ed25519' &&
      verify(null, Buffer.from(canonical(entry.release)), key, Buffer.from(entry.signature, 'base64'));
  } catch { return false; }
}

export function approvedContractSources(edges: readonly ContractRequirement[]) {
  const authority = trust();
  return authority.releases.filter(entry => {
    if (!entry || !record(entry.release)) return false;
    const { publisher, packageId, version, repo, commit, path: sub, descriptorDigest } = entry.release;
    if (typeof publisher !== 'string' || typeof repo !== 'string' || typeof commit !== 'string' ||
        !/^[a-f0-9]{40}$/.test(commit) || typeof sub !== 'string' || typeof version !== 'string' || !valid(version))
      return false;
    const owner = authority.publishers.find(p => p.id === publisher);
    if (!owner || !signedBy(entry, owner.key)) return false;
    return edges.every(edge => {
      if (edge.packageId !== packageId || !edge.digests.includes(descriptorDigest) || !satisfies(version, edge.range)) return false;
      try { return publisherFor(edge.id, publisher, authority) === owner; }
      catch { return false; }
    });
  }).map(entry => entry.release);
}

function verifyPackage(lock: Lock, authority: Trust): VerifiedPackage {
  const manifest = parseManifest(lock.manifestBytes);
  if (!config.sharedContracts)
    return fail('shared_contracts_disabled', 'Enable shared contracts before activating contract packages');
  const { id, major, revision, digest } = manifest.contract;
  const builtin = contractDescriptor(id);
  const publisher = publisherFor(id, manifest.publisher, authority);
  const release: SignedRelease = {
    publisher: manifest.publisher, packageId: manifest.id, version: manifest.version,
    repo: lock.source.repo, path: lock.source.path, commit: lock.source.commit,
    manifestDigest: sha(lock.manifestBytes), descriptorDigest: digest,
  };
  if (!/^[a-f0-9]{40}$/.test(release.commit) || sha(lock.descriptorBytes) !== digest)
    return fail('contract_digest_mismatch', `Contract bytes or source have changed for ${manifest.id}`);
  const payload = canonical(release);
  const signed = authority.releases.some(entry =>
    entry && record(entry.release) && canonical(entry.release) === payload && signedBy(entry, publisher.key));
  if (!signed) return fail('contract_signature_invalid', `No trusted signed release for ${manifest.id} at ${release.commit}`);
  if (builtin?.selector.major === major) {
    if (builtin.selector.revision !== revision || builtin.selector.digest !== digest)
      return fail('contract_release_conflict', `Contract package differs from the frozen built-in ${id} definition`);
    return { lock, manifest, descriptor: builtin };
  }

  const descriptor = parseJson(lock.descriptorBytes, 'contract_descriptor_invalid');
  if (!record(descriptor) || !ownKeys(descriptor, ['id', 'major', 'revision', 'operations', 'changeEvents']) ||
      descriptor.id !== id || descriptor.major !== major || descriptor.revision !== revision ||
      typeof descriptor.changeEvents !== 'boolean' || !Array.isArray(descriptor.operations) ||
      !descriptor.operations.length || descriptor.operations.length > 64)
    return fail('contract_descriptor_invalid', `Invalid descriptor identity or operations for ${manifest.id}`);
  const names = new Set<string>();
  const ajv = new Ajv({ strict: true });
  for (const operation of descriptor.operations) {
    if (!record(operation) || !ownKeys(operation, ['name', 'category', 'effect', 'policy', 'inputSchema', 'outputSchema']) ||
        typeof operation.name !== 'string' || !operation.name.startsWith(id + '.') ||
        !/^[a-z0-9.-]{1,160}$/.test(operation.name) || names.has(operation.name) || operation.category !== id ||
        !record(operation.inputSchema) || !record(operation.outputSchema))
      return fail('contract_descriptor_invalid', `Invalid operation in ${manifest.id}`);
    if (operation.policy !== 'standard-v1' || (operation.effect !== 'read' && operation.effect !== 'durable'))
      return fail('core_upgrade_required', `Unsupported contract effect or policy in ${operation.name}`);
    names.add(operation.name);
    try {
      ajv.compile(operation.inputSchema);
      ajv.compile(operation.outputSchema);
    } catch {
      return fail('contract_descriptor_invalid', `Invalid JSON schema for ${operation.name}`);
    }
  }
  return { lock, manifest, descriptor: { selector: manifest.contract, operations: descriptor.operations, changeEvents: descriptor.changeEvents } };
}

export interface Dependant { manifest: PluginManifest; enabled: boolean }

export function builtinSatisfies(req: ContractRequirement) {
  const builtin = contractDescriptor(req.id);
  return req.packageId === `contract-${req.id}-v${req.major}` && builtin?.selector.major === req.major &&
    req.digests.includes(builtin.selector.digest) && satisfies('1.0.0', req.range);
}

export function requireContractDependencies(manifest: PluginManifest, packages: Map<string, VerifiedPackage>) {
  if (manifest.contractDependencies?.length && !config.sharedContracts)
    return fail('shared_contracts_disabled', 'Enable shared contracts before loading contract dependencies');
  for (const req of manifest.contractDependencies ?? []) {
    if (builtinSatisfies(req)) continue;
    const candidate = packages.get(req.packageId);
    if (!candidate?.lock.enabled)
      return fail('contract_dependency_missing', `${manifest.id} requires enabled contract package ${req.packageId}`);
    const selected = candidate.descriptor.selector;
    if (selected.id !== req.id || selected.major !== req.major || !req.digests.includes(selected.digest) ||
        !satisfies(candidate.manifest.version, req.range))
      return fail('contract_dependency_conflict', `${manifest.id} requires ${req.packageId} ${req.range} with a vetted descriptor digest`);
  }
}

function validateGeneration(locks: Lock[], dependants: Iterable<Dependant>, previous?: Map<string, PackageManifest>) {
  if (locks.length > maxPackages) return fail('contract_package_limit', 'Too many installed contract packages');
  const authority = locks.length ? trust() : emptyTrust;
  const packages = new Map<string, VerifiedPackage>();
  const identities = new Set<string>();
  for (const lock of locks) {
    const pkg = verifyPackage(lock, authority);
    const { id, major } = pkg.descriptor.selector;
    const key = JSON.stringify([id, major]);
    if (packages.has(pkg.manifest.id) || (lock.enabled && identities.has(key)))
      return fail('contract_dependency_conflict', `Multiple packages provide ${id} major ${major}`);
    if (lock.enabled) identities.add(key);
    packages.set(pkg.manifest.id, pkg);
  }
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (pkg: VerifiedPackage) => {
    const id = pkg.manifest.id;
    if (done.has(id)) return;
    if (visiting.has(id)) return fail('contract_dependency_cycle', `Contract dependency cycle at ${id}`);
    visiting.add(id);
    requireContractDependencies(pkg.manifest, packages);
    for (const edge of pkg.manifest.contractDependencies ?? []) {
      const target = packages.get(edge.packageId);
      if (target?.lock.enabled) visit(target);
    }
    visiting.delete(id);
    done.add(id);
  };
  for (const pkg of packages.values()) if (pkg.lock.enabled) visit(pkg);
  for (const p of dependants) {
    if (packages.has(p.manifest.id))
      return fail('contract_dependency_conflict', `Package id ${p.manifest.id} belongs to an executable plugin`);
    if (!p.enabled) continue;
    requireContractDependencies(p.manifest, packages);
    for (const req of p.manifest.contractDependencies ?? []) {
      const old = previous?.get(req.packageId);
      const next = packages.get(req.packageId);
      if (old && next?.descriptor.selector.digest !== old.contract.digest)
        return fail('contract_dependency_conflict', `Disable dependant ${p.manifest.id} before changing its pinned definition`);
    }
  }
  return packages;
}

interface Generation { generation: number; packages: string }
export function activeGeneration(): Generation {
  return one<Generation>(`SELECT g.* FROM contract_generations g
    JOIN active_contract_generation a USING (generation)`)!;
}

export function currentLocks(): Lock[] {
  return JSON.parse(activeGeneration().packages);
}

export function preflightContracts(locks: Lock[], dependants: Iterable<Dependant>) {
  const previous = new Map(currentLocks().filter(lock => lock.enabled).map(lock => {
    const manifest = parseManifest(lock.manifestBytes);
    return [manifest.id, manifest];
  }));
  const next = validateGeneration(locks, dependants, previous);
  // Retain identities across removal and rollback to prevent equivocation.
  for (const row of all<{ packages: string }>('SELECT packages FROM contract_generations WHERE generation > 0')) {
    for (const lock of JSON.parse(row.packages) as Lock[]) {
      const old = parseManifest(lock.manifestBytes);
      for (const pkg of next.values()) {
        const { manifest, descriptor: { selector } } = pkg;
        if (old.id === manifest.id && (old.publisher !== manifest.publisher ||
            old.contract.id !== selector.id || old.contract.major !== selector.major ||
            (old.version === manifest.version && (pkg.lock.manifestBytes !== lock.manifestBytes ||
              canonical([pkg.lock.source.repo, pkg.lock.source.path, pkg.lock.source.commit]) !==
              canonical([lock.source.repo, lock.source.path, lock.source.commit])))))
          return fail('contract_release_conflict', `Contract release identity changed for ${manifest.id}`);
        if (old.contract.id === selector.id && old.contract.major === selector.major &&
            old.contract.revision === selector.revision && old.contract.digest !== selector.digest)
          return fail('contract_release_conflict', `Contract revision identity changed for ${selector.id}`);
      }
    }
  }
  return next;
}

let active = new Map<string, VerifiedPackage>();
export const activeContractPackages = () => active;
let recoveryError: string | undefined;
export function contractInventory() {
  return currentLocks().map(lock => ({ lock, manifest: parseManifest(lock.manifestBytes), error: recoveryError }));
}

function publish(next: Map<string, VerifiedPackage>) {
  publishContractPackages([...next.values()].filter(pkg => pkg.lock.enabled).map(pkg => pkg.descriptor));
  active = next;
  recoveryError = undefined;
}

export function recoverContracts() {
  publish(new Map());
  if (!currentLocks().length) return;
  try {
    publish(validateGeneration(currentLocks(), []));
  } catch (error) {
    recoveryError = (error as Error).message;
    console.error(`[contracts] Committed packages unavailable: ${recoveryError}`);
  }
}

export function commitContracts(expected: number, locks: Lock[], dependants: Iterable<Dependant>) {
  db.exec('BEGIN IMMEDIATE');
  let next: Map<string, VerifiedPackage>;
  try {
    if (activeGeneration().generation !== expected)
      return fail('plugin_plan_stale', 'Contract generation changed. Review a new preview.');
    next = preflightContracts(locks, dependants);
    const bytes = JSON.stringify(locks);
    if (activeGeneration().packages !== bytes) {
      run('INSERT INTO contract_generations(packages) VALUES (?)', bytes);
      run('UPDATE active_contract_generation SET generation = last_insert_rowid() WHERE singleton = 1');
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  // Contracts are data. The synchronous publication has no setup or await
  // window, and preflight refuses to invalidate any enabled provider's pin.
  publish(next);
}

export function previousLocks(id: string): Lock[] {
  const active = activeGeneration();
  const current: Lock[] = JSON.parse(active.packages);
  const existing = current.find(lock => parseManifest(lock.manifestBytes).id === id);
  if (!existing) return fail('contract_dependency_missing', `Contract package ${id} is not installed`);
  for (const generation of all<Generation>('SELECT * FROM contract_generations WHERE generation < ? ORDER BY generation DESC', active.generation)) {
    const prior = (JSON.parse(generation.packages) as Lock[]).find(lock => parseManifest(lock.manifestBytes).id === id);
    if (prior && prior.manifestBytes !== existing.manifestBytes)
      return replaceLock(current, { ...prior, enabled: existing.enabled });
  }
  return fail('contract_rollback_missing', `No prior release for ${id}`);
}

export function replaceLock(locks: Lock[], lock: Lock | undefined, id = lock && parseManifest(lock.manifestBytes).id) {
  const next = locks.filter(existing => parseManifest(existing.manifestBytes).id !== id);
  if (lock) next.push(lock);
  return next;
}
