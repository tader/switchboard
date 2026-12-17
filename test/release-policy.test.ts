import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import YAML from 'yaml';
// @ts-ignore Release automation runs directly under Node.
import { developmentVersion } from '../.github/scripts/development-release.mjs';
// @ts-ignore Release automation runs directly under Node.
import { verifyRuntime } from '../.github/scripts/verify-runtimes.mjs';
// @ts-ignore Release automation runs directly under Node.
import { verifyProposal } from '../.github/scripts/stable-release.mjs';

test('development builds follow Release Please and advance even for non-releasable changes', () => {
  const tags = ['v1.2.3', 'v1.3.0-alpha.2', 'v1.3.0-alpha.10', 'v1.4.0-alpha.50', 'v1.3.0-beta.1'];
  assert.equal(developmentVersion('1.2.3', '1.3.0', tags), '1.3.0-alpha.11');
  assert.equal(developmentVersion('1.2.3', undefined, tags), '1.2.4-alpha.1');
  for (const version of ['1.2.2', '1.2.3', '1.2.4-alpha.1', 'latest']) {
    assert.throws(() => developmentVersion('1.2.3', version, tags));
  }
});

test('promotion requires the requested stable version on the selected main revision', () => {
  const plan = { version: '1.3.0', parent: 'current' };
  verifyProposal(plan, '1.3.0', 'current');
  for (const version of ['1.2.4', '1.3.0-alpha.1', 'v1.3.0', '']) {
    assert.throws(() => verifyProposal(plan, version, 'current'));
  }
  assert.throws(() => verifyProposal(plan, '1.3.0', 'stale'));
  assert.throws(() => verifyProposal(undefined, '1.3.0', 'current'));
});

test('the automatic workflow cannot publish stable or merge a release proposal', () => {
  const workflow = (name: string) => YAML.parse(readFileSync('.github/workflows/' + name + '.yml', 'utf8'));
  const dev = workflow('release-please'),
    stable = workflow('stable');
  const action = (workflow: any) =>
    workflow.jobs.release.steps.find((s: any) => s.uses?.startsWith('googleapis/release-please-action@'));
  assert.equal(action(dev).with['skip-github-release'], true);
  assert.equal(action(stable).with['skip-github-pull-request'], true);
  assert.equal(JSON.parse(readFileSync('release-please-config.json', 'utf8'))['draft-pull-request'], true);
  assert.deepEqual(dev.on.push.branches, ['main']);
  assert.deepEqual(dev.jobs.publish.needs, ['release', 'images', 'runtimes']);
  assert.match(dev.jobs.publish.steps.at(-1).run, /--prerelease --latest=false/);
  assert.deepEqual(Object.keys(stable.on), ['workflow_dispatch']);
  assert.equal(stable.on.workflow_dispatch.inputs.version.required, true);
  for (const w of [dev, stable]) {
    assert.match(w.jobs.release.if, /github.ref == 'refs\/heads\/main'/);
    assert.deepEqual(w.jobs.release.concurrency, { group: 'release-please', queue: 'max' });
    assert.equal(w.jobs.images.with.versioned, true);
    assert.equal(w.jobs.images.with.ref, w.jobs.runtimes.with.ref);
  }
  const merge = workflow('auto-merge').jobs.merge.steps[0].run;
  assert.match(merge, /headRefName \| startswith\("release-please--"\) \| not/);
  assert.match(merge, /gh workflow run release-please.yml/);
  assert.doesNotMatch(merge, /gh workflow run stable.yml/);
});

test('tagging runs in isolation, retries resume the same draft, stable uses the protected head', t => {
  const dir = mkdtempSync(join(tmpdir(), 'release-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    ...process.env,
    PATH: dir + ':' + process.env.PATH,
    GH_REPO: 'owner/service',
    GITHUB_ENV: join(dir, 'env'),
    GITHUB_OUTPUT: join(dir, 'output'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Example',
    GIT_AUTHOR_EMAIL: 'example@example.invalid',
    GIT_COMMITTER_NAME: 'Example',
    GIT_COMMITTER_EMAIL: 'example@example.invalid',
  };
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file: string, obj: unknown) => writeFileSync(join(dir, file), JSON.stringify(obj, null, 2) + '\n');
  git('init', '-b', 'main');
  git('init', '--bare', 'origin.git');
  git('remote', 'add', 'origin', join(dir, 'origin.git'));
  function update(version: string) {
    const pkg = { name: 'example', version };
    write('package.json', pkg);
    write('package-lock.json', { ...pkg, lockfileVersion: 3, requires: true, packages: { '': pkg } });
    write('.release-please-manifest.json', { '.': version });
    git('add', 'package.json', 'package-lock.json', '.release-please-manifest.json');
    git('commit', '-m', 'Version ' + version);
  }
  update('1.0.0');
  const source = git('rev-parse', 'HEAD');
  const branch = 'release-please--branches--main--components--switchboard';
  git('switch', '-c', branch);
  update('1.1.0');
  const head = git('rev-parse', 'HEAD');
  git('push', 'origin', branch, 'main');
  git('switch', '--detach', source);
  write('pr.json', {
    number: 7,
    title: 'chore(main): release 1.1.0',
    base: { ref: 'main' },
    head: { ref: branch, sha: head, repo: { full_name: env.GH_REPO } },
    draft: true,
    user: { login: 'github-actions[bot]' },
    labels: [{ name: 'autorelease: pending' }],
  });
  writeFileSync(
    join(dir, 'gh'),
    `#!${process.execPath}
const fs=require('node:fs');
const args=process.argv.slice(2);
fs.appendFileSync('calls',JSON.stringify(args)+'\\n');
const path=args[1];
if(args[0]==='api') {
 if(path.includes('pulls?')) console.log('['+fs.readFileSync('pr.json')+']');
 else if(path==='--paginate') console.log(process.env.RELEASE||'');
 else if(path.endsWith('/commits/main')) console.log(JSON.stringify({sha:fs.existsSync('merged')?'c'.repeat(40):process.env.GITHUB_SHA}));
 else if(path.endsWith('/merge')) {
   if(process.env.BLOCKED) process.exit(1);
   fs.writeFileSync('merged','');
   console.log(JSON.stringify({merged:true,sha:'c'.repeat(40)}));
 } else process.exit(1);
}`,
    { mode: 0o700 },
  );
  const run = (script: string, extra = {}) => {
    const result = spawnSync(process.execPath, [resolve('.github/scripts/' + script + '-release.mjs')], {
      cwd: dir,
      env: { ...env, GITHUB_SHA: source, VERSION: '1.1.0', ...extra },
      encoding: 'utf8',
    });
    return result;
  };
  const calls = () => readFileSync(join(dir, 'calls'), 'utf8');
  const tag = 'v1.1.0-alpha.1';
  const dev = run('development');
  assert.equal(dev.status, 0, dev.stderr);
  assert.equal(git('rev-parse', tag + '^'), source);
  assert.equal(git('rev-parse', 'main'), source);
  assert.match(calls(), /"--draft","--prerelease","--latest=false"/);
  git('switch', '--detach', source);
  assert.equal(run('development', { RELEASE: 'true\ttrue' }).status, 0);
  assert.equal(run('development', { RELEASE: 'false\ttrue' }).status, 0);
  assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), ('tag=' + tag + '\n').repeat(2));
  assert.equal(git('tag', '--list'), tag);
  assert.equal(calls().split('"release","create"').length, 2);
  assert.notEqual(run('stable', { BLOCKED: 'yes' }).status, 0);
  assert.match(calls(), /"ready","7","--undo"/);
  assert.doesNotMatch(calls(), /publish_edge/);
  const promotion = run('stable');
  assert.equal(promotion.status, 0, promotion.stderr);
  assert.ok(calls().includes('sha=' + head));
  assert.match(calls(), /publish_edge=true/);
  assert.equal(readFileSync(env.GITHUB_ENV, 'utf8'), 'STABLE_SHA=' + 'c'.repeat(40) + '\n');
});

test('development publication rejects a mismatched runtime, missing archive or checksum', () => {
  const revision = 'a'.repeat(40);
  const manifest = {
    origin: 'sample/repo',
    version: '1.2.0-alpha.1',
    revision,
    platform: 'darwin',
    arch: 'arm64',
    archive: 'switchboard-runtime-darwin-arm64.tar.gz',
    sha256: 'b'.repeat(64),
  };
  const assets = [{ name: manifest.archive, size: 12, digest: 'sha256:' + manifest.sha256 }];
  const check = (changes: object, files = assets) =>
    verifyRuntime({ ...manifest, ...changes }, files, manifest.origin, manifest.version, revision, 'darwin', 'arm64');
  check({});
  assert.throws(() => check({}, []));
  for (const bad of [{ revision: 'c'.repeat(40) }, { version: '1.2.0' }, { arch: 'x64' }, { sha256: 'd'.repeat(64) }]) {
    assert.throws(() => check(bad));
  }
});
