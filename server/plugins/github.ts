import { upgradeImpact, type Migration } from './upgrade-impact.ts';
import { createUpgradeBackup } from './upgrade-backup.ts';
import { prepareLocalBatch } from './migrate-local.ts';
import { db } from '../db.ts';
import { connectionStamp, protectSettings, upgradeNotice } from './upgrade-settings.ts';
import { legacyPackage, unrestrictedDecision, approvals, approve, isolatedPackage, saveDecision, readDecision, type Decision } from './sandbox/approval.ts';
import fs from 'node:fs';
import { connectionPolicyAdvisory } from '../connection-policy-upgrades.ts';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { lt, rcompare, satisfies, valid } from 'semver';
import { randomToken } from '../crypto.ts';
import { all, now, one, run } from '../db.ts';
import type { ContractSelector } from '../contracts/registry.ts';
import { HttpError, badRequest } from '../http.ts';
import type { ContractRequirement, PluginManifest } from './api.ts';
import { type GithubSource, installedDir, plugins, upsertRow, validateManifest } from './manager.ts';
import { communityCatalog, type PluginCatalog } from './catalog.ts';
import { connectionOption, githubConnection, parseRepo, repositoryArchive, releaseChannel, releaseRef, resolveCommit, type GithubContext, type RepoRef, type RepositoryArchive } from './github-access.ts';

import { activeGeneration, approvedContractSources, builtinSatisfies, commitContracts, currentLocks, isSignedContractSource, preflightContracts, previousLocks, readContractPackage, replaceLock, requireContractDependencies } from './contract-packages.ts';

export { parseRepo, resolveCommit };
export type { RepoRef, GithubContext };
export interface UpdateOptions { channel?: 'latest' | 'release' | 'branch'; ref?: string | null; githubConnectionId?: string | null }
export interface UpdateRequest extends UpdateOptions { id: string }
export interface PlanChange {
  dependencies?:string[];
  tenants?: string[];
  permissions?: import('./sandbox/permissions.ts').Permissions;
  accessChanges?: {sourceChanged:boolean; added:import('./sandbox/permissions.ts').Grant[]; removed:import('./sandbox/permissions.ts').Grant[]};
  approvalRequired?: boolean;
  features?: string[];
  connectionPolicyAdvisory?: string;
  upgradeNotice?: string;
  contract?: { selector: ContractSelector; requires: ContractRequirement[] };
  id: string; name: string; fromVersion: string | null; version: string;
  action: 'install' | 'update'; dependency: boolean; source: GithubSource;
}
export interface PluginPlan {
  migration?: Migration;
  planId: string; expiresAt: number; changes: PlanChange[];
  affectedDependents: string[]; requiresReview: boolean;
}
interface Candidate { manifest: PluginManifest; archive: RepositoryArchive; source: GithubSource; rel: string; explicit: boolean }
interface StoredPlan {
  impact: string;
  digests: Map<string,string>; view: PluginPlan; owner: string; snapshot: string; candidates: Candidate[];
  contractGeneration: number; contractFingerprint?: string;
  archives: RepositoryArchive[]; timer: NodeJS.Timeout;
}
const plans = new Map<string, StoredPlan>();
const owner = (ctx: GithubContext) => ctx.user?.id ?? 'internal';
const stale = () => new HttpError(409, 'Plugin state changed or the preview expired. Review a new preview before applying.');

function cleanup(plan: StoredPlan) {
  clearTimeout(plan.timer);
  plans.delete(plan.view.planId);
  for (const a of plan.archives) fs.rmSync(a.dir, { recursive: true, force: true });
}

/** Include code and settings, not just versions: local hot reloads also invalidate previews. */
function snapshot(): string {
  const hash = createHash('sha256').update(String(activeGeneration().generation));
  const visit = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name === '.git') continue;
      const file = path.join(dir, e.name);
      hash.update(file);
      if (e.isDirectory()) visit(file);
      else if (e.isSymbolicLink()) hash.update(fs.readlinkSync(file));
      else if (e.isFile()) hash.update(fs.readFileSync(file));
    }
  };
  for (const p of [...plugins.plugins.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    hash.update(JSON.stringify([p.id, p.manifest, p.source, p.enabled, p.status, readDecision(p.id), one('SELECT settings_enc FROM plugins WHERE id = ?', p.id)]));
    visit(p.dir);
  }
  return hash.digest('hex');
}

function findPlugins(root: string, sub?: string): string[] {
  const base = sub ? path.resolve(root, sub) : root;
  if (base !== root && !base.startsWith(root + path.sep)) throw badRequest('Invalid plugin path');
  if (!fs.existsSync(base)) throw badRequest(`Path "${sub}" does not exist in the repository`);
  if (fs.existsSync(path.join(base, 'plugin.json'))) return [path.relative(root, base)];
  const out = pluginFolders(base).map((rel) => path.relative(root, path.join(base, rel)));
  if (!out.length) throw badRequest('No plugin.json found in the repository');
  return out;
}

/** Dependency discovery also scans helpers beside a repository-root plugin. */
function pluginFolders(root: string): string[] {
  const out: string[] = [];
  if (fs.existsSync(path.join(root, 'plugin.json'))) out.push('');
  for (const parent of [root, path.join(root, 'plugins')]) {
    if (!fs.existsSync(parent)) continue;
    for (const e of fs.readdirSync(parent, { withFileTypes: true })) {
      if (e.isDirectory() && fs.existsSync(path.join(parent, e.name, 'plugin.json'))) out.push(path.relative(root, path.join(parent, e.name)));
    }
  }
  return out;
}

function archiveSource(archive: RepositoryArchive, input: RepoRef, rel: string): GithubSource {
  return { type: 'github', repo: input.repo, ref: input.ref, channel: releaseChannel(input),
    path: rel.split(path.sep).join('/'), commit: archive.commit, githubConnectionId: archive.githubConnectionId };
}

function candidate(archive: RepositoryArchive, input: RepoRef, rel: string, explicit: boolean, expectedId?: string): Candidate {
  const source = archiveSource(archive, input, rel);
  const expectedContract = isSignedContractSource(source);
  let manifest: PluginManifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(archive.dir, rel, 'plugin.json'), 'utf8'));
  } catch (e: any) { throw badRequest(`${input.repo}/${rel || 'plugin.json'}: ${e.message}`); }
  if (expectedContract || manifest?.kind === 'contract') readContractPackage(path.join(archive.dir, rel), source);
  validateManifest(manifest);
  if (expectedId && manifest.id !== expectedId) throw badRequest(`The plugin at ${input.repo}/${rel} now has id "${manifest.id}"; expected "${expectedId}"`);
  return { manifest, archive, rel, explicit, source };
}

function contractCandidates(candidates: Candidate[]) {
  const inventory = plugins.list();
  return candidates.reduce((locks, c) => {
    const existing = inventory.find(p => p.id === c.manifest.id && p.manifest.kind === 'contract');
    const lock = readContractPackage(path.join(c.archive.dir, c.rel), c.source);
    return replaceLock(locks, { ...lock, enabled: existing?.enabled ?? true });
  }, currentLocks());
}

const contractFingerprint = (locks: ReturnType<typeof contractCandidates>) =>
  createHash('sha256').update(JSON.stringify(locks)).digest('hex');

function verifiedCandidates(candidates: Candidate[]) {
  if (candidates.some(c => c.manifest.kind === 'contract')) {
    if (candidates.some(c => c.manifest.kind !== 'contract'))
      throw badRequest('Install signed contract packages before installing executable providers');
    const locks = contractCandidates(candidates);
    preflightContracts(locks, plugins.plugins.values());
    return locks;
  }
  const packages = preflightContracts(currentLocks(), []);
  for (const c of candidates) {
    if (isSignedContractSource(c.source)) throw stale();
    if (packages.has(c.manifest.id)) throw badRequest(`Plugin id ${c.manifest.id} belongs to a contract package`);
    const file = path.join(c.archive.dir, c.rel, 'plugin.json');
    if (JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8'))) !== JSON.stringify(c.manifest)) throw stale();
    if (plugins.plugins.get(c.manifest.id)?.enabled !== false) requireContractDependencies(c.manifest, packages);
  }
}

function compatible(manifest: PluginManifest, range?: string): boolean {
  return !range || (!!valid(manifest.version) && satisfies(manifest.version, range));
}

export function updateOptions(input: unknown): UpdateOptions {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('Expected an object with an optional ref');
  const { ref, channel, githubConnectionId } = input as { ref?: unknown; channel?: unknown; githubConnectionId?: unknown };
  if (channel !== undefined && !['latest', 'release', 'branch'].includes(channel as string)) throw badRequest('channel must be latest, release or branch');
  if (channel === 'release' && (typeof ref !== 'string' || !ref.trim())) throw badRequest('A release tag is required');
  if (channel === 'latest' && ref != null) throw badRequest('The latest release channel does not accept a ref');
  if (ref !== undefined && ref !== null && (typeof ref !== 'string' || !ref.trim() || /[\x00-\x20\x7f]/.test(ref.trim()))) throw badRequest('ref must be a nonempty branch, tag or commit, or null for the default branch');
  const option = connectionOption(githubConnectionId);
  return { ...(channel ? { channel: channel as UpdateOptions['channel'] } : {}), ref: typeof ref === 'string' ? ref.trim() : ref, ...(option !== undefined ? { githubConnectionId: option } : {}) };
}

function installOptions(input: RepoRef): RepoRef {
  const parsed = parseRepo(input.repo, input.ref, input.path);
  const options = updateOptions({ ...input, ref: input.channel === 'latest' ? input.ref : parsed.ref });
  return { ...parsed, ...(options.channel ? { channel: options.channel } : {}) };
}

export async function previewInstall(input: RepoRef, ctx: GithubContext = {}, expectedId?: string): Promise<PluginPlan> {
  const parsed = installOptions(input);
  if (expectedId !== undefined && (typeof expectedId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(expectedId))) throw badRequest('Invalid expected plugin id');
  return buildPlan([{ input: parsed, expectedId }], [], ctx);
}

export async function previewInstalls(requests: unknown, ctx: GithubContext = {}): Promise<PluginPlan> {
  if (!Array.isArray(requests) || !requests.length || requests.length > 100 || requests.some(r => !r || typeof r !== 'object' || typeof r.expectedId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(r.expectedId)) || new Set(requests.map(r => r.expectedId)).size !== requests.length) throw badRequest('installs must contain 1–100 unique plugin listings with expectedId');
  return buildPlan(requests.map(r => ({ input: installOptions(r), expectedId: r.expectedId })), [], ctx);
}

export async function previewUpdates(requests: UpdateRequest[], ctx: GithubContext = {}): Promise<PluginPlan> {
  if (!Array.isArray(requests) || !requests.length || requests.length > 100 || requests.some((r) => !r || typeof r.id !== 'string') || new Set(requests.map((r) => r.id)).size !== requests.length) throw badRequest('updates must contain 1–100 unique plugin ids');
  return buildPlan(undefined, requests.map((r) => ({ id: r.id, ...updateOptions(r) })), ctx);
}

async function buildPlanNow(installations: { input: RepoRef; expectedId?: string }[] | undefined, updates: UpdateRequest[], ctx: GithubContext): Promise<PluginPlan> {
  ctx = { ...ctx, batch: { limits: new Map(), releases: new Map() }, installation: !!installations?.length && updates.length === 0 };
  const before = snapshot();
  const archives: RepositoryArchive[] = [];
  const fetched = new Map<string, Promise<RepositoryArchive>>();
  const resolvedInputs = new WeakMap<RepositoryArchive, RepoRef>();
  const selected = new Map<string, Candidate>();
  let catalog: PluginCatalog | undefined;
  const fetchArchive = async (input: RepoRef, access = ctx) => {
    const key = JSON.stringify([input.repo, input.ref, input.path, input.channel, access.githubConnectionId, access.preferredConnectionId]);
    if (!fetched.has(key)) fetched.set(key, (async () => {
      const resolved = await releaseRef(input, access);
      const a = await repositoryArchive(resolved, access);
      resolvedInputs.set(a, resolved); archives.push(a); return a;
    })());
    return fetched.get(key)!;
  };
  const add = (c: Candidate) => {
    const existing = selected.get(c.manifest.id);
    if (existing && JSON.stringify(existing.source) !== JSON.stringify(c.source)) throw badRequest(`Conflicting sources for plugin ${c.manifest.id}`);
    selected.set(c.manifest.id, c);
  };
  try {
    for (const { input, expectedId } of installations ?? []) {
      const a = await fetchArchive(input);
      const source = archiveSource(a, resolvedInputs.get(a)!, input.path ?? '');
      const rels = isSignedContractSource(source) ? [source.path] : findPlugins(a.dir, input.path);
      if (expectedId && rels.length !== 1) throw badRequest('A community listing must identify one plugin folder');
      for (const rel of rels) add(candidate(a, resolvedInputs.get(a)!, rel, true, expectedId));
    }
    for (const r of updates) {
      const p = plugins.get(r.id);
      const s = p.source;
      if (s?.type !== 'github') throw badRequest('Only plugins installed from GitHub can be updated');
      const policy = r.channel ?? (r.ref !== undefined ? 'branch' : releaseChannel(s));
      const pin = r.channel === undefined && r.ref === undefined && policy === 'release';
      // An existing pin follows its installed SHA, even if somebody moves the tag.
      const ref = pin ? s.commit : r.channel !== undefined ? r.ref ?? undefined : r.ref === undefined ? s.ref : r.ref ?? undefined;
      const input: RepoRef = { repo: s.repo, channel: pin ? 'branch' : policy, ref: policy === 'latest' ? undefined : ref, path: s.path };
      const a = await fetchArchive(input, { ...ctx, githubConnectionId: r.githubConnectionId === undefined ? ctx.githubConnectionId : r.githubConnectionId, preferredConnectionId: s.githubConnectionId });
      if (!fs.existsSync(path.join(a.dir, s.path, 'plugin.json'))) throw badRequest(`The repository no longer contains ${s.path || 'plugin.json'}`);
      const c = candidate(a, resolvedInputs.get(a)!, s.path, true, p.id);
      if (pin) { c.source.channel = 'release'; c.source.ref = s.ref; }
      add(c);
    }
    const visiting = new Set<string>();
    const done = new Set<string>();
    const ensure = async (manifest: PluginManifest, parent?: Candidate) => {
      if (visiting.has(manifest.id)) throw badRequest(`Dependency cycle involving ${manifest.id}`);
      if (done.has(manifest.id)) return;
      visiting.add(manifest.id);
      for (const id of manifest.dependencies ?? []) {
        const range = manifest.dependencyVersions?.[id];
        const installed = plugins.plugins.get(id);
        if (installed && !installed.enabled) throw badRequest(`Enable dependency ${id} before installing or updating ${manifest.id}`);
        let dep = selected.get(id);
        if (!dep && (!installed || !compatible(installed.manifest, range))) {
          if (installed) {
            const s = installed.source;
            if (!s) throw badRequest(`${manifest.id} requires ${id} ${range}; ${installed.manifest.version} is installed. ${installed.origin === 'builtin' ? 'Upgrade Switchboard' : 'Update the locally installed dependency'} first.`);
            if (releaseChannel(s) === 'release') throw badRequest(`Dependency ${id} is pinned to ${s.ref}; select a compatible release explicitly first`);
            const input = { repo: s.repo, ref: s.ref, path: s.path, channel: releaseChannel(s) };
            const a = await fetchArchive(input, { ...(parent?.archive.access ?? ctx), preferredConnectionId: s.githubConnectionId });
            dep = candidate(a, resolvedInputs.get(a)!, s.path, false, id);
            if (valid(installed.manifest.version) && valid(dep.manifest.version) && lt(dep.manifest.version, installed.manifest.version)) throw badRequest(`Dependency ${id} would be downgraded; choose a compatible tracked ref first`);
          } else {
            // A dependency may be another folder in the requested repository.
            if (parent) {
              const matches = pluginFolders(parent.archive.dir).filter((rel) => {
                try { return JSON.parse(fs.readFileSync(path.join(parent.archive.dir, rel, 'plugin.json'), 'utf8')).id === id; } catch { return false; }
              });
              if (matches.length > 1) throw badRequest(`Multiple folders provide dependency ${id}`);
              if (matches.length) {
                const rel = matches[0];
                if (releaseChannel(parent.source) !== 'branch' && /^[a-z][a-z0-9-]*-v\d/.test(parent.source.ref ?? '')) {
                  // A component's tag does not release its sibling folders.
                  const input: RepoRef = { repo: parent.source.repo, path: rel.split(path.sep).join('/'), channel: 'latest' };
                  const a = await fetchArchive(input, parent.archive.access);
                  dep = candidate(a, resolvedInputs.get(a)!, rel, false, id);
                } else dep = candidate(parent.archive, parent.source, rel, false, id);
              }
            }
            if (!dep) {
              catalog ??= await communityCatalog(parent?.archive.access ?? ctx);
              const listing = catalog.plugins.find((p) => p.id === id);
              if (!listing) throw badRequest(`Dependency ${id} is not installed and has no community catalog listing`);
              const input = parseRepo(listing.repo, listing.ref, listing.path);
              const a = await fetchArchive(input, parent?.archive.access ?? ctx);
              const rels = findPlugins(a.dir, input.path);
              if (rels.length !== 1) throw badRequest(`Catalog dependency ${id} must identify one plugin folder`);
              dep = candidate(a, resolvedInputs.get(a)!, rels[0], false, id);
            }
          }
          done.delete(id);
          add(dep);
        }
        const actual = dep?.manifest ?? installed!.manifest;
        if (actual.kind === 'contract') throw badRequest(`Declare ${id} as a typed contract dependency`);
        if (!compatible(actual, range)) throw badRequest(`${manifest.id} requires ${id} ${range}; candidate version is ${actual.version}. Choose a compatible tracked or catalog ref.`);
        await ensure(actual, dep ?? parent);
      }
      visiting.delete(manifest.id);
      done.add(manifest.id);
    };
    for (const c of selected.values()) if (plugins.plugins.get(c.manifest.id)?.enabled !== false) await ensure(c.manifest, c);
    // Check existing enabled dependents too, including requirements from multiple parents.
    const final = new Map(plugins.list().map((p) => [p.id, p.manifest]));
    for (const c of selected.values()) final.set(c.manifest.id, c.manifest);
    for (const [id, m] of final) {
      if (plugins.plugins.get(id)?.enabled === false) continue;
      for (const dep of m.dependencies ?? []) {
        const range = m.dependencyVersions?.[dep];
        if (selected.has(dep) && range && !compatible(final.get(dep)!, range)) throw badRequest(`Cannot upgrade ${dep}: ${id} requires ${range}, but the candidate is ${final.get(dep)!.version}`);
      }
    }
    if (selected.size && [...selected.values()].every(c => c.manifest.kind === 'contract')) {
      const inventory = new Map(plugins.list().map(p => [p.id, p]));
      let attempts = 0;
      let furthest = selected;
      const solve = async (choices: Map<string, Candidate>): Promise<Map<string, Candidate> | undefined> => {
        if (choices.size > furthest.size) furthest = choices;
        const edges = new Map<string, ContractRequirement[]>();
        for (const manifest of [
          ...[...inventory.values()].filter(p => p.enabled && !choices.has(p.id)).map(p => p.manifest),
          ...[...choices.values()].filter(c => inventory.get(c.manifest.id)?.enabled !== false).map(c => c.manifest),
        ]) {
          for (const edge of manifest.contractDependencies ?? []) {
            if (builtinSatisfies(edge)) continue;
            const requirements = edges.get(edge.packageId) ?? [];
            requirements.push(edge);
            edges.set(edge.packageId, requirements);
          }
        }
        let missing: ContractRequirement[] | undefined;
        for (const [id, requirements] of edges) {
          const installed = inventory.get(id);
          const manifest = choices.get(id)?.manifest ?? installed?.manifest;
          if (!manifest) {
            missing ??= requirements;
            continue;
          }
          const selector = (manifest as PluginManifest & { contract?: ContractSelector }).contract;
          if (installed?.enabled === false || manifest.kind !== 'contract' || !selector ||
              requirements.some(edge => selector.id !== edge.id || selector.major !== edge.major ||
                !edge.digests.includes(selector.digest) || !satisfies(manifest.version, edge.range))) return;
        }
        if (!missing) return choices;
        const sources = approvedContractSources(missing).sort((a, b) => rcompare(a.version, b.version));
        for (const source of sources) {
          if (sources.some(other => other !== source && other.version === source.version &&
              (other.commit !== source.commit || other.path !== source.path || other.repo !== source.repo)))
            throw badRequest(`Multiple signed sources claim ${source.packageId} ${source.version}`);
          if (++attempts > 64 || choices.size >= 32) throw badRequest('Contract dependency resolution exceeds its search limit');
          const input = { ...parseRepo(source.repo, source.commit, source.path || undefined), channel: 'branch' as const };
          if ((input.path ?? '') !== source.path || input.repo !== source.repo) throw badRequest('Invalid signed contract source');
          const archive = await fetchArchive(input, ctx);
          if (archive.commit !== source.commit) throw stale();
          const dep = candidate(archive, resolvedInputs.get(archive)!, source.path, false, source.packageId);
          if (dep.manifest.kind !== 'contract') throw badRequest(`Signed source must provide a contract package for ${source.packageId}`);
          const solution = await solve(new Map(choices).set(dep.manifest.id, dep));
          if (solution) return solution;
        }
      };
      const solution = await solve(selected);
      for (const choice of (solution ?? furthest).values()) add(choice);
      // The final authoritative preflight reports the failing edge when no
      // complete solution satisfies the selected and installed pins.
    }
    for (const c of selected.values()) final.set(c.manifest.id, c.manifest);
    const changed = new Set(selected.keys());
    const affected = new Set<string>();
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const [id, manifest] of final) {
        if (changed.has(id) || affected.has(id)) continue;
        const needs = [...manifest.dependencies ?? [], ...(manifest.contractDependencies ?? []).map(edge => edge.packageId)];
        if (needs.some(dep => changed.has(dep) || affected.has(dep))) {
          affected.add(id);
          expanded = true;
        }
      }
    }
    if (snapshot() !== before) throw stale();
    const contractLocks = verifiedCandidates([...selected.values()]);
    const previousPlugins = new Map(plugins.list().map(p => [p.id, p]));
    const digests = new Map<string,string>();
    const changes = [...selected.values()].map((c): PlanChange => {
      const pkg = 'permissions' in c.manifest ? isolatedPackage(path.join(c.archive.dir,c.rel),c.manifest,c.source) : undefined;
      if (pkg) digests.set(c.manifest.id,pkg.digest);
      const legacy = !pkg && c.manifest.kind !== 'contract' ? legacyPackage(path.join(c.archive.dir,c.rel),c.manifest,c.source) : undefined;
      if (legacy) {
        const prior = readDecision(c.manifest.id);
        if (prior && !prior.unrestricted) throw badRequest('Cannot remove the permission declaration from an isolated plugin');
        digests.set(c.manifest.id,legacy.digest);
      }
      const previous = previousPlugins.get(c.manifest.id);
      const selector = (c.manifest as PluginManifest & { contract?: ContractSelector }).contract;
      return {
        id: c.manifest.id, name: c.manifest.name, fromVersion: previous?.manifest.version ?? null,
        version: c.manifest.version, action: previous ? 'update' : 'install', dependency: !c.explicit,
        ...(previous && (pkg || legacy) ? {accessChanges:{
          sourceChanged:previous.source?.repo.toLowerCase()!==c.source.repo.toLowerCase() || previous.source?.path!==c.source.path,
          added:pkg?.review.added ?? [], removed:pkg?.review.removed ?? [],
        }} : {}),
        ...(legacy ? {dependencies:legacy.dependencies,approvalRequired:!legacy.approved} : {}),
        ...(pkg ? { dependencies:pkg.dependencies, permissions:pkg.declaration, tenants:pkg.tenants, approvalRequired:pkg.review.requiresReview, features:pkg.review.candidate.features } : {}),
        upgradeNotice: upgradeNotice(previous, c),
        source: c.source, connectionPolicyAdvisory: connectionPolicyAdvisory(previous?.manifest.version ?? null, c.manifest),
        ...(c.manifest.kind === 'contract' && selector ? { contract: {
          selector, requires: c.manifest.contractDependencies ?? [],
        } } : {}),
      };
    });
    const view: PluginPlan = { planId: randomToken(24), expiresAt: now() + 10 * 60_000, changes, affectedDependents: [...affected].sort(), requiresReview: changes.some((c) => c.approvalRequired || (c.dependency && c.action === 'update') || c.connectionPolicyAdvisory || c.upgradeNotice) };
    const impact = upgradeImpact(changes, view.affectedDependents, previousPlugins);
    if (impact.view) {
      view.migration = impact.view;
      if (impact.view.services.some(s => s.action !== 'review')) view.requiresReview = true;
    }
    // Bound retained previews; another tab can simply request a new one.
    for (const p of [...plans.values()].filter((p) => p.owner === owner(ctx)).slice(0, -9)) cleanup(p);
    if (plans.size >= 100) cleanup(plans.values().next().value!);
    const timer = setTimeout(() => { const p = plans.get(view.planId); if (p) cleanup(p); }, 10 * 60_000);
    timer.unref();
    plans.set(view.planId, { impact: impact.fingerprint, digests, view, owner: owner(ctx), snapshot: before, candidates: [...selected.values()], contractGeneration: activeGeneration().generation,
      contractFingerprint: contractLocks && contractFingerprint(contractLocks), archives, timer });
    return view;
  } catch (e) { for (const a of archives) fs.rmSync(a.dir, { recursive: true, force: true }); throw e; }
}

function buildPlan(installations: { input: RepoRef; expectedId?: string }[] | undefined, updates: UpdateRequest[], ctx: GithubContext) {
  return plugins.serial(() => buildPlanNow(installations, updates, ctx));
}

function place(c: Candidate) {
  const id = c.manifest.id;
  const dest = path.join(installedDir(), id);
  const staging = path.join(installedDir(), `.${id}.new-${randomToken(4)}`);
  plugins.quiet(id, 10_000);
  try {
    fs.cpSync(path.join(c.archive.dir, c.rel), staging, { recursive: true });
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(staging, dest);
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
  upsertRow(id);
  const previous = plugins.plugins.get(id);
  const settings = one('SELECT settings_enc FROM plugins WHERE id = ?', id).settings_enc;
  const connections = previous && !previous.manifest.permissions && c.manifest.permissions && previous.source &&
    previous.source.repo.toLowerCase() === c.source.repo.toLowerCase() && previous.source.path === c.source.path
    ? [...new Set([id,...previous.services.map(service=>service.id)])].flatMap(serviceId=>
      all("SELECT * FROM connections WHERE service_id=? AND peer_id IS NULL", serviceId).map(connectionStamp))
    : [];
  const protectedSettings = previous ? protectSettings(previous, c, settings, connections)
    : protectSettings({manifest: {id, name: id, version: 'unknown'}}, c, settings);
  run('UPDATE plugins SET settings_enc = ?, source = ?, installed_at = COALESCE(installed_at, ?), updated_at = ? WHERE id = ?', protectedSettings, JSON.stringify(c.source), now(), now(), id);
}

async function applyPlanNow(planId: string, ctx: GithubContext, reload: (ids: string[]) => Promise<void>, decisions:unknown = [], migrationReviewed = false) {
  if (typeof planId !== 'string') throw badRequest('planId is required');
  const plan = plans.get(planId);
  if (!plan || plan.owner !== owner(ctx)) throw stale();
  if (plan.view.expiresAt <= now() || snapshot() !== plan.snapshot) { cleanup(plan); throw stale(); }
  clearTimeout(plan.timer);
  const ids = plan.candidates.map((c) => c.manifest.id);
  const activeBefore = [...plugins.plugins.values()].filter((p) => p.status === 'active').map((p) => p.id);
  const installed = new Map(plugins.list().map(p => [p.id, p]));
  const changes = plan.candidates.map((c) => {
    const s = installed.get(c.manifest.id)?.source;
    return { id: c.manifest.id, from: s?.commit ?? null, to: c.source.commit, fromRef: s?.ref ?? null, ref: c.source.ref ?? null };
  });
  const backups: { id: string; backup: string; existed: boolean; prior?: Decision; row: any }[] = [];
  let placed = false;
  try {
    const parsed = approvals.safeParse(decisions);
    if (!parsed.success || parsed.data.some(d => !plan.digests.has(d.id))) throw badRequest('Invalid plugin approvals');
    const accepted = new Map<string,Decision>();
    for (const c of plan.candidates) {
      if (!plan.digests.has(c.manifest.id)) continue;
      const choice = parsed.data.find(d => d.id === c.manifest.id);
      if (!('permissions' in c.manifest)) {
        const legacy = legacyPackage(path.join(c.archive.dir,c.rel),c.manifest,c.source);
        if (legacy.digest !== plan.digests.get(c.manifest.id)) throw stale();
        if (!legacy.approved && !choice?.unrestricted) throw badRequest('Explicit unrestricted approval required');
        accepted.set(c.manifest.id,unrestrictedDecision(legacy,owner(ctx)));
        continue;
      }
      if (choice?.unrestricted) throw badRequest('Invalid isolated approval');
      const pkg = isolatedPackage(path.join(c.archive.dir,c.rel),c.manifest,c.source);
      if (pkg.digest !== plan.digests.get(c.manifest.id)) throw stale();
      accepted.set(c.manifest.id,approve(pkg,owner(ctx),choice?.features,choice?.tenants));
    }
    // Recheck explicit/successful saved connections before code can be installed.
    for (const c of plan.candidates) {
      if (c.source.githubConnectionId) {
        if (!ctx.user) throw badRequest('The GitHub connection is no longer accessible');
        githubConnection(ctx.user.id, c.source.githubConnectionId);
      }
      if (c.manifest.kind === 'contract') await recheckContractSource(c.source, ctx);
    }
    if (snapshot() !== plan.snapshot) throw stale();
    const locks = verifiedCandidates(plan.candidates);
    if (locks) {
      if (contractFingerprint(locks) !== plan.contractFingerprint) throw stale();
      commitContracts(plan.contractGeneration, locks, plugins.plugins.values());
      return { ids, changes };
    }
    return await plugins.fenceLifecycle(ids, async () => {
      try {
        const impact = upgradeImpact(plan.view.changes, plan.view.affectedDependents, installed);
        if (impact.fingerprint !== plan.impact) throw stale();
        if (impact.view?.blocked) throw badRequest('Resolve blocked migrations before updating.');
        if (impact.view?.services.some(s => s.action !== 'review') && ctx.user && !migrationReviewed) throw badRequest('Review the migration plan before updating.');
        let backupId: string | undefined;
        if (impact.view) {
          try { backupId = createUpgradeBackup(); }
          catch { throw badRequest('Backup failed. Check free space, file permissions and active writers. No plugins were replaced.'); }
        }
        for (const id of ids) {
          const dest = path.join(installedDir(), id);
          const backup = path.join(installedDir(), `.${id}.previous-${randomToken(8)}`);
          const existed = fs.existsSync(dest);
          backups.push({ id, backup, existed, prior:readDecision(id), row: one('SELECT * FROM plugins WHERE id = ?', id) });
          if (existed) fs.cpSync(dest, backup, { recursive: true });
        }
        placed = true;
        for (const c of plan.candidates) {
          const decision = accepted.get(c.manifest.id);
          if (decision) saveDecision(c.manifest.id,decision);
          place(c);
        }
        await reload(ids);
        for (const id of new Set([...ids, ...activeBefore])) {
          const p = plugins.get(id);
          if (p.status === 'error' || (p.enabled && p.status !== 'active')) throw badRequest(`Could not activate ${id}: ${p.error ?? p.status}`);
        }
        let migrated = 0;
        if (migrationReviewed && impact.local.size) {
          const batches: Awaited<ReturnType<typeof prepareLocalBatch>>[] = [];
          let committed = false;
          try {
            for (const [plugin, connections] of impact.local) {
              batches.push(await prepareLocalBatch(plugin, connections));
              migrated += connections.length;
            }
            db.exec('BEGIN IMMEDIATE');
            try {
              for (const batch of batches) batch.apply();
              db.exec('COMMIT');
              committed = true;
            } finally { if (db.isTransaction) db.exec('ROLLBACK'); }
          } catch {
            throw badRequest('Local conversion failed. Keep the original database and check the plugin upgrade guide.');
          } finally {
            for (const batch of batches) batch.cleanup(committed);
          }
        }
        return { ids, changes, backupId, migrated };
      } catch (e) {
        if (placed) {
          for (const b of backups) {
            plugins.quiet(b.id, 10_000);
            fs.rmSync(path.join(installedDir(), b.id), { recursive: true, force: true });
            if (b.existed) fs.renameSync(b.backup, path.join(installedDir(), b.id));
            saveDecision(b.id,b.prior);
            if (b.row) run('UPDATE plugins SET enabled = ?, source = ?, settings_enc = ?, installed_at = ?, updated_at = ? WHERE id = ?', b.row.enabled, b.row.source, b.row.settings_enc, b.row.installed_at, b.row.updated_at, b.id);
            else run('DELETE FROM plugins WHERE id = ?', b.id);
          }
          await reload(ids);
        }
        throw e;
      }
    });
  } finally {
    for (const b of backups) fs.rmSync(b.backup, { recursive: true, force: true });
    cleanup(plan);
  }
}

export function applyPlan(planId: string, ctx: GithubContext = {}, decisions:unknown = [], migrationReviewed = false) {
  return plugins.mutate((reload) => applyPlanNow(planId, ctx, reload, decisions, migrationReviewed));
}

function requireReview(plan: PluginPlan) {
  if (plan.requiresReview) {
    const error = new HttpError(409, 'Review the coordinated plugin changes and upgrade notices before applying.');
    Object.assign(error, { code: 'plugin_review_required', plan });
    throw error;
  }
}

export async function install(input: RepoRef, ctx: GithubContext = {}): Promise<string[]> {
  return plugins.mutate(async (reload) => {
    const plan = await buildPlanNow([{ input: installOptions(input) }], [], ctx);
    requireReview(plan);
    return (await applyPlanNow(plan.planId, ctx, reload)).ids;
  });
}

export async function update(id: string, options: UpdateOptions = {}, ctx: GithubContext = {}) {
  return plugins.mutate(async (reload) => {
    const plan = await buildPlanNow(undefined, [{ id, ...updateOptions(options) }], ctx);
    requireReview(plan);
    return (await applyPlanNow(plan.planId, ctx, reload)).changes.find((c) => c.id === id)!;
  });
}

export async function checkUpdates(ctx: GithubContext = {}) {
  ctx = { ...ctx, batch: { limits: new Map(), releases: new Map() }, installation: false };
  const installed = plugins.list().filter((p) => p.source?.type === 'github');
  const latest = new Map<string, Promise<string>>();
  // Finish each lookup before starting the next so a rate limit stops further requests on that credential.
  const results = [];
  for (const p of installed) {
    const s = p.source!;
    const key = JSON.stringify([s.repo, s.ref, s.path, s.channel, s.githubConnectionId, ctx.githubConnectionId]);
    try {
      if (!latest.has(key)) {
        const access = { ...ctx, preferredConnectionId: s.githubConnectionId };
        latest.set(key, releaseChannel(s) === 'release' ? Promise.resolve(s.commit)
          : releaseRef(s, access).then((input) => resolveCommit(s.repo, input.ref, access)));
      }
      const commit = await latest.get(key)!;
      results.push({ id: p.id, ref: s.ref ?? null, current: s.commit, latest: commit, updateAvailable: commit !== s.commit });
    } catch (e: any) { results.push({ id: p.id, ref: s.ref ?? null, current: s.commit, error: e.message, updateAvailable: false }); }
  }
  return results;
}

export async function uninstall(id: string) {
  return plugins.mutate(async (reload) => {
    const p = plugins.get(id);
    if (p.manifest.kind === 'contract') {
      plugins.changeContract(id, 'remove');
      return;
    }
    if (p.origin !== 'installed') throw badRequest('Built-in plugins cannot be removed; disable them instead');
    await plugins.fenceLifecycle([id], async () => {
      plugins.quiet(id);
      fs.rmSync(p.dir, { recursive: true, force: true });
      saveDecision(id);
      run('UPDATE plugins SET source = NULL, installed_at = NULL, updated_at = NULL WHERE id = ?', id);
      await reload([id]);
    });
  });
}

async function recheckContractSource(source: GithubSource, ctx: GithubContext) {
  const commit = await resolveCommit(source.repo, source.commit, { ...ctx, githubConnectionId: source.githubConnectionId });
  if (commit !== source.commit) throw stale();
}

export function rollbackContract(id: string, ctx: GithubContext) {
  return plugins.serial(async () => {
    const target = previousLocks(id).find(lock => JSON.parse(lock.manifestBytes).id === id);
    if (!target) throw badRequest('No previous contract release');
    if (target.source.githubConnectionId && !ctx.user)
      throw badRequest('The GitHub connection is no longer accessible');
    await recheckContractSource(target.source, ctx);
    plugins.changeContract(id, 'rollback');
  });
}
