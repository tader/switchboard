import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function verifyRuntime(manifest, assets, repository, version, revision, platform, arch) {
  const name = `switchboard-runtime-${platform}-${arch}.tar.gz`;
  const asset = assets.find(a => a.name === name);
  if (
    manifest.origin !== repository ||
    manifest.version !== version ||
    manifest.revision !== revision ||
    manifest.platform !== platform ||
    manifest.arch !== arch ||
    manifest.archive !== name ||
    !/^[a-f0-9]{64}$/.test(manifest.sha256) ||
    !asset?.size ||
    asset.digest !== 'sha256:' + manifest.sha256
  ) {
    throw Error('Missing or inconsistent runtime: ' + name);
  }
}

if (process.argv[1] === import.meta.filename) {
  const { GH_REPO: repo, TAG: tag } = process.env;
  const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8' }).trim();
  const revision = gh('api', `repos/${repo}/commits/${tag}`, '--jq', '.sha');
  const { assets } = JSON.parse(gh('release', 'view', tag, '--json', 'assets'));
  const dir = mkdtempSync(join(tmpdir(), 'verify-runtimes-'));
  try {
    gh('release', 'download', tag, '--pattern', 'runtime-*.json', '--dir', dir);
    for (const arch of ['arm64', 'x64']) {
      if (!assets.some(a => a.name === `switchboard-compose-${tag.slice(1)}-${arch}.tar.gz` && a.size > 0))
        throw Error('Missing Compose bundle for ' + arch);
      for (const platform of ['darwin', 'win32']) {
        const manifest = JSON.parse(readFileSync(join(dir, `runtime-${platform}-${arch}.json`), 'utf8'));
        verifyRuntime(manifest, assets, repo, tag.slice(1), revision, platform, arch);
        console.log('Verified', manifest.archive, manifest.version, manifest.revision, manifest.sha256);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
