import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'image-manifests-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
function fixture() {
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  for (const name of ['bin', 'digests/app']) fs.mkdirSync(path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bin/docker'), `#!/usr/bin/env node\nrequire('node:fs').appendFileSync(process.env.CALLS, JSON.stringify(process.argv.slice(2))+'\\n');\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'bin/gh'), `#!/usr/bin/env node\nif(!process.env.GH_TOKEN)process.exit(1);require('node:fs').appendFileSync(process.env.GH_CALLS,JSON.stringify(process.argv.slice(2))+'\\n');process.stdout.write(process.env.MAIN_SHA);\n`, { mode: 0o755 });
  for (const c of ['a', 'b']) fs.writeFileSync(path.join(dir, 'digests/app', c.repeat(64)), '');
  return { dir, run(extra: NodeJS.ProcessEnv = {}) {
    const result = spawnSync('bash', ['.github/scripts/publish-image-manifests.sh'], { encoding: 'utf8', env: { ...process.env, PATH: path.join(dir, 'bin') + path.delimiter + process.env.PATH, CALLS: path.join(dir, 'calls'), GH_CALLS: path.join(dir, 'gh-calls'), GH_TOKEN: 'synthetic', MAIN_SHA: 'f'.repeat(40), EXPECTED_SHA: 'f'.repeat(40), STABLE: 'true', DIGESTS: path.join(dir, 'digests'), REPOSITORY: 'synthetic/core', APP_TAGS: 'ghcr.io/synthetic/core:1.2.3,ghcr.io/synthetic/core:sha-' + 'f'.repeat(40), ...extra } });
    const calls = fs.existsSync(path.join(dir, 'calls')) ? fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    const ghCalls = fs.existsSync(path.join(dir, 'gh-calls')) ? fs.readFileSync(path.join(dir, 'gh-calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    return { status: result.status, calls, ghCalls };
  } };
}
test('publication joins the tested architectures into the application image only', () => {
  const { run } = fixture(); const result = run(); assert.equal(result.status, 0); assert.equal(result.calls.length, 1);
  assert.deepEqual(result.calls[0], ['buildx', 'imagetools', 'create', '--tag', 'ghcr.io/synthetic/core:1.2.3', '--tag', `ghcr.io/synthetic/core:sha-${'f'.repeat(40)}`, `ghcr.io/synthetic/core@sha256:${'a'.repeat(64)}`, `ghcr.io/synthetic/core@sha256:${'b'.repeat(64)}`]);
});
test('incomplete or malformed architecture digests cannot move the application image tag', () => {
  for (const corrupt of [false, true]) {
    const { dir, run } = fixture(); fs.unlinkSync(path.join(dir, 'digests/app', 'b'.repeat(64)));
    if (corrupt) fs.writeFileSync(path.join(dir, 'digests/app/not-a-digest'), '');
    const result = run(); assert.notEqual(result.status, 0); assert.deepEqual(result.calls, []);
  }
});
test('publication rejects foreign repositories and malformed tag lists before invoking Docker', () => {
  for (const APP_TAGS of ['ghcr.io/other/repository:latest', 'ghcr.io/synthetic/core:bad tag', '']) {
    const result = fixture().run({ APP_TAGS }); assert.notEqual(result.status, 0); assert.deepEqual(result.calls, []);
  }
});

test('non-stable publication authenticates its current-main lookup before moving tags', () => {
  const result = fixture().run({ STABLE: 'false', APP_TAGS: 'ghcr.io/synthetic/core:edge,ghcr.io/synthetic/core:sha-' + 'f'.repeat(40) });
  assert.equal(result.status, 0); assert.deepEqual(result.ghCalls, [['api', 'repos/synthetic/core/commits/main', '--jq', '.sha']]);
  assert.equal(result.calls[0][4], 'ghcr.io/synthetic/core:edge');
  const missing = fixture().run({ STABLE: 'false', GH_TOKEN: '' }); assert.notEqual(missing.status, 0); assert.deepEqual(missing.calls, []);
});
test('late non-stable publication retains only the immutable application revision tag', () => {
  const result = fixture().run({ STABLE: 'false', MAIN_SHA: 'e'.repeat(40), APP_TAGS: 'ghcr.io/synthetic/core:edge,ghcr.io/synthetic/core:sha-' + 'f'.repeat(40) });
  assert.equal(result.status, 0); assert.equal(result.calls.length, 1);
  assert.equal(result.calls[0][4], `ghcr.io/synthetic/core:sha-${'f'.repeat(40)}`);
  assert.equal(result.calls[0].filter((arg: string) => arg === '--tag').length, 1);
});
