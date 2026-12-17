import { appendFileSync } from 'node:fs';
import { api, branch, gh, git, proposal, stableVersion } from './release-plan.mjs';

export function verifyProposal(plan, version, base) {
  if (!stableVersion(version) || !plan || plan.version !== version || plan.parent !== base) {
    throw Error('Run from current main with the exact version shown in the Release Please proposal');
  }
}

function promote() {
  const { VERSION: version, GITHUB_SHA: base, GITHUB_ENV: env } = process.env;
  if (!stableVersion(version)) throw Error('Enter a stable version such as 1.2.3');
  const current = api('commits/main').sha;
  let sha;
  // A retry after a successful merge can resume publication, but only for that
  // same release PR at the tip of main. Never merge a subsequent proposal.
  if (JSON.parse(git('show', 'HEAD:package.json')).version === version || current !== base) {
    const merged = api('commits/' + current + '/pulls').find(
      pr =>
        pr.head.repo?.full_name === process.env.GH_REPO &&
        pr.head.ref === branch &&
        pr.base.ref === 'main' &&
        pr.user.login === 'github-actions[bot]' &&
        pr.title === 'chore(main): release ' + version &&
        pr.merged_at &&
        pr.merge_commit_sha === current,
    );
    if (!merged) throw Error('Main moved or this is not a merged release proposal. Check the version and run again.');
    sha = current;
  } else {
    const plan = proposal();
    verifyProposal(plan, version, base);
    const files = git('diff', '--name-only', base, plan.head).split('\n');
    const allowed = ['.release-please-manifest.json', 'CHANGELOG.md', 'package-lock.json', 'package.json'];
    if (
      files.some(file => !allowed.includes(file)) ||
      JSON.parse(git('show', plan.head + ':package.json')).version !== version
    )
      throw Error('The release proposal must only update the version and changelog');
    if (plan.draft) gh('pr', 'ready', String(plan.number));
    try {
      // The API checks the head SHA and enforces branch protection, including CI.
      const result = api(
        'pulls/' + plan.number + '/merge',
        '--method',
        'PUT',
        '-f',
        'sha=' + plan.head,
        '-f',
        'merge_method=squash',
        '-f',
        'commit_title=chore(main): release ' + version + ' (#' + plan.number + ')',
      );
      if (!result.merged) throw Error('Release PR was not merged');
      sha = result.sha;
    } catch (error) {
      if (plan.draft) gh('pr', 'ready', String(plan.number), '--undo');
      throw error;
    }
  }
  if (!/^[a-f0-9]{40}$/.test(sha) || api('commits/main').sha !== sha) throw Error('Unexpected release revision');
  appendFileSync(env, 'STABLE_SHA=' + sha + '\n');
  // GITHUB_TOKEN does not fire push workflows. This metadata-only merge
  // needs normal main validation but should not start another development release.
  gh('workflow', 'run', 'check.yml', '--ref', 'main', '-f', 'expected_sha=' + sha, '-f', 'publish_edge=true');
}
if (process.argv[1] === import.meta.filename) promote();
