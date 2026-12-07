import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';

test('ordinary owning-peer folder settings authorize drafts and commit binding and receipt once', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ordinary-folder-settings-'));
  process.env.SWITCHBOARD_DATA_DIR = dir;
  process.env.SWITCHBOARD_PUBLIC_URL = 'http://owning.invalid';
  const database = await import('../server/db.ts');
  const { initKey, decrypt } = await import('../server/crypto.ts');
  const { createUser, createSession, createToken, deleteToken } = await import('../server/users.ts');
  const { plugins } = await import('../server/plugins/manager.ts');
  const { api } = await import('../server/routes/connections.ts');
  const { HttpError } = await import('../server/http.ts');
  const { startFolderSettingsCleanup } = await import('../server/connection-folder-settings.ts');
  initKey();
  database.initDb();
  const stop = startFolderSettingsCleanup();
  t.after(async () => { stop(); database.db.close(); await rm(dir, { recursive: true, force: true }); });

  let signal: AbortSignal | undefined;
  let preparations = 0;
  let releases = 0;
  let hold: (() => Promise<void>) | undefined;
  let rejectSelection = false;
  let largeListing = false;
  plugins.services.set('fixture', { pluginId: 'fixture', service: {
    id: 'fixture', name: 'Folder fixture', authMethods: [{
      id: 'folder', name: 'Folder', connect() { throw new Error('Generic Connect called'); }, authorize() {},
      folderSettings: {
        async open(input) {
          signal = input.signal;
          return { location: 'native-root', ...(input.currentBinding ? { path: '/private/sensitive' } : {}) };
        },
        async browse({ location }) {
          if (largeListing) return {
            name: 'Root', children: Array.from({ length: 100 }, (_, index) => ({
              name: 'Folder ' + index, location: 'native-' + index, selectable: true,
            })),
          };
          if (location === 'native-root') return {
            name: 'Root', path: '/private', children: [{ name: 'Files', location: 'native-child', selectable: true }],
            nextCursor: 'native-cursor',
          };
          return { name: 'Files', path: '/private/sensitive', selection: 'native-selection', children: [] };
        },
        async prepare({ selection }) {
          preparations++;
          assert.equal(selection, 'native-selection');
          await hold?.();
          if (rejectSelection) throw new Error('/private/sensitive moved');
          return { binding: { path: '/private/sensitive' }, assertCurrent() {}, release() { releases++; } };
        },
      },
    }],
  } });
  const owner = createUser('owner', 'user');
  const other = createUser('other-admin', 'admin');
  const session = createSession(owner.id);
  const management = createToken(owner.id, 'Management', null);
  const unrestricted = { authorization: 'Bearer ' + management.secret };
  const scoped = { authorization: 'Bearer ' + createToken(owner.id, 'Scoped', ['other']).secret };
  const unrelated = { authorization: 'Bearer ' + createToken(other.id, 'Other', null).secret };
  const browser = { cookie: 'switchboard_session=' + session, origin: 'http://owning.invalid', 'sec-fetch-site': 'same-origin' };
  const app = new Hono();
  app.onError((error, c) => c.json({ error: error.message }, error instanceof HttpError ? error.status as 400 : 500));
  app.route('/api', api);
  async function call(url: string, method: string, data?: unknown, auth: Record<string, string> = browser) {
    const response = await app.request('http://owning.invalid/api' + url, {
      method, headers: { 'content-type': 'application/json', ...auth },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return { status: response.status, data: await response.json() as any };
  }
  const route = '/connection-folder-drafts';
  const service = { serviceId: 'fixture', methodId: 'folder' };
  assert.equal((await call(route, 'POST', service, scoped)).status, 403);
  assert.equal((await call(route, 'POST', service, { ...browser, origin: 'https://other.invalid' })).status, 403);
  const choose = async (target: object, auth = browser as Record<string, string>) => {
    const opened = await call(route, 'POST', target, auth);
    assert.equal(opened.status, 201);
    const draft = opened.data;
    const url = `${route}/${draft.draftId}/browse`;
    assert.equal((await call(url, 'POST', { location: 'native-root' }, auth)).status, 400);
    const top = await call(url, 'POST', { location: draft.location }, auth);
    assert.equal(top.status, 200);
    assert.equal(top.data.selection, undefined);
    const leaf = await call(url, 'POST', { location: top.data.children[0].location }, auth);
    assert.equal(leaf.status, 200);
    assert.equal(leaf.data.path, '/private/sensitive');
    assert.ok(leaf.data.selection);
    assert.ok(!JSON.stringify(leaf.data).includes('native-selection'));
    return draft && { ...draft, selection: leaf.data.selection };
  };
  const draft = await choose(service);
  assert.equal((await call(`${route}/${draft.draftId}/browse`, 'POST', { location: draft.location }, unrestricted)).status, 409);
  const payload = {
    service: 'fixture', method: 'folder', name: 'Project-files',
    folderSettings: { draftId: draft.draftId, mutationId: draft.mutationId, selection: draft.selection, allowWrite: false },
  };
  const mutation = '/connection-folder-mutations/' + draft.mutationId;
  assert.equal((await call(mutation, 'GET')).data.state, 'uncommitted');
  rejectSelection = true;
  const rejected = await call('/connections', 'POST', payload);
  assert.deepEqual(rejected, { status: 409, data: { error: 'folder_selection_unavailable' } });
  assert.equal(database.all('SELECT id FROM connections').length, 0);
  rejectSelection = false;
  const first = await call('/connections', 'POST', payload);
  assert.equal(first.status, 200);
  assert.equal(signal?.aborted, true);
  assert.equal(releases, 1);
  assert.ok(!JSON.stringify(first.data).includes('sensitive'));
  const id = first.data.connection.id;
  assert.equal((await call(mutation, 'GET')).data.state, 'committed');
  assert.equal((await call(mutation, 'GET', undefined, unrelated)).data.state, 'unknown');
  assert.equal((await call('/connections', 'POST', payload)).data.connection.id, id);
  assert.equal((await call('/connections', 'POST', { ...payload, folderSettings: { ...payload.folderSettings, allowWrite: true } })).status, 409);
  assert.equal(preparations, 2);
  assert.equal(database.all('SELECT id FROM connections').length, 1);
  assert.deepEqual(decrypt(database.one('SELECT credentials_enc FROM connections WHERE id = ?', id).credentials_enc), { path: '/private/sensitive' });
  assert.equal((await call(route, 'POST', { connectionId: id }, unrelated)).status, 404);

  const exhausted = (await call(route, 'POST', service)).data;
  largeListing = true;
  const exhaustedUrl = `${route}/${exhausted.draftId}/browse`;
  for (let page = 0; page < 20; page++) {
    assert.equal((await call(exhaustedUrl, 'POST', { location: exhausted.location })).status, 200);
  }
  assert.deepEqual(await call(exhaustedUrl, 'POST', { location: exhausted.location }),
    { status: 409, data: { error: 'folder_draft_exhausted' } });
  assert.equal(signal?.aborted, true);
  largeListing = false;
  const recovered = await call(route, 'POST', service);
  assert.equal(recovered.status, 201);
  await call(`${route}/${recovered.data.draftId}`, 'DELETE');

  const firstEdit = (await call(route, 'POST', { connectionId: id })).data;
  const staleEdit = (await call(route, 'POST', { connectionId: id })).data;
  const edit = (draft: any) => ({ folderSettings: {
    draftId: draft.draftId, mutationId: draft.mutationId, expectedRevision: draft.saved.revision, keepCurrent: true, allowWrite: true,
  } });
  assert.equal(firstEdit.saved.allowWrite, false);
  assert.equal((await call(`/connections/${id}/reconnect`, 'POST', edit(firstEdit))).status, 200);
  assert.equal((await call(`/connections/${id}/reconnect`, 'POST', edit(staleEdit))).status, 409);
  assert.equal(database.one('SELECT allow_write FROM folder_connection_settings WHERE connection_id = ?', id).allow_write, 1);
  assert.deepEqual((await call('/connections', 'POST', payload)).data, first.data);

  const interrupted = await choose(service, unrestricted);
  const pending = { ...payload, name: 'Interrupted', folderSettings: { ...payload.folderSettings,
    draftId: interrupted.draftId, mutationId: interrupted.mutationId, selection: interrupted.selection } };
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  hold = async () => { entered(); await waiting; };
  const inFlight = call('/connections', 'POST', pending, unrestricted);
  await started;
  assert.equal((await call('/connection-folder-mutations/' + interrupted.mutationId, 'GET', undefined, unrestricted)).data.state, 'unknown');
  deleteToken(owner.id, management.token.id);
  assert.equal(signal?.aborted, true);
  release();
  assert.equal((await inFlight).status, 401);
  assert.equal(database.all('SELECT id FROM connections').length, 1);
  assert.equal(releases, 2);
});
