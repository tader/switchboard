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
  const { createPeer, validatePeerCatalog, syncPeerConnections } = await import('../server/peers.ts');
  const { setConnectionShares } = await import('../server/peer-settings.ts');
  const { sharedCatalogue } = await import('../server/peer-agent.ts');
  const { plugins } = await import('../server/plugins/manager.ts');
  const { api } = await import('../server/routes/connections.ts');
  const { HttpError } = await import('../server/http.ts');
  const { startFolderSettingsCleanup } = await import('../server/connection-folder-settings.ts');
  initKey();
  database.initDb();
  let stop = startFolderSettingsCleanup();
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
          return { location: 'native-root', ...(input.currentBinding ? { path: '/private/sensitive', ...(rejectSelection ? { unavailable: true as const } : {}) } : {}) };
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
        async prepare(input) {
          preparations++;
          if ('selection' in input) assert.equal(input.selection, 'native-selection');
          else {
            assert.equal(input.allowWrite, true);
            assert.deepEqual(input.currentBinding, { path: '/private/sensitive' });
          }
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
    service: 'fixture', method: 'folder', name: 'Project files',
    folderSettings: { draftId: draft.draftId, mutationId: draft.mutationId, selection: draft.selection, allowWrite: false },
  };
  const mutation = '/connection-folder-mutations/' + draft.mutationId;
  assert.equal((await call(mutation, 'GET')).data.state, 'unknown');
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
  assert.equal(first.data.connection.displayLabel, 'Project files');
  assert.match(first.data.connection.name, /^Local-folder-/);
  const peer = createPeer('Folder recipient', owner.id).peer;
  setConnectionShares(owner.id, id, { peerIds: [peer.id] });
  const catalogue = sharedCatalogue(peer.id);
  assert.equal(catalogue.connections[0].name, 'Local folder');
  assert.equal(catalogue.connections[0].ownerFolderGrant, true);
  assert.ok(!JSON.stringify(catalogue).includes('sensitive'));
  assert.equal((await call(mutation, 'GET')).data.state, 'committed');
  assert.equal((await call(mutation, 'GET', undefined, unrelated)).data.state, 'unknown');
  const newLogin = { ...browser, cookie: 'switchboard_session=' + createSession(owner.id) };
  assert.deepEqual((await call(mutation, 'GET', undefined, newLogin)).data,
    { state: 'committed', connectionId: id, revision: first.data.revision });
  assert.equal((await call('/connections', 'POST', payload, newLogin)).status, 409);

  const rotated = await choose(service);
  const delayed = { ...payload, folderSettings: { ...payload.folderSettings,
    draftId: rotated.draftId, mutationId: rotated.mutationId, selection: rotated.selection } };
  const oldMutation = '/connection-folder-mutations/' + rotated.mutationId;
  assert.equal((await call(oldMutation, 'GET')).data.state, 'unknown');
  const replacement = await call(`${route}/${rotated.draftId}/mutation`, 'POST');
  assert.equal(replacement.status, 200);
  assert.equal((await call(oldMutation, 'GET')).data.state, 'uncommitted');
  assert.equal((await call('/connections', 'POST', delayed)).status, 409);
  await call(`${route}/${rotated.draftId}`, 'DELETE');

  assert.equal((await call('/connections', 'POST', payload)).data.connection.id, id);
  assert.equal((await call('/connections', 'POST', { ...payload, folderSettings: { ...payload.folderSettings, allowWrite: true } })).status, 409);
  assert.equal(preparations, 2);
  assert.equal(database.all('SELECT id FROM connections').length, 1);
  assert.deepEqual(decrypt(database.one('SELECT credentials_enc FROM connections WHERE id = ?', id).credentials_enc), { path: '/private/sensitive' });
  assert.equal((await call(route, 'POST', { connectionId: id }, unrelated)).status, 404);
  const installed = plugins.services.get('fixture')!;
  plugins.services.set('fixture', { ...installed, pluginId: 'other-provider' });
  assert.equal((await call(route, 'POST', { connectionId: id })).status, 409);
  plugins.services.set('fixture', installed);
  const { loadConnection } = await import('../server/connections.ts');
  assert.equal(loadConnection(owner.id, id).service, installed.service);
  plugins.plugins.set('fixture', {
    id: 'fixture', dir, origin: 'installed', overridesBuiltin: false, enabled: true, status: 'active',
    services: [installed.service], logs: [], manifest: {
      id: 'fixture', name: 'Folder fixture', version: '1.0.0', contractDependencies: [{
        packageId: 'withdrawn-filesystem', id: 'filesystem', major: 1, range: '^1.0.0', digests: ['0'.repeat(64)],
      }],
    },
  });
  assert.equal(plugins.services.get('fixture'), installed);
  assert.throws(() => loadConnection(owner.id, id), /is not available/);
  assert.equal((await call(route, 'POST', { connectionId: id })).status, 409);
  plugins.plugins.delete('fixture');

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
  const edit = (draft: any, allowWrite = true) => ({ folderSettings: {
    draftId: draft.draftId, mutationId: draft.mutationId, expectedRevision: draft.saved.revision, keepCurrent: true, allowWrite,
  } });
  assert.equal(firstEdit.saved.allowWrite, false);
  rejectSelection = true;
  assert.equal((await call(`/connections/${id}/reconnect`, 'POST', edit(firstEdit))).status, 409);
  assert.equal(database.one('SELECT revision FROM folder_connection_settings WHERE connection_id = ?', id).revision, firstEdit.saved.revision);
  rejectSelection = false;
  assert.equal((await call(`/connections/${id}/reconnect`, 'POST', edit(firstEdit))).status, 200);
  assert.equal((await call(`/connections/${id}/reconnect`, 'POST', edit(staleEdit))).status, 409);
  assert.equal(database.one('SELECT allow_write FROM folder_connection_settings WHERE connection_id = ?', id).allow_write, 1);
  assert.deepEqual((await call('/connections', 'POST', payload)).data, first.data);
  rejectSelection = true;
  const reduction = (await call(route, 'POST', { connectionId: id })).data;
  assert.equal(reduction.saved.unavailable, true);
  const reduced = await call(`/connections/${id}/reconnect`, 'POST', edit(reduction, false));
  assert.equal(reduced.status, 200);
  assert.equal(reduced.data.accessChange.state, 'pending');
  assert.equal(reduced.data.accessChange.affectedRevision, reduction.saved.revision);
  assert.equal((await call('/connection-folder-mutations/' + reduction.mutationId, 'GET', undefined, newLogin)).data.accessChange.id,
    reduced.data.accessChange.id);
  rejectSelection = false;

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
  assert.equal(releases, 3);

  hold = undefined;
  const oldDraft = await choose({ connectionId: id });
  const newDraft = (await call(route, 'POST', { connectionId: id })).data;
  let continueSave!: () => void;
  let saveEntered!: () => void;
  const waitingForEdit = new Promise<void>(resolve => { continueSave = resolve; });
  const preparingEdit = new Promise<void>(resolve => { saveEntered = resolve; });
  hold = async () => { saveEntered(); await waitingForEdit; };
  const oldSave = call(`/connections/${id}/reconnect`, 'POST', {
    folderSettings: { ...edit(oldDraft, false).folderSettings, keepCurrent: false, selection: oldDraft.selection },
  });
  await preparingEdit;
  try {
    assert.equal((await call(`/connections/${id}/reconnect`, 'POST', { ...edit(newDraft, false), name: 'Updated project files' })).status, 200);
  } finally { continueSave(); }
  assert.equal((await oldSave).status, 409);
  assert.equal((await call('/connection-folder-mutations/' + oldDraft.mutationId, 'GET', undefined, newLogin)).data.state, 'uncommitted');

  const upstream = createPeer('Synthetic origin', other.id).peer;
  const downstream = createPeer('Synthetic downstream', other.id).peer;
  const outgoing = sharedCatalogue(peer.id);
  const remoteIdentity = 'fixture-owning-peer';
  const imported = validatePeerCatalog({
    ...outgoing, instanceId: remoteIdentity, connections: outgoing.connections.map(connection => ({ ...connection, route: [remoteIdentity] })),
  });
  database.run('UPDATE peers SET catalog_json = ? WHERE id = ?', JSON.stringify(imported), upstream.id);
  syncPeerConnections(other.id);
  const importedId = database.one('SELECT id FROM connections WHERE user_id = ? AND peer_id = ?', other.id, upstream.id).id;
  setConnectionShares(other.id, importedId, { peerIds: [downstream.id] });
  const relayed = sharedCatalogue(downstream.id).connections[0];
  assert.equal(relayed.displayLabel, undefined);
  assert.equal(relayed.name, 'Local folder');
  assert.equal(relayed.hasContracts, false);
  assert.ok(!JSON.stringify(relayed).includes('sensitive'));

  const overlap = (await call(route, 'POST', { connectionId: id })).data;
  const independent = await choose(service);
  let deleting!: () => void;
  let finishDelete!: () => void;
  const deleteStarted = new Promise<void>(resolve => { deleting = resolve; });
  const deletingAwait = new Promise<void>(resolve => { finishDelete = resolve; });
  const method = plugins.service('fixture')!.authMethods[0];
  method.beforeDelete = async () => { deleting(); await deletingAwait; };
  hold = undefined;
  const disconnect = call(`/connections/${id}`, 'DELETE');
  await deleteStarted;
  let pendingDisconnect: any;
  try {
    pendingDisconnect = (await call('/connection-folder-access-changes', 'GET')).data.changes.find((item: any) => item.kind === 'disconnect');
    assert.equal(pendingDisconnect?.state, 'pending');
    assert.equal((await call(route, 'POST', { connectionId: id })).status, 409);
    assert.deepEqual(await call(route, 'POST', { connectionId: id }, unrelated),
      await call(route, 'POST', { connectionId: 'unknown-connection' }, unrelated));
    assert.equal((await call(`/connections/${id}/reconnect`, 'POST', edit(overlap))).status, 409);
    assert.equal((await call('/connection-folder-mutations/' + overlap.mutationId, 'GET')).data.state, 'uncommitted');
    const second = await call('/connections', 'POST', { ...payload, name: 'Other project', folderSettings: {
      draftId: independent.draftId, mutationId: independent.mutationId, selection: independent.selection, allowWrite: false,
    } });
    assert.equal(second.status, 200);
    assert.notEqual(second.data.connection.id, id);
  } finally { finishDelete(); }
  const disconnected = await disconnect;
  assert.equal(disconnected.status, 200);
  assert.equal(disconnected.data.accessChange.label, 'Updated project files');
  assert.equal(disconnected.data.accessChange.id, pendingDisconnect.id);
  assert.equal(database.one('SELECT id FROM connections WHERE id = ?', id), undefined);
  const outstanding = (await call(route, 'POST', service)).data;
  // Simulate an unclean exit by leaving a durable issued intent with no process-local draft.
  const uncleanMutation = outstanding.mutationId + '-unclean';
  database.run('INSERT INTO folder_mutation_fences VALUES(?,?,0)', owner.id, uncleanMutation);
  stop();
  database.db.close();
  database.initDb();
  stop = startFolderSettingsCleanup();
  assert.equal((await call('/connection-folder-mutations/' + oldDraft.mutationId, 'GET', undefined, newLogin)).data.state, 'uncommitted');
  assert.equal((await call('/connection-folder-mutations/' + uncleanMutation, 'GET', undefined, newLogin)).data.state, 'uncommitted');
  for (let index = 0; index < 201; index++) database.run(
    "INSERT INTO folder_access_changes(id,user_id,connection_id,label,kind,created_at) VALUES(?,?,?,?,'reduce',?)",
    'fixture-change-' + index, owner.id, 'fixture-connection', 'Fixture', Date.now() + 1000,
  );
  const firstChanges = (await call('/connection-folder-access-changes', 'GET', undefined, newLogin)).data;
  assert.equal(firstChanges.changes.length, 200);
  assert.ok(!firstChanges.changes.some((item: any) => item.id === disconnected.data.accessChange.id));
  const nextPath = '/connection-folder-access-changes?cursor=' + firstChanges.nextCursor;
  const nextChanges = (await call(nextPath, 'GET', undefined, newLogin)).data;
  assert.equal(nextChanges.changes.find((item: any) => item.id === disconnected.data.accessChange.id)?.state, 'pending');
  assert.equal((await call(nextPath, 'GET', undefined, unrelated)).status, 404);
  assert.equal((await call('/connection-folder-access-changes/' + disconnected.data.accessChange.id, 'GET', undefined, unrelated)).status, 404);
});
