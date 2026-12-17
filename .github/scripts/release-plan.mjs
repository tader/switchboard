import { execFileSync } from 'node:child_process';
import semver from 'semver';

export const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
export const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8' }).trim();
export const api = (path, ...args) => JSON.parse(gh('api', `repos/${process.env.GH_REPO}/${path}`, ...args));
export const branch = 'release-please--branches--main--components--switchboard';
export const stableVersion = version => semver.valid(version) === version && /^\d+\.\d+\.\d+$/.test(version);

export function proposal(repo = process.env.GH_REPO) {
  const prs = api(`pulls?state=open&base=main&head=${repo.split('/')[0]}:${branch}`);
  if (!prs.length) return;
  const [pr] = prs;
  if (
    prs.length !== 1 ||
    pr.head.repo.full_name !== repo ||
    pr.head.ref !== branch ||
    pr.base.ref !== 'main' ||
    pr.user.login !== 'github-actions[bot]' ||
    !pr.labels.some(l => l.name === 'autorelease: pending')
  ) {
    throw Error('Expected the same-repository Release Please proposal');
  }
  // Inspect the exact bot commit without executing anything from the proposal.
  git('fetch', '--no-tags', 'origin', 'refs/heads/' + branch);
  if (git('rev-parse', 'FETCH_HEAD') !== pr.head.sha) throw Error('Release proposal changed');
  const version = JSON.parse(git('show', pr.head.sha + ':.release-please-manifest.json'))['.'];
  if (!stableVersion(version) || pr.title !== 'chore(main): release ' + version) throw Error('Unexpected release version');
  return { number: pr.number, draft: pr.draft, head: pr.head.sha, parent: git('rev-parse', pr.head.sha + '^'), version };
}
