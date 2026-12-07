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

function matchesReleaseSource(source: GithubSource, release: Pick<SignedRelease, 'repo' | 'commit' | 'path'>) {
  return typeof release.repo === 'string' && release.repo.toLowerCase() === source.repo.toLowerCase() &&
    release.commit === source.commit && release.path === source.path;
}

export function isSignedContractSource(source: GithubSource) {
  const authority = trust();
  return authority.releases.some(entry => {
    const release = entry?.release;
    if (!release || !matchesReleaseSource(source, release)) return false;
    const owner = authority.publishers.find(p => p.id === release.publisher);
    return !!owner && signedBy(entry, owner.key);
  }) || currentLocks().some(lock => matchesReleaseSource(source, lock.source));
}

const schemaValueKeywords = new Set([
  'type', 'title', 'description', 'required', 'enum', 'const', 'minLength', 'maxLength',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
  'minItems', 'maxItems', 'minProperties', 'maxProperties', 'additionalProperties',
]);

function boundedSchemas(schemas: Record<string, unknown>[]) {
  let remaining = 1200;
  for (const root of schemas) {
    const visit = (value: unknown, depth: number, container: 'schema' | 'properties' | 'alternatives' | 'value'): void => {
      if (--remaining < 0 || depth > 12)
        return fail('contract_descriptor_invalid', 'Contract schema exceeds its bounded dialect budget');
      if (Array.isArray(value)) {
        if (value.length > (container === 'alternatives' ? 8 : 64))
          return fail('contract_descriptor_invalid', 'Contract schema array exceeds its limit');
        for (const child of value) visit(child, depth + 1, container === 'alternatives' ? 'schema' : 'value');
        return;
      }
      if (!record(value)) return;
      for (const [key, child] of Object.entries(value)) {
        if (container === 'properties') visit(child, depth + 1, 'schema');
        else if (container === 'value') visit(child, depth + 1, 'value');
        else if (key === 'properties' || (key === 'definitions' && value === root)) visit(child, depth + 1, 'properties');
        else if (key === 'items' || key === 'additionalProperties') {
          if (Array.isArray(child)) return fail('contract_descriptor_invalid', 'Tuple schemas are outside the contract schema dialect');
          visit(child, depth + 1, 'schema');
        }
        else if (key === 'anyOf' || key === 'oneOf' || key === 'allOf') visit(child, depth + 1, 'alternatives');
        else if (key === '$schema' && child === 'http://json-schema.org/draft-07/schema#' && value === root) continue;
        else if (key === '$ref') {
          const ref = typeof child === 'string' && /^#\/definitions\/([a-zA-Z0-9_-]+)$/.exec(child);
          if (!ref || !record(root.definitions) || !Object.hasOwn(root.definitions, ref[1]))
            return fail('contract_descriptor_invalid', 'Expected a local contract schema definition');
          visit(root.definitions[ref[1]], depth + 1, 'schema');
        } else if (schemaValueKeywords.has(key)) visit(child, depth + 1, 'value');
        else return fail('contract_descriptor_invalid', `Unsupported contract schema keyword ${key}`);
      }
    };
    visit(root, 0, 'schema');
  }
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
  const signed = authority.releases.some(entry =>
    entry && record(entry.release) && matchesReleaseSource(lock.source, entry.release) &&
    canonical(entry.release) === canonical({ ...release, repo: entry.release.repo }) &&
    signedBy(entry, publisher.key));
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
  const schemas: Record<string, unknown>[] = [];
  for (const operation of descriptor.operations) {
    if (!record(operation) || !ownKeys(operation, ['name', 'category', 'effect', 'policy', 'inputSchema', 'outputSchema']) ||
        typeof operation.name !== 'string' || !operation.name.startsWith(id + '.') ||
        !/^[a-z0-9.-]{1,160}$/.test(operation.name) || names.has(operation.name) || operation.category !== id ||
        !record(operation.inputSchema) || !record(operation.outputSchema))
      return fail('contract_descriptor_invalid', `Invalid operation in ${manifest.id}`);
    if (operation.policy !== 'standard-v1' || (operation.effect !== 'read' && operation.effect !== 'durable'))
      return fail('core_upgrade_required', `Unsupported contract effect or policy in ${operation.name}`);
    names.add(operation.name);
    schemas.push(operation.inputSchema, operation.outputSchema);
  }
  boundedSchemas(schemas);
  const ajv = new Ajv({ strict: true });
  for (const schema of schemas) {
    try { ajv.compile(schema); }
    catch { return fail('contract_descriptor_invalid', `Invalid JSON schema in ${manifest.id}`); }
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
      const effective = builtinSatisfies(req) ? contractDescriptor(req.id)?.selector.digest : next?.descriptor.selector.digest;
      if (old && effective !== old.contract.digest)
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
              canonical([pkg.lock.source.repo.toLowerCase(), pkg.lock.source.path, pkg.lock.source.commit]) !==
              canonical([lock.source.repo.toLowerCase(), lock.source.path, lock.source.commit])))))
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
let recoveryErrors = new Map<string, string>();
let trustStamp: string | undefined;

function authorityStamp() {
  try {
    const stat = fs.lstatSync(path.join(config.dataDir, contractTrustFilename), { bigint: true });
    return `${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? 'unavailable';
  }
}

export function activeContractPackages() {
  if ((active.size || recoveryErrors.size) && authorityStamp() !== trustStamp) recoverContracts();
  return active;
}

export function contractInventory() {
  activeContractPackages();
  return currentLocks().map(lock => {
    const manifest = parseManifest(lock.manifestBytes);
    return { lock, manifest, error: recoveryErrors.get(manifest.id) };
  });
}

function publish(next: Map<string, VerifiedPackage>, errors = new Map<string, string>()) {
  publishContractPackages([...next.values()].filter(pkg => pkg.lock.enabled).map(pkg => pkg.descriptor), activeContractPackages);
  active = next;
  recoveryErrors = errors;
}

export function recoverContracts() {
  trustStamp = authorityStamp();
  const locks = currentLocks();
  const next = new Map<string, VerifiedPackage>();
  const errors = new Map<string, string>();
  let authority: Trust | undefined;
  let trustError: unknown;
  try { authority = locks.length ? trust() : emptyTrust; }
  catch (error) { trustError = error; }
  for (const lock of locks) {
    const id = parseManifest(lock.manifestBytes).id;
    try {
      if (!authority) throw trustError;
      const verified = verifyPackage(lock, authority);
      next.set(id, verified);
    } catch (error) {
      errors.set(id, (error as Error).message);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, pkg] of next) {
      if (!pkg.lock.enabled) continue;
      try { requireContractDependencies(pkg.manifest, next); }
      catch (error) {
        next.delete(id);
        errors.set(id, (error as Error).message);
        changed = true;
      }
    }
  }
  publish(next, errors);
}

export function commitContracts(expected: number, locks: Lock[], dependants: Iterable<Dependant>, removeQuarantined = false) {
  const verifiedStamp = authorityStamp();
  db.exec('BEGIN IMMEDIATE');
  let next: Map<string, VerifiedPackage>;
  const errors = new Map<string, string>();
  try {
    if (activeGeneration().generation !== expected)
      return fail('plugin_plan_stale', 'Contract generation changed. Review a new preview.');
    if (removeQuarantined) {
      // Only a pure removal of quarantined entries may retain existing
      // quarantine. This path can never admit changed or unverified bytes.
      const current = new Map(contractInventory().map(pkg => [pkg.manifest.id, pkg]));
      const remaining = new Set(locks.map(lock => parseManifest(lock.manifestBytes).id));
      if (current.size <= locks.length || remaining.size !== locks.length ||
          locks.some(lock => {
            const previous = current.get(parseManifest(lock.manifestBytes).id);
            return !previous || canonical(previous.lock) !== canonical(lock);
          }) || [...current.values()].some(pkg => !remaining.has(pkg.manifest.id) && !pkg.error))
        return fail('contract_dependency_conflict', 'Quarantine cleanup may only remove quarantined packages');
      const available = activeContractPackages();
      const admittedDependants = [...dependants].filter(p => {
        try {
          if (p.enabled) requireContractDependencies(p.manifest, available);
          return true;
        } catch { return false; }
      });
      for (const pkg of current.values()) {
        if (pkg.error && remaining.has(pkg.manifest.id)) errors.set(pkg.manifest.id, pkg.error);
      }
      next = preflightContracts(locks.filter(lock => !errors.has(parseManifest(lock.manifestBytes).id)), admittedDependants);
    } else {
      next = preflightContracts(locks, dependants);
    }
    const bytes = JSON.stringify(locks);
    if (activeGeneration().packages !== bytes) {
      run('INSERT INTO contract_generations(packages) VALUES (?)', bytes);
      run('UPDATE active_contract_generation SET generation = last_insert_rowid() WHERE singleton = 1');
    }
    if (authorityStamp() !== verifiedStamp)
      return fail('plugin_plan_stale', 'Contract authority changed. Review a new preview.');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  // Contracts are data. The synchronous publication has no setup or await
  // window, and preflight refuses to invalidate any enabled provider's pin.
  trustStamp = verifiedStamp;
  publish(next, errors);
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
