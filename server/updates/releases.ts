import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import semver from 'semver';
import { config } from '../config.ts';

export const UPSTREAM = 'tader/switchboard';
export const IMAGE = `ghcr.io/${UPSTREAM}`;
export type Channel = 'stable' | 'development';
export interface Build { version: string; revision: string | null; mode: 'checkout' | 'compose' | 'runtime' | 'unmanaged'; custom: boolean }
export interface Target { version: string; revision: string; channel: Channel | 'validated-main'; notes: string; url: string; baseRevision?: string; protocol: 1; image?: string; runtime?: { origin: string; version: string; revision: string; protocol: number; platform: string; arch: string; archive: string; sha256: string } }
function detectBuild(): Build {
  const version = JSON.parse(fs.readFileSync(path.join(config.root, 'package.json'), 'utf8')).version;
  try {
    const b = JSON.parse(fs.readFileSync(path.join(config.root, 'build-info.json'), 'utf8'));
    if (!/^[a-f0-9]{40}$/.test(b.revision) || b.version !== version) throw Error();
    return { version, revision: b.revision, mode: process.env.SWITCHBOARD_INSTALL_MODE === 'runtime' ? 'runtime' : process.env.SWITCHBOARD_INSTALL_MODE === 'compose' ? 'compose' : 'checkout', custom: false };
  } catch { /* Ordinary checkout or an unidentifiable archive. */ }
  try {
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: config.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: config.root, encoding: 'utf8' }).trim();
    return { version, revision, mode: 'checkout', custom: !!dirty };
  } catch { return { version, revision: null, mode: process.env.SWITCHBOARD_INSTALL_MODE === 'compose' ? 'compose' : 'unmanaged', custom: true }; }
}
const identities = new Map<string, Build>();
/** Report the process's startup identity even if its checkout is moved without restarting. */
export function runningBuild(): Build {
  let build = identities.get(config.root);
  if (!build) { build = detectBuild(); identities.set(config.root, build); }
  let changed = false;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(config.root, 'package.json'), 'utf8'));
    changed = pkg.version !== build.version;
    if (fs.existsSync(path.join(config.root, '.git'))) {
      const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: config.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: config.root, encoding: 'utf8' }).trim().split('\n').filter(line => line && !/^\?\? (build-info\.json|\.prepared)$/.test(line)).join('\n');
      changed ||= revision !== build.revision || !!dirty;
    }
  } catch { changed = true; }
  return { ...build, custom: build.custom || changed };
}
export async function github(endpoint: string, fetcher: typeof fetch = fetch): Promise<any> {
  const r = await fetcher(`https://api.github.com/repos/${UPSTREAM}/${endpoint}`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'switchboard-updates' }, signal: AbortSignal.timeout(20_000), redirect: 'error' });
  if (!r.ok) throw Error('Release service unavailable. Try again later.');
  return r.json();
}
export async function imageDigest(revision: string, fetcher: typeof fetch = fetch): Promise<string> {
  if (!/^[a-f0-9]{40}$/.test(revision)) throw Error('Invalid revision');
  const auth = await fetcher(`https://ghcr.io/token?service=ghcr.io&scope=repository:${UPSTREAM}:pull`, { signal: AbortSignal.timeout(20_000) });
  if (!auth.ok) throw Error('Image is not ready');
  const { token } = await auth.json() as { token: string };
  const r = await fetcher(`https://ghcr.io/v2/${UPSTREAM}/manifests/sha-${revision}`, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json' }, signal: AbortSignal.timeout(20_000), redirect: 'error' });
  const digest = r.headers.get('docker-content-digest');
  if (!r.ok || !digest || !/^sha256:[a-f0-9]{64}$/.test(digest)) throw Error('Published release image is not ready yet');
  return `${IMAGE}@${digest}`;
}
export function isDevelopmentVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+-alpha\.\d+$/.test(version) && semver.valid(version) === version;
}

export function eligible(build: Build, target: Target): boolean {
  if (build.custom || !build.revision || !semver.valid(build.version) || !semver.valid(target.version)) return false;
  return target.protocol === 1 && target.baseRevision === build.revision && target.revision !== build.revision &&
    semver.gt(target.version, build.version) &&
    (target.channel === 'stable' ? !semver.prerelease(target.version) : target.channel === 'development' && isDevelopmentVersion(target.version));
}

interface Release { tag_name: string; draft: boolean; prerelease: boolean; body?: string }
async function developmentRelease(fetcher: typeof fetch): Promise<Release> {
  // A slow build can publish after a newer alpha. Order by numeric version.
  for (let page = 1; page <= 5; page++) {
    const releases: Release[] = await github(`releases?per_page=100&page=${page}`, fetcher);
    const latest = releases.filter(r => r.draft === false && r.prerelease === true &&
      typeof r.tag_name === 'string' && r.tag_name.startsWith('v') && isDevelopmentVersion(r.tag_name.slice(1)))
      .sort((a, b) => semver.rcompare(a.tag_name, b.tag_name))[0];
    if (latest) return latest;
    if (releases.length < 100) break;
  }
  throw Error('No development release is ready');
}

export async function selectTarget(channel: Channel, mode: Build['mode'], fetcher: typeof fetch = fetch, sourceBuild = false): Promise<Target> {
  if (channel !== 'development' && channel !== 'stable') throw Error('Invalid release channel');
  if (mode === 'runtime' && channel !== 'stable') throw Error('Prepared runtimes require stable releases');
  const release: Release = channel === 'development' ? await developmentRelease(fetcher) : await github('releases/latest', fetcher);
  if (channel === 'stable' && (release.draft || release.prerelease || !/^v\d+\.\d+\.\d+$/.test(release.tag_name))) throw Error('No stable release is ready');
  const { sha: revision } = await github(`commits/${release.tag_name}`, fetcher);
  const version = release.tag_name.slice(1);
  const notes = String(release.body ?? '').slice(0, 40_000);
  const url = `https://github.com/${UPSTREAM}/releases/tag/${release.tag_name}`;
  if (!/^[a-f0-9]{40}$/.test(revision)) throw Error('Invalid release revision');
  const file = await github(`contents/package.json?ref=${revision}`, fetcher);
  const pkg = JSON.parse(Buffer.from(file.content, 'base64').toString());
  if (pkg.managedUpgradeProtocol !== 1) throw Error('This release does not support gated managed startup; use a compatible release');
  if (!semver.valid(pkg.version) || pkg.version !== version) throw Error('Release version does not match its source');
  const target: Target = { version: pkg.version, revision, channel, notes, url, protocol: 1 };
  if (mode === 'runtime') {
    const response = await fetcher(`https://github.com/${UPSTREAM}/releases/download/v${target.version}/runtime-${process.platform}-${process.arch}.json`, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw Error('Prepared runtime is not ready');
    const m = await response.json() as NonNullable<Target['runtime']>;
    if (m.origin !== UPSTREAM || m.version !== target.version || m.revision !== target.revision || m.protocol !== 1 || m.platform !== process.platform || m.arch !== process.arch || !['arm64', 'x64'].includes(m.arch) || m.archive !== `switchboard-runtime-${process.platform}-${m.arch}.tar.gz` || !/^[a-f0-9]{64}$/.test(m.sha256)) throw Error('Incompatible prepared runtime');
    target.runtime = m;
  }
  if (mode === 'compose' && !sourceBuild) target.image = await imageDigest(revision, fetcher);
  return target;
}

interface ReleaseFile { filename: string; status: string; changes: number; patch?: string }
function versionChange(file: ReleaseFile, version: string): boolean {
  const count = file.filename === 'package.json' ? 1 : 2;
  const lines = file.patch?.split('\n').filter(line => /^[+-]/.test(line));
  if (file.status !== 'modified' || file.changes !== 2 * count || lines?.length !== file.changes) return false;
  const added = lines.filter(line => line.startsWith('+'));
  const removed = lines.filter(line => line.startsWith('-'));
  return added.length === count && added.every(line => line.slice(1).trim() === `"version": "${version}",`) &&
    removed.every(line => /^-\s*"version": "\d+\.\d+\.\d+",$/.test(line));
}

// Each alpha is a version-only commit off main. Only unwrap the exact upstream
// tag of the running build, and keep the installed SHA for the cutover check.
async function sourceRevision(build: Build, revision: string, fetcher: typeof fetch): Promise<string> {
  if (!isDevelopmentVersion(build.version)) return revision;
  const commit = await github(`commits/v${build.version}`, fetcher);
  const parent = commit.parents?.[0]?.sha;
  if (commit.sha !== revision || commit.parents?.length !== 1 || !/^[a-f0-9]{40}$/.test(parent) ||
      commit.files?.length !== 2 || !['package.json', 'package-lock.json'].every(name =>
        commit.files.some((file: ReleaseFile) => file.filename === name && versionChange(file, build.version)))) {
    throw Error('Cannot verify the source of the installed development release');
  }
  return parent;
}

export async function bindTarget(build: Build, target: Target, fetcher: typeof fetch = fetch): Promise<Target> {
  // Switching back to stable can legitimately find an older release.
  if (!semver.gt(target.version, build.version)) return { ...target, baseRevision: undefined };
  if (!build.custom && build.revision && target.revision !== build.revision) {
    const base = await sourceRevision(build, build.revision, fetcher);
    const comparison = await github(`compare/${base}...${target.revision}`, fetcher);
    if (comparison.status !== 'ahead' || comparison.base_commit?.sha !== base || comparison.merge_base_commit?.sha !== base) throw Error('Target is not a verified descendant of the running build');
  }
  return { ...target, baseRevision: build.revision ?? undefined };
}
