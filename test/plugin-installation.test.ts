import { approveFixtures } from './support/approve-fixtures.ts';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as tar from 'tar';
import type { User } from '../server/users.ts';
import type { PluginManifest } from '../server/plugins/api.ts';
import { installFixturePlugins } from './plugin-fixtures.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-installer-'));
process.env.SWITCHBOARD_DATA_DIR = path.join(tmp, 'data');
process.env.SWITCHBOARD_WATCH_PLUGINS = 'false';
fs.mkdirSync(process.env.SWITCHBOARD_DATA_DIR, { recursive: true });
const realFetch = globalThis.fetch;
const catalogUrl = 'https://api.github.com/repos/tader/switchboard-plugins/contents/plugins.json?ref=main';
interface Fixture { id: string; settings?: PluginManifest['settings']; version?: string; dependencies?: string[]; dependencyVersions?: Record<string, string>; broken?: boolean; atRoot?: boolean; connectionPolicyUpgrade?: PluginManifest['connectionPolicyUpgrade'] }
interface Release { tag_name: string; published_at: string; draft?: boolean; prerelease?: boolean }
interface Repo { latest?: string; releases: Release[]; refs: Map<string, string>; files: Map<string, Buffer>; allowed?: string[]; redirect?: string }
const repos = new Map<string, Repo>();
const seen: { url: string; authorization: string | null }[] = [];
let counter = 0;
let catalog: unknown = { schemaVersion: 1, plugins: [] };
let catalogStatus = 200;
let catalogResponse: ((url: string, authorization: string | null) => Response | undefined) | undefined;
const extraCatalogs = new Map<string, unknown>();
let alice: User;
let bob: User;
let aliceToken: string;
let bobToken: string;

async function fixture(repo: string, fixtures: Fixture[], ref = 'HEAD', allowed?: string[], publish = true) {
  const sha = (++counter).toString(16).padStart(40, '0');
  const root = path.join(tmp, sha, 'archive-root');
  for (const p of fixtures) {
    const dir = p.atRoot ? root : path.join(root, 'plugins', p.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({ id: p.id, name: p.id, settings: p.settings, version: p.version ?? '1.0.0', dependencies: p.dependencies, dependencyVersions: p.dependencyVersions, connectionPolicyUpgrade: p.connectionPolicyUpgrade }));
    fs.writeFileSync(path.join(dir, 'index.ts'), p.broken ? 'export default () => { throw new Error("fixture activation failure"); };' : 'export default () => ({ exports: { value: 1 } });');
  }
  const out = path.join(tmp, `${sha}.tgz`);
  await tar.c({ gzip: true, file: out, cwd: path.dirname(root) }, ['archive-root']);
  const spec = repos.get(repo) ?? { refs: new Map(), files: new Map(), allowed, releases: [] };
  spec.refs.set(ref, sha);
  if (ref === 'HEAD' && publish) {
    const tag_name = `v${fixtures[0].version ?? '1.0.0'}`;
    spec.refs.set(tag_name, sha);
    spec.releases = [{ tag_name, published_at: '2026-01-01T00:00:00Z' }, ...spec.releases.filter((r) => r.tag_name !== tag_name)];
  }
  spec.refs.set(sha, sha);
  spec.files.set(sha, fs.readFileSync(out));
  repos.set(repo, spec);
  return sha;
}

before(async () => {
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(input);
    const authorization = new Headers(init?.headers).get('authorization');
    seen.push({ url, authorization });
    const override = catalogResponse?.(url, authorization);
    if (override) return override;
    if (extraCatalogs.has(url)) return Response.json(extraCatalogs.get(url));
    if (url === catalogUrl) return Response.json(catalogStatus === 200 ? catalog : { error: 'offline' }, { status: catalogStatus });
    if (url === 'https://api.github.com/user') return Response.json({ id: authorization, login: authorization?.slice(7), avatar_url: '' });
    const m = url.match(/^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/(commits|tarball|releases)(?:\/(.+)|\?.+)$/);
    if (m) {
      const spec = repos.get(m[1]);
      if (!spec) return new Response('', { status: 404 });
      if (spec.allowed && !spec.allowed.includes(authorization ?? '')) return new Response('', { status: authorization ? 401 : 404 });
      if (m[2] === 'releases') return Response.json(m[3] === 'latest' ? spec.releases.find((r) => spec.latest ? r.tag_name === spec.latest : !r.prerelease && !r.draft) : spec.releases);
      const ref = decodeURIComponent(m[3]);
      const sha = spec.refs.get(ref);
      if (!sha) return new Response('', { status: ref === 'deleted-branch' ? 422 : 404 });
      if (m[2] === 'commits') return new Response(sha);
      if (spec.redirect) return new Response(null, { status: 302, headers: { location: `${spec.redirect}/${m[1]}/${sha}` } });
      return new Response(new Uint8Array(spec.files.get(sha)!));
    }
    const cd = url.match(/^https:\/\/codeload\.github\.com\/([^/]+\/[^/]+)\/([a-f0-9]+)$/);
    if (cd) return new Response(new Uint8Array(repos.get(cd[1])!.files.get(cd[2])!));
    throw new Error(`Unexpected network request: ${url}`);
  }) as typeof fetch;
  const { initKey } = await import('../server/crypto.ts');
  const { initDb } = await import('../server/db.ts');
  initKey(); initDb();
  const { plugins } = await import('../server/plugins/manager.ts');
  installFixturePlugins(process.env.SWITCHBOARD_DATA_DIR!, ['github']);
  await approveFixtures();
  await plugins.start();
  const { createUser } = await import('../server/users.ts');
  const { startConnect } = await import('../server/connections.ts');
  alice = createUser('installer-alice', 'admin');
  bob = createUser('installer-bob', 'admin');
  const a = await startConnect(alice, { service: 'github', method: 'token', name: 'a-alice', config: { token: 'alice-good' } });
  const b = await startConnect(bob, { service: 'github', method: 'token', name: 'bob', config: { token: 'bob-good' } });
  assert.equal(a.status, 'connected'); assert.equal(b.status, 'connected');
  if (a.status === 'connected') aliceToken = a.connection.id;
  if (b.status === 'connected') bobToken = b.connection.id;
});

after(async () => {
  const { plugins } = await import('../server/plugins/manager.ts');
  await plugins.stop();
  globalThis.fetch = realFetch;
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('private repository selection, ownership, remembered access and redirects', async (t) => {
  const gh = await import('../server/plugins/github.ts');
  const { plugins } = await import('../server/plugins/manager.ts');
  const { config } = await import('../server/config.ts');
  const { startConnect, renameConnection, loadConnection } = await import('../server/connections.ts');
  const previousToken = config.githubToken;
  config.githubToken = 'configured-wrong';
  try {
    await fixture('owner/private', [{ id: 'private-test' }], 'HEAD', ['Bearer alice-good']);
    const start = seen.length;
    await installReviewed({ repo: 'owner/private' }, { user: alice });
    assert.equal(plugins.get('private-test').source?.githubConnectionId, aliceToken);
    assert.deepEqual(seen.slice(start).filter((s) => s.url.includes('/commits/')).map((s) => s.authorization), [null, 'Bearer configured-wrong', 'Bearer alice-good']);
    await t.test('explicit selection never falls back or uses another user’s connection', async () => {
      await assert.rejects(gh.previewInstall({ repo: 'owner/private' }, { user: bob, githubConnectionId: aliceToken }), /not found/);
      const start = seen.length;
      await assert.rejects(gh.previewInstall({ repo: 'owner/private' }, { user: bob, githubConnectionId: bobToken }), /rejected/);
      assert(seen.slice(start).every((s) => s.authorization === 'Bearer bob-good'));
    });
    await t.test('automatic updates prefer the remembered connection within the acting user', async () => {
      config.githubToken = undefined;
      await renameConnection(alice.id, aliceToken, 'z-alice');
      await startConnect(alice, { service: 'github', method: 'token', name: 'a-other', config: { token: 'other' } });
      const next = await fixture('owner/private', [{ id: 'private-test', version: '1.1.0' }], 'HEAD');
      const start = seen.length;
      const check = await gh.checkUpdates({ user: alice });
      assert.equal(check.find((u) => u.id === 'private-test')?.latest, next);
      assert.deepEqual(seen.slice(start).filter((s) => s.url.includes('/commits/')).map((s) => s.authorization), [null, 'Bearer alice-good']);
      await gh.update('private-test', {}, { user: alice });
      assert.equal(plugins.get('private-test').manifest.version, '1.1.0');
      assert.equal((await gh.checkUpdates({ user: bob })).find((u) => u.id === 'private-test')?.updateAvailable, false);
      assert((await gh.checkUpdates({ user: bob })).find((u) => u.id === 'private-test')?.error);
    });
    await t.test('configured token access works without a saved connection', async () => {
      config.githubToken = 'configured-good';
      await fixture('owner/configured', [{ id: 'configured-test' }], 'HEAD', ['Bearer configured-good']);
      await installReviewed({ repo: 'owner/configured' });
      assert.equal(plugins.get('configured-test').status, 'active');
      assert.equal(plugins.get('configured-test').source?.githubConnectionId, undefined);
      config.githubToken = undefined;
    });
    await t.test('explicit update selection also governs private dependencies', async () => {
      await fixture('owner/chosen', [{ id: 'chosen-app' }], 'HEAD', ['Bearer alice-good']);
      await installReviewed({ repo: 'owner/chosen' }, { user: alice, githubConnectionId: aliceToken });
      await fixture('owner/chosen', [{ id: 'chosen-app', version: '1.1.0', dependencies: ['chosen-helper'] }]);
      await fixture('owner/chosen-helper', [{ id: 'chosen-helper' }], 'HEAD', ['Bearer other']);
      const previousCatalog = catalog;
      catalog = { schemaVersion: 1, plugins: [{ id: 'chosen-helper', name: 'Chosen helper', description: '', repo: 'owner/chosen-helper', path: 'plugins/chosen-helper' }] };
      const start = seen.length;
      await assert.rejects(gh.previewUpdates([{ id: 'chosen-app', githubConnectionId: aliceToken }], { user: alice }), /rejected/);
      assert(seen.slice(start).filter((r) => r.url.includes('/repos/owner/chosen-helper/')).every((r) => r.authorization === 'Bearer alice-good'));
      assert.equal(plugins.get('chosen-app').manifest.version, '1.0.0');
      assert(!plugins.plugins.has('chosen-helper'));
      catalog = previousCatalog;
    });
    await t.test('archive redirects omit credentials and reject unexpected hosts', async () => {
      await fixture('owner/redirect', [{ id: 'redirect-test' }], 'HEAD', ['Bearer alice-good']);
      repos.get('owner/redirect')!.redirect = 'https://codeload.github.com';
      await installReviewed({ repo: 'owner/redirect' }, { user: alice, githubConnectionId: aliceToken });
      assert(seen.filter((s) => s.url.startsWith('https://codeload.github.com/')).every((s) => s.authorization === null));
      repos.get('owner/redirect')!.redirect = 'https://unexpected.example';
      await assert.rejects(gh.previewInstall({ repo: 'owner/redirect' }, { user: alice, githubConnectionId: aliceToken }), /unexpected archive host/);
      assert(!seen.some((s) => s.url.startsWith('https://unexpected.example')));
    });
    await t.test('connection authentication refresh is reused', async () => {
      const service = plugins.service('github')!;
      service.authMethods.push({ id: 'refresh-fixture', name: 'Refresh fixture', connect: () => ({ credentials: { token: 'expired' }, account: { label: 'refresh' } }), authorize: (req, conn, opts) => {
        const token = opts.force ? 'refreshed' : conn.credentials.token;
        req.headers.set('authorization', `Bearer ${token}`);
        return { credentials: { token } };
      } });
      const result = await startConnect(alice, { service: 'github', method: 'refresh-fixture', name: 'refresh' });
      assert.equal(result.status, 'connected');
      if (result.status !== 'connected') return;
      await fixture('owner/refresh', [{ id: 'refresh-test' }], 'HEAD', ['Bearer refreshed']);
      await installReviewed({ repo: 'owner/refresh' }, { user: alice, githubConnectionId: result.connection.id });
      assert.equal(loadConnection(alice.id, result.connection.id).conn.credentials.token, 'refreshed');
    });
  } finally { config.githubToken = previousToken; }
});

test('dependency installation, coordinated upgrades and transactional activation', async (t) => {
  const gh = await import('../server/plugins/github.ts');
  const { plugins, validateManifest } = await import('../server/plugins/manager.ts');
  const { one } = await import('../server/db.ts');
  await t.test('manifest compatibility and validation', () => {
    validateManifest({ id: 'valid', name: 'Valid', version: 'legacy', dependencies: ['shared'], dependencyVersions: { shared: '^1.0.0 || ^2.0.0' } });
    for (const bad of [{ other: '^1' }, { shared: 'nonsense' }, { shared: 12 }, []]) {
      assert.throws(() => validateManifest({ id: 'valid', name: 'Valid', version: '1', dependencies: ['shared'], dependencyVersions: bad } as unknown as PluginManifest));
    }
  });
  await t.test('repository-root plugins find adjacent helpers', async () => {
    await fixture('owner/root-layout', [{ id: 'root-layout', atRoot: true, dependencies: ['root-helper'] }, { id: 'root-helper' }]);
    await installReviewed({ repo: 'owner/root-layout' }, { user: alice });
    assert.equal(plugins.get('root-layout').status, 'active');
    assert.equal(plugins.get('root-helper').status, 'active');
  });
  await fixture('owner/family', [
    { id: 'family-app', dependencies: ['family-common'], dependencyVersions: { 'family-common': '^1.0.0' } },
    { id: 'family-common' },
    { id: 'family-unrelated' },
  ]);
  await t.test('single-folder install recursively selects dependencies but not unrelated plugins', async () => {
    const preview = await gh.previewInstall({ repo: 'owner/family', path: 'plugins/family-app' }, { user: alice });
    assert.deepEqual(preview.changes.map((c) => c.id).sort(), ['family-app', 'family-common']);
    assert.equal(plugins.plugins.has('family-app'), false, 'preview does not place or activate code');
    await gh.applyPlan(preview.planId, { user: alice }, fixtureApprovals(preview));
    assert.equal(plugins.get('family-app').status, 'active');
    assert.equal(plugins.get('family-common').status, 'active');
    assert(!plugins.plugins.has('family-unrelated'));
  });
  await fixture('owner/family', [
    { id: 'family-app', version: '2.0.0', dependencies: ['family-common'], dependencyVersions: { 'family-common': '^2.0.0' } },
    { id: 'family-common', version: '2.0.0' },
  ]);
  await t.test('shared upgrade requires review and applies both changes', async () => {
    await assert.rejects(gh.update('family-app', {}, { user: alice }), (e: any) => e.status === 409 && e.code === 'plugin_review_required' && e.plan.requiresReview);
    assert.equal(plugins.get('family-common').manifest.version, '1.0.0');
    const preview = await gh.previewUpdates([{ id: 'family-app' }], { user: alice });
    assert.equal(preview.requiresReview, true);
    await gh.applyPlan(preview.planId, { user: alice }, fixtureApprovals(preview));
    assert.equal(plugins.get('family-app').manifest.version, '2.0.0');
    assert.equal(plugins.get('family-common').manifest.version, '2.0.0');
  });
  await t.test('catalog resolves dependencies from another repository', async () => {
    await fixture('owner/catalog-common', [{ id: 'catalog-common' }]);
    await fixture('owner/catalog-app', [{ id: 'catalog-app', dependencies: ['catalog-common'], dependencyVersions: { 'catalog-common': '~1.0.0' } }]);
    catalog = { schemaVersion: 1, plugins: [{ id: 'catalog-common', name: 'Common', description: '', repo: 'owner/catalog-common', path: 'plugins/catalog-common' }] };
    await installReviewed({ repo: 'owner/catalog-app' }, { user: alice });
    assert.equal(plugins.get('catalog-common').status, 'active');
  });
  await t.test('cycles and disabled dependencies fail before changing files', async () => {
    await fixture('owner/cyclic', [{ id: 'cycle-one', dependencies: ['cycle-two'] }, { id: 'cycle-two', dependencies: ['cycle-one'] }]);
    await assert.rejects(gh.previewInstall({ repo: 'owner/cyclic' }, { user: alice }), /cycle/);
    assert(!plugins.plugins.has('cycle-one'));
    await plugins.setEnabled('family-common', false);
    await assert.rejects(gh.previewUpdates([{ id: 'family-app' }], { user: alice }), /Enable dependency/);
    await plugins.setEnabled('family-common', true);
  });
  await t.test('existing dependent constraints prevent incompatible upgrades', async () => {
    await fixture('owner/protected', [{ id: 'protected-common' }, { id: 'protected-consumer', dependencies: ['protected-common'], dependencyVersions: { 'protected-common': '^1' } }]);
    await installReviewed({ repo: 'owner/protected' }, { user: alice });
    await fixture('owner/protected', [{ id: 'protected-common', version: '2.0.0' }, { id: 'protected-consumer', dependencies: ['protected-common'], dependencyVersions: { 'protected-common': '^1' } }]);
    await assert.rejects(gh.previewUpdates([{ id: 'protected-common' }], { user: alice }), /protected-consumer requires/);
    assert.equal(plugins.get('protected-common').manifest.version, '1.0.0');
    // Updating the dependent in the same plan can make the shared upgrade compatible.
    await fixture('owner/protected', [{ id: 'protected-common', version: '2.0.0' }, { id: 'protected-consumer', version: '2.0.0', dependencies: ['protected-common'], dependencyVersions: { 'protected-common': '^2' } }]);
    const p = await gh.previewUpdates([{ id: 'protected-common' }, { id: 'protected-consumer' }], { user: alice });
    await gh.applyPlan(p.planId, { user: alice }, fixtureApprovals(p));
    assert.equal(plugins.get('protected-consumer').status, 'active');
  });
  await t.test('migration review binds the affected owners and creates a restorable snapshot', async () => {
    const {run} = await import('../server/db.ts');
    const {encrypt} = await import('../server/crypto.ts');
    const id = 'upgrade-sample', repo = 'owner/upgrade-sample';
    await fixture(repo,[{id,settings:[{key:'retired',label:'Old'}]}]);
    await installReviewed({repo},{user:alice});
    await fixture(repo,[{id,version:'2.0.0'}]);
    const preview = () => gh.previewUpdates([{id}],{user:alice});
    const apply = (p:Awaited<ReturnType<typeof preview>>, reviewed=false) =>
      gh.applyPlan(p.planId,{user:alice},fixtureApprovals(p),reviewed);
    const stale = await preview();
    run(`INSERT INTO connections(id,user_id,service_id,method_id,name,config_enc,credentials_enc,created_at,updated_at)
      VALUES('c_upgrade',?,?,'old','private label',?,?,1,1)`,alice.id,id,encrypt({}),encrypt({}));
    try {
      await assert.rejects(apply(stale,true),/state changed/);
      const p = await preview();
      assert.equal(p.migration?.services[0].action,'reconnect');
      assert.deepEqual(p.migration?.services[0].ownerNames,[alice.username]);
      assert.doesNotMatch(JSON.stringify(p),/private label/);
      await assert.rejects(apply(p),/Review the migration/);
      const result = await apply(await preview(),true);
      assert.ok('backupId' in result && result.backupId);
      assert.ok(fs.existsSync(path.join(process.env.SWITCHBOARD_DATA_DIR!, 'upgrade-backups',result.backupId,'manifest')));
      assert.equal(plugins.get(id).manifest.version,'2.0.0');
    } finally { run("DELETE FROM connections WHERE id='c_upgrade'"); }
  });
  await t.test('activation failure restores all code and database metadata', async () => {
    const beforeApp = one('SELECT * FROM plugins WHERE id = ?', 'family-app');
    const beforeCommon = one('SELECT * FROM plugins WHERE id = ?', 'family-common');
    await fixture('owner/family', [{ id: 'family-app', version: '3.0.0', dependencies: ['family-common'], dependencyVersions: { 'family-common': '^3' }, broken: true }, { id: 'family-common', version: '3.0.0' }]);
    const preview = await gh.previewUpdates([{ id: 'family-app' }], { user: alice });
    await assert.rejects(gh.applyPlan(preview.planId, { user: alice }, fixtureApprovals(preview)), /fixture activation failure/);
    assert.deepEqual(one('SELECT * FROM plugins WHERE id = ?', 'family-app'), beforeApp);
    assert.deepEqual(one('SELECT * FROM plugins WHERE id = ?', 'family-common'), beforeCommon);
    assert.equal(plugins.get('family-common').manifest.version, '2.0.0');
    assert.equal(plugins.get('family-app').status, 'active');
  });
  await t.test('failed new installation leaves no files or metadata', async () => {
    await fixture('owner/broken-new', [{ id: 'broken-new', broken: true }, { id: 'new-helper' }]);
    await assert.rejects(installReviewed({ repo: 'owner/broken-new' }, { user: alice }), /activation failure/);
    assert(!plugins.plugins.has('broken-new'));
    assert(!plugins.plugins.has('new-helper'));
    assert(!one('SELECT * FROM plugins WHERE id = ?', 'broken-new'));
    assert(!fs.existsSync(path.join(process.env.SWITCHBOARD_DATA_DIR!, 'plugins', 'new-helper')));
  });
  await t.test('previews are pinned, administrator-bound, single use, and invalidated by local edits', async () => {
    await fixture('owner/pinning', [{ id: 'pinned-plugin' }]);
    const p = await gh.previewInstall({ repo: 'owner/pinning' }, { user: alice });
    await assert.rejects(gh.applyPlan(p.planId, { user: bob }), /preview/);
    await fixture('owner/pinning', [{ id: 'pinned-plugin', version: '2.0.0' }]);
    await gh.applyPlan(p.planId, { user: alice }, fixtureApprovals(p));
    assert.equal(plugins.get('pinned-plugin').manifest.version, '1.0.0');
    await assert.rejects(gh.applyPlan(p.planId, { user: alice }, fixtureApprovals(p)), /preview/);
    const next = await gh.previewUpdates([{ id: 'pinned-plugin' }], { user: alice });
    fs.appendFileSync(path.join(plugins.get('pinned-plugin').dir, 'index.ts'), '\n// local edit');
    await assert.rejects(gh.applyPlan(next.planId, { user: alice }, fixtureApprovals(next)), /state changed/);
    const expired = await gh.previewUpdates([{ id: 'pinned-plugin' }], { user: alice });
    expired.expiresAt = Date.now() - 1;
    await assert.rejects(gh.applyPlan(expired.planId, { user: alice }, fixtureApprovals(expired)), /expired/);
  });
  await t.test('runtime loading also enforces ranges on locally edited manifests', async () => {
    const manifestPath = path.join(plugins.get('catalog-app').dir, 'plugin.json');
    const old = fs.readFileSync(manifestPath, 'utf8');
    const m = JSON.parse(old); m.dependencyVersions['catalog-common'] = '^99';
    fs.writeFileSync(manifestPath, JSON.stringify(m));
    await approveFixtures();
    await plugins.reload(['catalog-app']);
    assert.equal(plugins.get('catalog-app').status, 'blocked');
    assert.match(plugins.get('catalog-app').error!, /installed version/);
    fs.writeFileSync(manifestPath, old); await plugins.reload(['catalog-app']);
  });
});

test('catalog freshness, validation, bounded responses and admin API routes', async () => {
  const { communityCatalog, validateCatalog } = await import('../server/plugins/catalog.ts');
  catalog = { schemaVersion: 1, plugins: [] };
  assert.equal((await communityCatalog()).plugins.length, 0);
  catalog = { schemaVersion: 1, plugins: [{ id: 'live', name: 'Live', description: 'Changed', repo: 'owner/live' }] };
  assert.equal((await communityCatalog()).plugins[0].id, 'live');
  assert.throws(() => validateCatalog({ schemaVersion: 2, plugins: [] }));
  const icon = 'https://raw.githubusercontent.com/owner/live/main/icon.svg';
  assert.equal(validateCatalog({ schemaVersion: 1, plugins: [{ ...(catalog as any).plugins[0], icon }] }).plugins[0].icon, icon);
  for (const icon of ['javascript:alert(1)', 'data:image/svg+xml,<svg/>', 'https://example.com/tracker.svg']) {
    assert.throws(() => validateCatalog({ schemaVersion: 1, plugins: [{ ...(catalog as any).plugins[0], icon }] }));
  }
  assert.throws(() => validateCatalog({ schemaVersion: 1, plugins: [{ id: 'bad', name: 'Bad', description: '', repo: 'owner/repo', path: '../bad' }] }));
  assert.throws(() => validateCatalog({ schemaVersion: 1, plugins: [(catalog as any).plugins[0], (catalog as any).plugins[0]] }));
  catalogStatus = 503; await assert.rejects(communityCatalog(), /unavailable/); catalogStatus = 200;
  const validCatalog = catalog;
  catalog = { schemaVersion: 1, plugins: [{ id: 'huge', name: 'Huge', description: 'x'.repeat(1024 * 1024), repo: 'owner/huge' }] };
  await assert.rejects(communityCatalog(), /unavailable/); catalog = validCatalog;
  const { Hono } = await import('hono');
  const { admin } = await import('../server/routes/admin.ts');
  const { HttpError } = await import('../server/http.ts');
  const { createToken, createUser } = await import('../server/users.ts');
  const app = new Hono();
  app.onError((e, c) => c.json({ error: e.message }, e instanceof HttpError ? e.status as any : 500));
  app.route('/api/admin', admin);
  const adminSecret = createToken(alice.id, 'installer API', null).secret;
  const ordinary = createUser('ordinary-installer', 'user');
  const ordinarySecret = createToken(ordinary.id, 'ordinary API', null).secret;
  const limitedSecret = createToken(alice.id, 'limited installer', [aliceToken]).secret;
  const call = (url: string, token = adminSecret, body?: unknown) => app.request(`/api/admin${url}`, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  assert.equal((await call('/plugins/community')).status, 200, 'static catalog route is not captured as a plugin id');
  assert.equal((await call('/plugins/community', ordinarySecret)).status, 403);
  assert.equal((await call('/plugins/community', limitedSecret)).status, 403);
  for (const token of [ordinarySecret, limitedSecret]) {
    assert.equal((await call('/plugins/community/sources', token)).status, 403);
    assert.equal((await app.request('/api/admin/plugins/community/sources', { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ sources: [] }) })).status, 403);
  }
  assert.equal((await call('/plugins/community/sources')).status, 200);
  assert.equal((await call('/plugins/install/plan', adminSecret, { installs: [] })).status, 400);
  await fixture('owner/api-new', [{ id: 'api-new' }]);
  assert.equal((await call('/plugins/releases', ordinarySecret, { repo: 'owner/api-new' })).status, 403);
  assert.equal((await call('/plugins/releases', limitedSecret, { repo: 'owner/api-new' })).status, 403);
  const listed = await call('/plugins/releases', adminSecret, { repo: 'owner/api-new' });
  assert.equal(listed.status, 200);
  assert.equal(((await listed.json()) as any)[0].tag, 'v1.0.0');
  assert.equal((await call('/plugins/install/plan', adminSecret, { repo: 'owner/api-new', channel: 'invalid' })).status, 400);
  for (const endpoint of ['/plugins/releases', '/plugins/install/plan', '/plugins/update/plan', '/plugins/apply', '/plugins/install']) {
    assert.equal((await call(endpoint, adminSecret, null)).status, 400, endpoint);
    assert.equal((await call(endpoint, adminSecret, [])).status, 400, endpoint);
  }
  assert.equal((await call('/plugins/update/plan', adminSecret, { updates: [] })).status, 400);
  assert.equal((await call('/plugins/install/plan', adminSecret, { repo: 'https://github.com/owner/api-new/tree/main/plugins/api-new', channel: 'latest' })).status, 200, 'latest policy overrides the branch embedded in a folder URL');
  const preview = await (await call('/plugins/install/plan', adminSecret, { repo: 'owner/api-new' })).json() as any;
  assert(preview.planId);
  const applied = await call('/plugins/apply', adminSecret, { planId: preview.planId, approvals:fixtureApprovals(preview) });
  assert.equal(applied.status, 200);
  assert.equal(((await applied.json()) as any).plugins[0].id, 'api-new');
  const reload = (ids: unknown, token = adminSecret) => call('/plugins/reload', token, { ids });
  for (const token of [ordinarySecret, limitedSecret]) assert.equal((await reload(['api-new'], token)).status, 403);
  for (const ids of [[], 'api-new', [42], ['api-new', 'api-new']]) assert.equal((await reload(ids)).status, 400);
  const { plugins } = await import('../server/plugins/manager.ts');
  const before = plugins.get('api-new');
  assert.equal((await reload(['api-new', 'missing-plugin'])).status, 404);
  assert.equal(plugins.get('api-new'), before, 'validate the whole selection before reloading');
  const reloaded = await reload(['api-new', 'api-key']);
  assert.equal(reloaded.status, 200);
  assert.deepEqual((await reloaded.json() as any[]).map(p => p.id), ['api-new', 'api-key']);
  assert.notEqual(plugins.get('api-new'), before);
  const { one } = await import('../server/db.ts');
  await call('/plugins/check-updates', adminSecret, {});
  const audit = one('SELECT request_headers FROM audit_log WHERE source = ? AND connection_id = ? ORDER BY id DESC LIMIT 1', 'plugin', aliceToken);
  assert(audit);
  assert(!audit.request_headers.includes('alice-good'), 'plugin requests are audited with credentials masked');
});

test('additional curated lists persist, merge predictably and resolve batch dependencies', async () => {
  const { catalogSources, saveCatalogSources, communityCatalog } = await import('../server/plugins/catalog.ts');
  const gh = await import('../server/plugins/github.ts');
  const { plugins } = await import('../server/plugins/manager.ts');
  const source = { name: 'Team plugins', repo: 'owner/team-list', path: 'catalog/plugins.json', ref: 'main' };
  const url = 'https://api.github.com/repos/owner/team-list/contents/catalog/plugins.json?ref=main';
  const prior = catalog;
  try {
    await fixture('owner/batch-one', [{ id: 'batch-one', dependencies: ['team-helper'] }]);
    await fixture('owner/batch-two', [{ id: 'batch-two', dependencies: ['team-helper'] }]);
    await fixture('owner/team-helper', [{ id: 'team-helper' }]);
    catalog = { schemaVersion: 1, plugins: [{ id: 'duplicate', name: 'Main wins', description: '', repo: 'owner/main' }] };
    extraCatalogs.set(url, { schemaVersion: 1, plugins: [
      { id: 'duplicate', name: 'Other', description: '', repo: 'owner/other' },
      { id: 'team-helper', name: 'Helper', description: '', repo: 'owner/team-helper', path: 'plugins/team-helper' },
    ] });
    saveCatalogSources([source]);
    assert.deepEqual(catalogSources().slice(1), [source]);
    const merged = await communityCatalog();
    assert.equal(merged.plugins.find(p => p.id === 'duplicate')?.name, 'Main wins');
    assert.equal(merged.warnings?.length, 1);
    assert(merged.plugins.find(p => p.id === 'team-helper')?.catalogSource);
    assert.throws(() => saveCatalogSources([source, source]), /already configured/);
    assert.throws(() => saveCatalogSources([{ ...source, repo: 'https://localhost/private' }]));
    assert.throws(() => saveCatalogSources([{ ...source, path: '../secrets' }]));
    const requests = ['batch-one', 'batch-two'].map(id => ({ repo: `owner/${id}`, path: `plugins/${id}`, expectedId: id }));
    await assert.rejects(gh.previewInstalls([]), /1–100/);
    await assert.rejects(gh.previewInstalls([requests[0], requests[0]]), /unique/);
    await assert.rejects(gh.previewInstalls([requests[0], { ...requests[1], expectedId: 'wrong-id' }], { user: alice }), /expected/);
    assert.equal(plugins.plugins.has('batch-one'), false, 'invalid batch never installs the valid first plugin');
    const plan = await gh.previewInstalls(requests, { user: alice });
    assert.deepEqual(new Set(plan.changes.map(c => c.id)), new Set(['batch-one', 'batch-two', 'team-helper']));
    assert.equal(plan.changes.find(c => c.id === 'team-helper')?.dependency, true);
    assert.equal(plan.changes.filter(c => !c.dependency).length, 2);
    await gh.applyPlan(plan.planId, { user: alice }, fixtureApprovals(plan));
    for (const id of ['batch-one', 'batch-two', 'team-helper']) assert.equal(plugins.get(id).status, 'active');
    extraCatalogs.set(url, { invalid: true });
    const partial = await communityCatalog();
    assert.equal(partial.plugins.length, 1);
    assert.match(partial.warnings![0], /Team plugins/);
    catalogStatus = 503;
    await assert.rejects(communityCatalog(), /unavailable/);
  } finally { catalogStatus = 200; catalog = prior; saveCatalogSources([]); extraCatalogs.clear(); }
});

test('release channels exclude unpublished code, pin immutably, and opt into development', async () => {
  const gh = await import('../server/plugins/github.ts');
  const access = await import('../server/plugins/github-access.ts');
  const { plugins } = await import('../server/plugins/manager.ts');
  const repo = 'owner/release-policy';
  const stable = await fixture(repo, [{ id: 'release-policy', version: '1.0.0' }]);
  const unpublished = await fixture(repo, [{ id: 'release-policy', version: '2.0.0' }], 'HEAD', undefined, false);
  const spec = repos.get(repo)!;
  spec.releases.unshift({ tag_name: 'draft', published_at: '2026-02-01', draft: true }, { tag_name: 'v2.0.0-beta.1', published_at: '2026-02-01', prerelease: true });
  spec.refs.set('v2.0.0-beta.1', unpublished);
  await installReviewed({ repo });
  assert.equal(plugins.get('release-policy').source?.commit, stable);
  assert.equal(plugins.get('release-policy').source?.channel, 'latest');
  assert.equal((await gh.checkUpdates()).find((u) => u.id === 'release-policy')?.updateAvailable, false);
  assert.equal((await access.repositoryReleases({ repo })).some((r) => r.tag === 'draft'), false);
  await gh.update('release-policy', { channel: 'release', ref: 'v1.0.0' });
  const next = await fixture(repo, [{ id: 'release-policy', version: '1.1.0' }]);
  spec.refs.set('v1.0.0', next); // Even a retargeted tag cannot move an installed pin.
  assert.equal((await gh.checkUpdates()).find((u) => u.id === 'release-policy')?.updateAvailable, false);
  await gh.update('release-policy');
  assert.equal(plugins.get('release-policy').source?.commit, stable);
  assert.equal(plugins.get('release-policy').source?.ref, 'v1.0.0');
  await approveFixtures();
  await plugins.reload(['release-policy']);
  assert.equal(plugins.get('release-policy').source?.channel, 'release');
  await gh.update('release-policy', { channel: 'release', ref: 'v2.0.0-beta.1' });
  assert.equal(plugins.get('release-policy').source?.commit, unpublished, 'prereleases can be pinned explicitly');
  await gh.update('release-policy', { channel: 'latest' });
  assert.equal(plugins.get('release-policy').source?.commit, next);
  await fixture(repo, [{ id: 'release-policy', version: '9.0.0' }], 'feature/dev', undefined, false);
  await gh.update('release-policy', { channel: 'branch', ref: 'feature/dev' });
  assert.equal(plugins.get('release-policy').manifest.version, '9.0.0');
  await gh.update('release-policy', { channel: 'branch' });
  assert.equal(plugins.get('release-policy').source?.ref, undefined, 'branch mode without a ref follows HEAD');
  await gh.update('release-policy', { channel: 'latest' });
  assert.equal(plugins.get('release-policy').manifest.version, '1.1.0');
  await assert.rejects(gh.update('release-policy', { channel: 'release', ref: 'feature/dev' }), /published release/);
  for (const input of [{ channel: 'invalid' }, { channel: 'release' }, { channel: 'latest', ref: 'main' }]) assert.throws(() => gh.updateOptions(input));
  await fixture('owner/no-release', [{ id: 'no-release' }], 'HEAD', undefined, false);
  await assert.rejects(installReviewed({ repo: 'owner/no-release' }), /No stable release/);
  await installReviewed({ repo: 'owner/no-release', channel: 'branch' });
  assert.equal(plugins.get('no-release').source?.channel, 'branch');
});

test('a reviewed batch can switch both pinned and development plugins to stable releases', async () => {
  const gh = await import('../server/plugins/github.ts');
  const { plugins } = await import('../server/plugins/manager.ts');
  const ids = ['batch-pinned', 'batch-development'];
  for (const id of ids) {
    const repo = `owner/${id}`;
    await fixture(repo, [{ id }]);
    await installReviewed(id === 'batch-pinned' ? { repo, channel: 'release', ref: 'v1.0.0' } : { repo, channel: 'branch' });
    await fixture(repo, [{ id, version: '2.0.0' }]);
  }
  const plan = await gh.previewUpdates(ids.map(id => ({ id, channel: 'latest' })));
  assert.deepEqual(ids.map(id => plugins.get(id).source?.channel), ['release', 'branch']);
  await gh.applyPlan(plan.planId, {}, fixtureApprovals(plan));
  for (const id of ids) {
    assert.equal(plugins.get(id).source?.channel, 'latest');
    assert.equal(plugins.get(id).manifest.version, '2.0.0');
  }
});

test('component releases are scoped to the selected plugin folder', async () => {
  const { releaseRef, repositoryReleases } = await import('../server/plugins/github-access.ts');
  await fixture('owner/components', [{ id: 'one' }, { id: 'two' }]);
  repos.get('owner/components')!.releases = [
    { tag_name: 'two-v9.0.0', published_at: '2026-02-01' },
    { tag_name: 'one-v1.0.0', published_at: '2026-01-01' },
  ];
  const input = { repo: 'owner/components', path: 'plugins/one' };
  assert.deepEqual((await repositoryReleases(input)).map((r) => r.tag), ['one-v1.0.0']);
  assert.equal((await releaseRef(input)).ref, 'one-v1.0.0');
  await assert.rejects(releaseRef({ ...input, channel: 'release', ref: 'two-v9.0.0' }), /published release/);
  await assert.rejects(releaseRef({ repo: input.repo }), /No stable release/);
});

test('a component release cannot publish unreleased sibling dependencies', async () => {
  const gh = await import('../server/plugins/github.ts');
  const { plugins } = await import('../server/plugins/manager.ts');
  const repo = 'owner/component-deps';
  const helper = await fixture(repo, [{ id: 'component-helper', version: '1.0.0' }]);
  const app = await fixture(repo, [
    { id: 'component-app', version: '1.0.0', dependencies: ['component-helper'], dependencyVersions: { 'component-helper': '^1.0.0' } },
    { id: 'component-helper', version: '9.0.0' },
  ]);
  const spec = repos.get(repo)!;
  spec.refs.set('component-app-v1.0.0', app);
  spec.refs.set('component-helper-v1.0.0', helper);
  spec.releases = [
    { tag_name: 'component-app-v1.0.0', published_at: '2026-02-01' },
    { tag_name: 'component-helper-v1.0.0', published_at: '2026-01-01' },
  ];
  await installReviewed({ repo, path: 'plugins/component-app' });
  assert.equal(plugins.get('component-helper').manifest.version, '1.0.0');
  assert.equal(plugins.get('component-helper').source?.ref, 'component-helper-v1.0.0');
  await gh.update('component-helper', { channel: 'release', ref: 'component-helper-v1.0.0' });
  const next = await fixture(repo, [{ id: 'component-app', version: '2.0.0', dependencies: ['component-helper'], dependencyVersions: { 'component-helper': '^2.0.0' } }]);
  spec.refs.set('component-app-v2.0.0', next);
  spec.releases.unshift({ tag_name: 'component-app-v2.0.0', published_at: '2026-03-01' });
  await assert.rejects(gh.previewUpdates([{ id: 'component-app' }]), /pinned/);
  assert.equal(plugins.get('component-app').manifest.version, '1.0.0');
});

test('release lists paginate, retaining older versions for pins', async () => {
  const access = await import('../server/plugins/github-access.ts');
  const before = globalThis.fetch;
  const pages: number[] = [];
  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input));
    assert.equal(url.pathname, '/repos/owner/paginated/releases');
    const page = Number(url.searchParams.get('page')); pages.push(page);
    return Response.json(page === 1 ? Array.from({ length: 100 }, (_, n) => ({ tag_name: `v2.${n}.0`, published_at: '2026-01-01' })) : [{ tag_name: 'v1.0.0', published_at: '2025-01-01' }]);
  }) as typeof fetch;
  try {
    const releases = await access.repositoryReleases({ repo: 'owner/paginated' });
    assert.equal(releases.length, 101);
    assert.equal(releases.at(-1)?.tag, 'v1.0.0');
    assert.deepEqual(pages, [1, 2]);
  } finally { globalThis.fetch = before; }
});

test('GitHub designated latest wins over newer backport releases', async () => {
  const { releaseRef } = await import('../server/plugins/github-access.ts');
  const repo = 'owner/designated-latest';
  await fixture(repo, [{ id: 'designated-latest', version: '2.0.0' }]);
  await fixture(repo, [{ id: 'designated-latest', version: '1.9.1' }]);
  repos.get(repo)!.latest = 'v2.0.0';
  assert.equal((await releaseRef({ repo })).ref, 'v2.0.0');
});

test('legacy stored sources use releases by default and retain explicit development refs', async () => {
  const gh = await import('../server/plugins/github.ts');
  const { plugins } = await import('../server/plugins/manager.ts');
  const { run } = await import('../server/db.ts');
  const repo = 'owner/legacy-policy';
  const released = await fixture(repo, [{ id: 'legacy-policy', version: '1.0.0' }]);
  await installReviewed({ repo });
  const source = { ...plugins.get('legacy-policy').source! };
  delete source.channel; delete source.ref;
  run('UPDATE plugins SET source = ? WHERE id = ?', JSON.stringify(source), 'legacy-policy');
  await approveFixtures();
  await plugins.reload(['legacy-policy']);
  await fixture(repo, [{ id: 'legacy-policy', version: '9.0.0' }], 'HEAD', undefined, false);
  await gh.update('legacy-policy');
  assert.equal(plugins.get('legacy-policy').source?.commit, released);
  assert.equal(plugins.get('legacy-policy').source?.channel, 'latest');
  source.ref = 'feature/legacy';
  const dev = await fixture(repo, [{ id: 'legacy-policy', version: '3.0.0' }], source.ref);
  run('UPDATE plugins SET source = ? WHERE id = ?', JSON.stringify(source), 'legacy-policy');
  await approveFixtures();
  await plugins.reload(['legacy-policy']);
  await gh.update('legacy-policy');
  assert.equal(plugins.get('legacy-policy').source?.commit, dev);
  assert.equal(plugins.get('legacy-policy').source?.channel, 'branch');
});


test('catalogs retry GitHub access with only the acting administrator’s credentials', async (t) => {
  const { createUser } = await import('../server/users.ts');
  const { startConnect } = await import('../server/connections.ts');
  const alice = createUser('catalog-alice', 'admin');
  const bob = createUser('catalog-bob', 'admin');
  await startConnect(alice, { service: 'github', method: 'token', name: 'catalog-alice', config: { token: 'alice-good' } });
  await startConnect(bob, { service: 'github', method: 'token', name: 'catalog-bob', config: { token: 'bob-good' } });
  const { communityCatalog, saveCatalogSources } = await import('../server/plugins/catalog.ts');
  const { config } = await import('../server/config.ts');
  const previousToken = config.githubToken;
  const listing = { schemaVersion: 1, plugins: [{ id: 'authenticated-listing', name: 'Authenticated listing', description: '', repo: 'owner/listing' }] };
  const attempts = () => seen.filter(s => s.url === catalogUrl).map(s => s.authorization);
  try {
    config.githubToken = undefined;
    await t.test('public catalog does not access stored credentials', async () => {
      seen.length = 0;
      catalogResponse = url => url === catalogUrl ? Response.json(listing) : undefined;
      assert.equal((await communityCatalog({ user: alice })).plugins[0].id, 'authenticated-listing');
      assert.deepEqual(attempts(), [null]);
    });
    for (const status of [403, 429]) await t.test(`HTTP ${status} falls back through configured token to the user's connection`, async () => {
      config.githubToken = 'configured-limited';
      seen.length = 0;
      catalogResponse = (url, auth) => url === catalogUrl
        ? auth === 'Bearer alice-good' ? Response.json(listing) : new Response(null, { status, headers: { 'x-ratelimit-remaining': '0' } })
        : undefined;
      assert.equal((await communityCatalog({ user: alice })).plugins[0].id, 'authenticated-listing');
      assert.deepEqual(attempts(), [null, 'Bearer configured-limited', 'Bearer alice-good']);
    });
    await t.test('configured token can resolve a catalog without a signed-in user', async () => {
      config.githubToken = 'configured-good';
      seen.length = 0;
      catalogResponse = (url, auth) => url === catalogUrl
        ? auth === 'Bearer configured-good' ? Response.json(listing) : new Response(null, { status: 429 })
        : undefined;
      assert.equal((await communityCatalog()).plugins[0].id, 'authenticated-listing');
      assert.deepEqual(attempts(), [null, 'Bearer configured-good']);
    });
    config.githubToken = undefined;
    await t.test('exhausted rate limits are reported and another user’s credentials are never tried', async () => {
      seen.length = 0;
      catalogResponse = url => url === catalogUrl ? new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }) : undefined;
      await assert.rejects(communityCatalog({ user: bob }), /Main community list:.*GitHub rate limit/);
      assert.deepEqual(attempts(), [null, 'Bearer bob-good']);
    });
    await t.test('private curated list retries a 404 with the acting user’s connection', async () => {
      const source = { name: 'Private list', repo: 'owner/private-list', path: 'curated/plugins.json', ref: 'branch/one' };
      saveCatalogSources([source]);
      const url = 'https://api.github.com/repos/owner/private-list/contents/curated/plugins.json?ref=branch%2Fone';
      seen.length = 0;
      catalogResponse = (request, auth) => request === catalogUrl ? Response.json({ schemaVersion: 1, plugins: [] }) : request === url
        ? auth === 'Bearer alice-good' ? Response.json(listing) : new Response(null, { status: 404 })
        : undefined;
      const result = await communityCatalog({ user: alice });
      assert.equal(result.plugins[0].id, 'authenticated-listing');
      assert.deepEqual(result.warnings, []);
      assert.deepEqual(seen.filter(s => s.url === url).map(s => s.authorization), [null, 'Bearer alice-good']);
      saveCatalogSources([]);
    });
    await t.test('dependency resolution uses authenticated catalogs', async () => {
      const gh = await import('../server/plugins/github.ts');
      await fixture('owner/authenticated-helper', [{ id: 'authenticated-helper' }]);
      await fixture('owner/authenticated-app', [{ id: 'authenticated-app', dependencies: ['authenticated-helper'] }]);
      catalogResponse = (url, auth) => url === catalogUrl
        ? auth === 'Bearer alice-good' ? Response.json({ schemaVersion: 1, plugins: [{ id: 'authenticated-helper', name: 'Helper', description: '', repo: 'owner/authenticated-helper', path: 'plugins/authenticated-helper' }] }) : new Response(null, { status: 429 })
        : undefined;
      const plan = await gh.previewInstall({ repo: 'owner/authenticated-app' }, { user: alice });
      assert.deepEqual(new Set(plan.changes.map(c => c.id)), new Set(['authenticated-app', 'authenticated-helper']));
    });
    await t.test('invalid content is not retried with credentials', async () => {
      seen.length = 0;
      catalogResponse = url => url === catalogUrl ? Response.json({ invalid: true }) : undefined;
      await assert.rejects(communityCatalog({ user: alice }), /invalid/);
      assert.deepEqual(attempts(), [null]);
    });
    await t.test('community API supplies administrator context for fallback', async () => {
      const { Hono } = await import('hono');
      const { admin } = await import('../server/routes/admin.ts');
      const { createToken } = await import('../server/users.ts');
      const app = new Hono(); app.route('/api/admin', admin);
      catalogResponse = (url, auth) => url === catalogUrl
        ? auth === 'Bearer bob-good' ? Response.json(listing) : new Response(null, { status: 429 })
        : undefined;
      const token = createToken(bob.id, 'catalog fallback', null).secret;
      const response = await app.request('/api/admin/plugins/community', { headers: { authorization: `Bearer ${token}` } });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).plugins[0].id, 'authenticated-listing');
    });
  } finally { config.githubToken = previousToken; catalogResponse = undefined; saveCatalogSources([]); }
});


test('missing GitHub ref identifies the source and how to repair it', async () => {
  const gh = await import('../server/plugins/github.ts');
  await fixture('owner/missing-ref', [{ id: 'missing-ref' }]);
  await assert.rejects(gh.resolveCommit('owner/missing-ref', 'deleted-branch'), /could not resolve or validate ref deleted-branch.*Version & updates/);
  await assert.rejects(gh.previewInstall({ repo: 'owner/missing-ref', ref: 'deleted-branch', channel: 'branch' }), /could not resolve or validate ref deleted-branch.*Version & updates/);
});

test('desktop token is a rate-limit fallback restricted to installation flows', async () => {
  const gh = await import('../server/plugins/github.ts');
  const { repositoryFile } = await import('../server/plugins/github-access.ts');
  const { config } = await import('../server/config.ts');
  const previous = config.pluginInstallGithubToken;
  const previousConfigured = config.githubToken;
  const previousCatalog = catalog;
  config.pluginInstallGithubToken = 'synthetic-install-token';
  config.githubToken = undefined;
  const token = 'Bearer synthetic-install-token';
  try {
    await fixture('owner/bootstrap-app', [{ id: 'bootstrap-app', dependencies: ['bootstrap-dependency'] }]);
    await fixture('owner/bootstrap-dependency', [{ id: 'bootstrap-dependency' }]);
    repos.get('owner/bootstrap-app')!.redirect = 'https://codeload.github.com';
    catalog = { schemaVersion: 1, plugins: [{ id: 'bootstrap-dependency', name: 'Dependency', description: '', repo: 'owner/bootstrap-dependency', path: 'plugins/bootstrap-dependency' }] };
    catalogResponse = (url, auth) => url.startsWith('https://api.github.com/repos/') && auth !== token
      ? new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }) : undefined;
    seen.length = 0;
    await installReviewed({ repo: 'owner/bootstrap-app' });
    assert(seen.some(r => r.url === catalogUrl && r.authorization === token));
    assert(seen.some(r => r.url.includes('/owner/bootstrap-dependency/') && r.authorization === token));
    assert(seen.filter(r => r.url.startsWith('https://codeload.github.com/')).every(r => r.authorization === null));

    seen.length = 0;
    const checks = await gh.checkUpdates({ installation: true });
    assert(checks.find(r => r.id === 'bootstrap-app')?.error);
    await assert.rejects(gh.previewUpdates([{ id: 'bootstrap-app' }], { installation: true }), /rate limit/);
    assert(seen.every(r => r.authorization !== token));

    await fixture('owner/bootstrap-app', [{ id: 'bootstrap-app', version: '1.1.0', dependencies: ['bootstrap-new-dependency'] }]);
    catalogResponse = (url, auth) => url === catalogUrl && auth !== token ? new Response(null, { status: 429 }) : undefined;
    seen.length = 0;
    await assert.rejects(gh.previewUpdates([{ id: 'bootstrap-app' }]), /rate limit/);
    assert(seen.some(r => r.url === catalogUrl));
    assert(seen.every(r => r.authorization !== token), 'update dependencies must not enable installation credentials');

    seen.length = 0;
    catalogResponse = () => new Response('public');
    await repositoryFile({ repo: 'owner/public', path: 'plugin.json' }, { installation: true });
    assert.deepEqual(seen.map(r => r.authorization), [null]);

    for (const status of [401, 403, 404]) {
      seen.length = 0;
      catalogResponse = () => new Response(null, { status });
      await assert.rejects(repositoryFile({ repo: 'owner/public', path: 'plugin.json' }, { installation: true }));
      assert(seen.every(r => r.authorization === null));
    }
    seen.length = 0;
    catalogResponse = () => new Response(null, { status: 429 });
    await assert.rejects(repositoryFile({ repo: 'owner/public', path: 'plugin.json' }));
    assert(seen.every(r => r.authorization === null));
    seen.length = 0;
    await assert.rejects(repositoryFile({ repo: 'owner/public', path: 'plugin.json' }, { user: alice, githubConnectionId: aliceToken, installation: true }));
    assert(seen.every(r => r.authorization === 'Bearer alice-good'));
  } finally {
    config.pluginInstallGithubToken = previous;
    config.githubToken = previousConfigured;
    catalog = previousCatalog;
    catalogResponse = undefined;
  }
});

test('version-aware policy advisory survives remembered/batch planning and blocks direct update bypass', async () => {
  const gh = await import('../server/plugins/github.ts');
  const { plugins } = await import('../server/plugins/manager.ts');
  await fixture('owner/policy-upgrade', [{ id: 'policy-upgrade', version: '1.0.0' }]);
  await installReviewed({ repo: 'owner/policy-upgrade' }, { user: alice });
  await fixture('owner/policy-other', [{ id: 'policy-other' }]);
  await installReviewed({ repo: 'owner/policy-other' }, { user: alice });
  const upgrade = { version: '2.0.0', legacySetting: 'oldWrites', serviceId: 'fixture-service' };
  await fixture('owner/policy-upgrade', [{ id: 'policy-upgrade', version: '2.0.0', connectionPolicyUpgrade: upgrade }]);
  const single = await gh.previewUpdates([{ id: 'policy-upgrade' }], { user: alice });
  assert.match(single.changes[0].connectionPolicyAdvisory!, /every existing connection/);
  assert.equal(single.requiresReview, true);
  const batch = await gh.previewUpdates([{ id: 'policy-upgrade' }, { id: 'policy-other' }], { user: alice });
  assert.equal(batch.changes.find(c => c.id === 'policy-upgrade')?.connectionPolicyAdvisory, single.changes[0].connectionPolicyAdvisory);
  assert.equal(batch.changes.find(c => c.id === 'policy-other')?.connectionPolicyAdvisory, undefined);
  await assert.rejects(gh.update('policy-upgrade', {}, { user: alice }), (e: any) => e.status === 409 && e.code === 'plugin_review_required' && !!e.plan.changes[0].connectionPolicyAdvisory);
  assert.equal(plugins.get('policy-upgrade').manifest.version, '1.0.0');
  await gh.applyPlan(batch.planId, { user: alice }, fixtureApprovals(batch));
  const repeated = await gh.previewUpdates([{ id: 'policy-upgrade' }], { user: alice });
  assert.equal(repeated.changes[0].connectionPolicyAdvisory, undefined);
});

function fixtureApprovals(plan:import('../server/plugins/github.ts').PluginPlan) {
  return plan.changes.filter(c=>c.approvalRequired).map(c=>({id:c.id,features:[],unrestricted:true}));
}
async function installReviewed(...args:Parameters<typeof import('../server/plugins/github.ts').install>) {
  const github = await import('../server/plugins/github.ts');
  const plan = await github.previewInstall(...args);
  return (await github.applyPlan(plan.planId,args[1],fixtureApprovals(plan))).ids;
}

test('one update check shares release pages and stops retrying exhausted credentials', async () => {
  const gh = await import('../server/plugins/github.ts');
  const repo = 'owner/shared-pages';
  const sha = await fixture(repo, [{ id: 'page-one' }, { id: 'page-two' }]);
  await installReviewed({ repo });
  const spec = repos.get(repo)!;
  spec.releases = ['page-one', 'page-two'].map(id => ({ tag_name: id + '-v2', published_at: '2026-02-01T00:00:00Z' }));
  spec.refs.set('page-one-v2', sha);
  spec.refs.set('page-two-v2', 'f'.repeat(40));
  try {
    catalogResponse = (_, auth) => auth ? undefined : new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
    seen.length = 0;
    const checks = await gh.checkUpdates({ user: bob });
    assert.equal(checks.find(r => r.id === 'page-one')?.latest, sha);
    assert.equal(checks.find(r => r.id === 'page-two')?.latest, 'f'.repeat(40));
    assert.equal(seen.filter(r => !r.authorization).length, 1);
    assert.equal(seen.filter(r => r.url.includes('/shared-pages/releases?') && r.authorization === 'Bearer bob-good').length, 1);

    await fixture('owner/install-limited', [{ id: 'install-limited' }]);
    seen.length = 0;
    await gh.previewInstall({ repo: 'owner/install-limited' }, { user: bob });
    assert.equal(seen.filter(r => !r.authorization).length, 1);
    assert(seen.some(r => r.url.includes('/tarball/') && r.authorization === 'Bearer bob-good'));

    catalogResponse = () => new Response(null, { status: 429, headers: { 'retry-after': '120' } });
    seen.length = 0;
    const denied = await gh.checkUpdates({ user: bob, githubConnectionId: bobToken });
    assert.equal(seen.length, 1);
    assert.match(denied.find(r => r.id === 'page-one')?.error, /rate limit reached; try again after .*GMT/);
    catalogResponse = undefined;
    assert.equal((await gh.checkUpdates({ user: bob })).find(r => r.id === 'page-one')?.latest, sha);
  } finally { catalogResponse = undefined; }
});

test('settings changes require a preview, isolate retired secrets and roll back failed activation', async () => {
  const gh = await import('../server/plugins/github.ts');
  const { plugins } = await import('../server/plugins/manager.ts');
  const { one } = await import('../server/db.ts');
  const { decrypt } = await import('../server/crypto.ts');
  const { recoveryKey } = await import('../server/plugins/upgrade-settings.ts');
  const id = 'upgrade-settings';
  const repo = 'owner/' + id;
  const field = { key: 'secretValue', label: 'Value' };
  const ctx = { user: alice };
  await fixture(repo, [{ id, settings: [{ ...field, type: 'secret' }] }]);
  await installReviewed({repo}, ctx);
  await plugins.saveSettings(id, { secretValue: 'sample-private' });
  const read = () => one('SELECT settings_enc FROM plugins WHERE id=?', id).settings_enc;
  const initial = read();
  for (const broken of [true, false]) {
    await fixture(repo, [{ id, settings: [field], broken, version: '2.0.0' }]);
    const preview = await gh.previewUpdates([{id}], ctx);
    assert.equal(preview.requiresReview, true);
    assert.match(preview.changes[0].upgradeNotice!, /sign-ins/);
    assert(!JSON.stringify(preview).includes('sample-private'));
    await assert.rejects(gh.update(id, {}, ctx), /Review/);
    if (broken) {
      await assert.rejects(gh.applyPlan(preview.planId, ctx), /activation failure/);
      assert.equal(read(), initial);
    } else await gh.applyPlan(preview.planId, ctx);
  }
  assert.deepEqual(plugins.settingsForAdmin(id).values, {});
  assert.equal(decrypt(read())[recoveryKey][0].values.secretValue, 'sample-private');
});
