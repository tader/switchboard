import { appendFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import semver from 'semver';
import { git, gh, proposal, stableVersion } from './release-plan.mjs';

// Release Please skips some merges (e.g. documentation only). Those still get
// a build, using the next patch until there's a proposed stable version.
export function developmentVersion(current, proposed, tags) {
  if (!stableVersion(current)) throw Error('Expected a stable version on main');
  const next = proposed ?? semver.inc(current, 'patch');
  if (!stableVersion(next) || !semver.gt(next, current)) throw Error('Invalid proposed release');
  const prefix = 'v' + next + '-alpha.';
  const versions = tags.filter(t => t.startsWith(prefix) && /^\d+$/.test(t.slice(prefix.length)));
  const last = Math.max(0, ...versions.map(t => Number(t.slice(prefix.length))));
  return next + '-alpha.' + (last + 1);
}

function prepare() {
  const source = process.env.GITHUB_SHA;
  if (git('rev-parse', 'HEAD') !== source) throw Error('Expected the triggering commit');
  // Refresh inside the serialization group, including tags pushed by an earlier job.
  git('fetch', 'origin', '--tags', '--no-recurse-submodules');
  const current = JSON.parse(readFileSync('package.json', 'utf8')).version;
  // These are lightweight tags on version-only commits, one per source revision.
  const refs = git('for-each-ref', '--format=%(refname:short) %(parent)', 'refs/tags/v*-alpha.*')
    .split('\n')
    .filter(Boolean)
    .map(line => line.split(' '));
  const tags = refs.map(([tag]) => tag);
  const existing = refs.find(([, parent]) => parent === source)?.[0];
  let tag = existing;
  if (!tag) {
    const plan = proposal();
    const version = developmentVersion(current, plan?.version, tags);
    tag = 'v' + version;
    execFileSync('npm', ['version', version, '--no-git-tag-version', '--ignore-scripts']);
    git('add', 'package.json', 'package-lock.json');
    git(
      '-c',
      'user.name=github-actions[bot]',
      '-c',
      'user.email=41898282+github-actions[bot]@users.noreply.github.com',
      'commit',
      '-m',
      'chore: prepare ' + version + ' development release',
    );
    git('tag', tag);
  }
  const version = tag.slice(1);
  if (
    !/^v\d+\.\d+\.\d+-alpha\.\d+$/.test(tag) ||
    git('rev-parse', tag + '^') !== source ||
    JSON.parse(git('show', tag + ':package.json')).version !== version ||
    git('diff', '--name-only', source, tag) !== 'package-lock.json\npackage.json'
  ) {
    throw Error('Unexpected development tag');
  }
  if (!existing) git('push', 'origin', 'refs/tags/' + tag);
  const release = gh(
    'api',
    '--paginate',
    'repos/' + process.env.GH_REPO + '/releases?per_page=100',
    '--jq',
    `.[] | select(.tag_name == "${tag}") | [.draft,.prerelease] | @tsv`,
  );
  if (release) {
    if (release === 'false\ttrue') return;
    if (release !== 'true\ttrue') throw Error('Expected a draft prerelease');
  } else {
    gh(
      'release',
      'create',
      tag,
      '--verify-tag',
      '--draft',
      '--prerelease',
      '--latest=false',
      '--title',
      'Switchboard ' + version,
      '--notes',
      'Development build of ' + source + '.\n\n' + git('log', '-1', '--format=%s', source),
    );
  }
  appendFileSync(process.env.GITHUB_OUTPUT, 'tag=' + tag + '\n');
}
if (process.argv[1] === import.meta.filename) prepare();
