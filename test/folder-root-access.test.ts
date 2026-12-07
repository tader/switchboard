import { on, once } from 'node:events';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import { filesystemProvider } from './support/filesystem-provider.ts';

test('direct owner grants fence revocation against native publication and old receipt replay', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'folder-root-access-'));
  process.env.SWITCHBOARD_DATA_DIR = dir;
  process.env.SWITCHBOARD_PUBLIC_URL = 'http://owning.invalid';
  process.env.SWITCHBOARD_SHARED_CONTRACTS = '1';
  const database = await import('../server/db.ts');
  const { initKey, encrypt } = await import('../server/crypto.ts');
  const { createUser, createSession, createToken, updateToken, deleteToken, retireOriginTokens } = await import('../server/users.ts');
  const { plugins } = await import('../server/plugins/manager.ts');
  const { api } = await import('../server/routes/connections.ts');
  const { HttpError } = await import('../server/http.ts');
  const { proveFolderAccess } = await import('../server/folder-root-access.ts');
  const { default: spec } = await import('../server/contracts/filesystem-v1.json', { with: { type: 'json' } });
  initKey();
  database.initDb();
  t.after(async () => { database.db.close(); await rm(dir, { recursive: true, force: true }); });
  const owner = createUser('owner', 'user');
  const token = createToken(owner.id, 'Folder token', null);
  const browser = { cookie: 'switchboard_session=' + createSession(owner.id), origin: 'http://owning.invalid', 'sec-fetch-site': 'same-origin' };
  const bearer = { authorization: 'Bearer ' + token.secret };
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

  const rootId = 'managed-root';
  const schemas = Object.fromEntries(Object.entries(spec.operations).map(([name, op]) => [name, {
    inputSchema: { ...op.input, definitions: spec.definitions }, outputSchema: { ...op.output, definitions: spec.definitions },
  }]));
  const native = filesystemProvider(schemas);
  const roots = native.definition.operations['filesystem.roots.list'];
  const list = roots.invoke;
  roots.invoke = async (args, ctx) => {
    assert.equal(ctx.connection.managedFolder?.rootId, rootId);
    const result = await list(args, ctx) as { items: { rootId: string; name: string }[] };
    return { ...result, items: result.items.map((row: any) => row.rootId === 'rw' ? { ...row, rootId, name: 'sensitive-basename' } : row) };
  };
  let outcomeOverride: string | undefined;
  let beforeFinalCheck: (() => Promise<void>) | undefined;
  let afterFinalCheck: (() => Promise<void>) | undefined;
  const create = native.definition.operations['filesystem.files.create'];
  const invoke = create.invoke;
  const authorize = create.authorize!;
  create.invoke = async (args, ctx) => {
    assert.match(ctx.publicationId ?? '', /^[a-f0-9]{64}$/);
    const admission = database.one('SELECT root_id, provider_id, incarnation, binding_enc, receipt_key FROM folder_publication_admissions WHERE id = ?', ctx.publicationId);
    assert.equal(admission.root_id, rootId);
    assert.equal(admission.provider_id, 'fixture-owner');
    assert.ok(admission.incarnation && admission.binding_enc && admission.receipt_key);
    assert.ok(database.one('SELECT 1 FROM contract_receipts WHERE connection = ? AND key = ?', id, admission.receipt_key));
    const result = await invoke({ ...args, rootId: 'rw' }, {
      ...ctx, async checkAccess() { await beforeFinalCheck?.(); await ctx.checkAccess?.(); await afterFinalCheck?.(); },
    });
    return outcomeOverride ? { status: outcomeOverride } : result;
  };
  create.authorize = (args, ctx) => authorize({ ...args, rootId: 'rw' }, ctx);
  const id = 'managed-connection';
  plugins.services.set('fixture', { pluginId: 'fixture-owner', service: {
    id: 'fixture', name: 'Folder fixture', contracts: native.definition,
    authMethods: [{ id: 'fixture', name: 'Fixture', folderDataPlane: true, connect() { throw Error('Unexpected Connect'); }, authorize() {} }],
  } });
  const time = Date.now();
  database.run(`INSERT INTO connections(id,user_id,service_id,method_id,name,config_enc,credentials_enc,created_at,updated_at)
    VALUES(?,?,'fixture','fixture','folder',?,?,?,?)`, id, owner.id, encrypt({}), encrypt({}), time, time);
  database.run(`INSERT INTO folder_connection_settings(connection_id,revision,allow_write,display_label,provider_id,root_id,peer_write_history)
    VALUES(?,'initial',1,'Project files','fixture-owner',?,0)`, id, rootId);

  const grant = (mode: string | null) => call(`/connections/${id}/folder-token-grants/${token.token.id}`, 'PUT', { mode });
  const rootsPath = `/connections/${id}/contracts/v1/call`;
  const listRoots = (auth: Record<string, string>) => call(rootsPath, 'POST', { operation: 'filesystem.roots.list', arguments: {} }, auth);
  const publish = (name: string, auth: Record<string, string> = bearer) => call(rootsPath, 'POST', {
    operation: 'filesystem.files.create', arguments: { rootId, path: [name], data: '' }, idempotencyKey: name,
  }, auth);
  assert.equal((await listRoots(bearer)).status, 403);
  const { createPeer, attachPeerWebSockets, updatePeer } = await import('../server/peers.ts');
  const member = createUser('temporary-member', 'user');
  const upstream = createPeer('Membership fixture', owner.id).peer;
  updatePeer(upstream.id, { userIds: [member.id] });
  const memberToken = createToken(member.id, 'Member token', null).token;
  for (const [user, tokenId] of [[owner.id, token.token.id], [member.id, memberToken.id]]) {
    const imported = 'imported-' + user;
    database.run(`INSERT INTO connections(id,user_id,service_id,method_id,name,peer_id,remote_connection_id,created_at,updated_at)
      VALUES(?,?,'fixture','shared','imported',?,'remote-folder',?,?)`, imported, user, upstream.id, time, time);
    database.run('INSERT INTO received_folder_token_grants VALUES(?,?,?,?)', imported, tokenId, 'upstream', 'token-ceiling');
    database.run('INSERT INTO received_folder_peer_grants VALUES(?,?,?,?)', imported, upstream.id, 'upstream', 'peer-ceiling');
  }
  updatePeer(upstream.id, { userIds: [] });
  updatePeer(upstream.id, { userIds: [member.id] });
  for (const table of ['received_folder_token_grants', 'received_folder_peer_grants']) {
    assert.equal(database.one(`SELECT connection_id FROM ${table}`).connection_id, 'imported-' + owner.id);
    assert.equal(database.one(`SELECT COUNT(*) AS n FROM ${table}`).n, 1);
  }
  const ownerRoots = await listRoots(browser);
  assert.equal(ownerRoots.status, 200);
  assert.deepEqual(ownerRoots.data.items.map((r: any) => r.name), ['Project files']);
  assert.throws(() => proveFolderAccess({ user: owner, peerId: 'relay', principal: 'peer', check() {} }, id, rootId, false),
    /contract_peer_upgrade_required/);
  const { setConnectionShares } = await import('../server/peer-settings.ts');
  const { handleSharedRequest, sharedCatalogue } = await import('../server/peer-agent.ts');
  const { CONTRACT_BINDINGS_FEATURE, FILESYSTEM_PEER_FEATURE, OWNER_FOLDER_GRANTS_FEATURE, instanceId, peerRoute } =
    await import('../server/peer-protocol.ts');
  const { peer, token: peerToken } = createPeer('Folder recipient', owner.id);
  const peerIds = [peer.id];
  setConnectionShares(owner.id, id, { peerIds });
  const peerFeatures = [CONTRACT_BINDINGS_FEATURE, FILESYSTEM_PEER_FEATURE, OWNER_FOLDER_GRANTS_FEATURE];
  const fromPeer = (input: Record<string, unknown>, features = peerFeatures, route = ['recipient']) =>
    peerRoute.run({ path: route, deadline: Date.now() + 5000 }, () =>
      handleSharedRequest(peer.id, 'recipient-user', 'contracts', { connection: id, ...input }, undefined, features));
  const discovery = { action: 'describe', operation: 'filesystem.roots.list' };
  const approvePeer = (mode: string | null) => call(`/connections/${id}/folder-peer-grants/${peer.id}`, 'PUT', { mode });
  await assert.rejects(fromPeer(discovery), /operation_not_available/);
  await assert.rejects(fromPeer({ action: 'open', clientKey: 'fixture' }), /operation_not_available/);
  assert.equal(database.one('SELECT count(*) n FROM contract_subscription_access').n, 0);
  assert.equal(sharedCatalogue(peer.id, undefined, peerFeatures).connections[0].name, 'Local folder');
  assert.equal((await approvePeer('read-only')).status, 200);
  assert.equal(sharedCatalogue(peer.id, undefined, peerFeatures).connections[0].name, 'Local folder');
  assert.equal(sharedCatalogue(peer.id, undefined, peerFeatures).connections[0].displayLabel, undefined);
  assert.equal(sharedCatalogue(peer.id).connections[0].hasContracts, false);
  await assert.rejects(fromPeer(discovery, peerFeatures.slice(0, 2)), /contract_peer_upgrade_required/);
  await assert.rejects(fromPeer(discovery, peerFeatures, ['downstream', 'recipient']), /contract_peer_upgrade_required/);
  await assert.rejects(fromPeer({ ...discovery, operation: 'filesystem.files.create' }), /read_only/);
  const ownerDescription = await fromPeer(discovery);
  assert.equal(ownerDescription.ownerFolderGrant, true);
  const discovered = ownerDescription.operations[0];
  const accessBinding = { route: [instanceId()], contract: discovered.contract, bindingRevision: discovered.bindingRevision, legacyOnly: false };
  const remoteList = { action: 'call', callerScope: 'a'.repeat(64), binding: accessBinding,
    input: { operation: 'filesystem.roots.list', arguments: {}, contract: discovered.contract } };
  const remoteResult = await fromPeer(remoteList);
  assert.deepEqual(remoteResult.result.items.map((row: any) => [row.name, row.mode]), [['Project files', 'read-only']]);
  const { createServer } = await import('node:http');
  const { default: WebSocket } = await import('ws');
  const server = createServer();
  const detach = attachPeerWebSockets(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/peers/connect`, {
    headers: { authorization: `Bearer ${peerToken}`, 'x-switchboard-peer-protocol': '3' },
  });
  const messages = on(socket, 'message', { signal: AbortSignal.timeout(5000) });
  // Keep the iterator open when one matching envelope has been received.
  const next = async (test: (msg: any) => boolean) => {
    for (;;) {
      const envelope = await messages.next();
      if (envelope.done) throw Error('Peer socket closed');
      const msg = JSON.parse(String(envelope.value[0]));
      if (test(msg)) return msg;
    }
  };
  try {
    await next(msg => msg.type === 'welcome');
    socket.send(JSON.stringify({ protocol: 3, type: 'catalog', catalog: {
      instanceId: 'recipient', features: [...peerFeatures, 'contracts.v1'], connections: [],
    } }));
    const advertised = await next(msg => msg.type === 'catalog' && msg.catalog.connections.some((entry: any) => entry.hasContracts));
    assert.equal(advertised.catalog.connections[0].ownerFolderGrant, true);
    assert.equal(advertised.catalog.connections[0].name, 'Local folder');
    assert.equal(advertised.catalog.connections[0].displayLabel, undefined);
    for (const [requestId, route] of [['one-edge', ['recipient']], ['third-peer', ['third', 'recipient']]] as const) {
      socket.send(JSON.stringify({ protocol: 3, type: 'request', operation: 'contracts', requestId,
        userId: 'recipient-user', route, deadline: Date.now() + 5000, payload: { connection: id, ...remoteList } }));
      const reply = await next(msg => msg.requestId === requestId);
      assert.equal(reply.type, route.length === 1 ? 'result' : 'error');
      if (route.length === 1) assert.equal(reply.result.result.items[0].name, 'Project files');
      else assert.equal(reply.code, 'contract_peer_upgrade_required');
    }
    assert.equal((await approvePeer(null)).status, 200);
    const withdrawn = await next(msg => msg.type === 'catalog' && msg.catalog.connections.some((entry: any) => entry.hasContracts === false));
    assert.equal(withdrawn.catalog.connections[0].name, 'Local folder');
    assert.equal(withdrawn.catalog.connections[0].displayLabel, undefined);
    assert.equal((await approvePeer('read-only')).status, 200);
  } finally {
    await messages.return?.();
    socket.terminate();
    detach();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }

  setConnectionShares(owner.id, id, { peerIds: [] });
  setConnectionShares(owner.id, id, { peerIds });
  await assert.rejects(fromPeer(remoteList), /operation_not_available/);
  assert.equal((await approvePeer('read-only')).status, 200);
  await assert.rejects(fromPeer(remoteList), /contract_mismatch/);
  const loaded = plugins.services.get('fixture')!;
  plugins.services.delete('fixture');
  assert.equal((await approvePeer(null)).status, 200);
  plugins.services.set('fixture', loaded);
  assert.equal(sharedCatalogue(peer.id, undefined, peerFeatures).connections[0].name, 'Local folder');
  await assert.rejects(fromPeer(discovery), /operation_not_available/);

  assert.equal((await grant('read-only')).status, 200);
  assert.equal((await listRoots(bearer)).data.items[0].mode, 'read-only');
  assert.equal((await publish('revoke-wins')).status, 403);
  assert.equal(native.counters.effects, 0);
  assert.equal((await grant('read-write')).status, 200);
  let release!: () => void;
  let entered!: () => void;
  const effects = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  afterFinalCheck = async () => { entered(); await effects; };
  const inFlight = publish('publication-wins');
  await waiting;
  try {
    database.run("UPDATE folder_connection_settings SET revision = 'after-label-edit', display_label = 'New label' WHERE connection_id = ?", id);
    const reduced = await grant('read-only');
    assert.equal(reduced.status, 200);
    const change = reduced.data.accessChange;
    const confirm = (affectedRevision: string) => call(`/connection-folder-access-changes/${change.id}/confirm`, 'POST', { affectedRevision });
    assert.equal((await confirm('wrong')).status, 409);
    assert.deepEqual((await confirm(change.affectedRevision)).data, { state: 'pending' });
    assert.equal((await publish('new-affected')).status, 403);
    release();
    await inFlight;
    assert.equal(native.counters.effects, 1);
    assert.deepEqual((await confirm(change.affectedRevision)).data, { state: 'confirmed' });
    assert.equal((await publish('publication-wins')).status, 403);
    assert.equal((await grant('read-write')).status, 200);
    assert.equal((await publish('publication-wins')).status, 409);
    assert.equal(native.counters.effects, 1);
  } finally { release(); }

  afterFinalCheck = undefined;
  let continuePreparation!: () => void;
  let markPreparing!: () => void;
  const preparing = new Promise<void>(resolve => { markPreparing = resolve; });
  const held = new Promise<void>(resolve => { continuePreparation = resolve; });
  beforeFinalCheck = async () => { markPreparing(); await held; };
  const losing = publish('revoke-before-native-check');
  await preparing;
  try {
    const reduced = await grant('read-only');
    const change = reduced.data.accessChange;
    const confirm = () => call(`/connection-folder-access-changes/${change.id}/confirm`, 'POST', { affectedRevision: change.affectedRevision });
    assert.deepEqual((await confirm()).data, { state: 'pending' });
    continuePreparation();
    await losing;
    assert.equal(native.counters.effects, 1, 'revocation before the final native check prevents the second effect');
    assert.deepEqual((await confirm()).data, { state: 'pending' }, 'a failed final check does not prove private cleanup');
    database.run('UPDATE folder_publication_admissions SET provider_generation = ? WHERE connection_id = ?', 'retired-fixture', id);
    const reclaimed = t.mock.method(plugins, 'recoverFolderPublication', async () => 'fenced' as const);
    try { assert.deepEqual((await confirm()).data, { state: 'confirmed' }); }
    finally { reclaimed.mock.restore(); }
  } finally { continuePreparation(); }

  beforeFinalCheck = undefined;
  assert.equal((await grant('read-write')).status, 200);
  assert.equal((await publish('prior-to-scope-edit')).status, 200);
  updateToken(owner.id, token.token.id, { connectionIds: [] });
  updateToken(owner.id, token.token.id, { connectionIds: null });
  assert.equal((await listRoots(bearer)).status, 403);
  assert.equal((await grant('read-write')).status, 200);
  assert.equal((await publish('prior-to-scope-edit')).status, 409);

  let finishOwner!: () => void;
  let ownerAuthorized!: () => void;
  const ownerHold = new Promise<void>(resolve => { finishOwner = resolve; });
  const ownerReady = new Promise<void>(resolve => { ownerAuthorized = resolve; });
  afterFinalCheck = async () => { ownerAuthorized(); await ownerHold; };
  const unrelated = publish('unrelated-owner-publication', browser);
  await ownerReady;
  try {
    const { data: { accessChange } } = await grant('read-only');
    assert.deepEqual((await call(`/connection-folder-access-changes/${accessChange.id}/confirm`, 'POST',
      { affectedRevision: accessChange.affectedRevision })).data, { state: 'confirmed' });
    finishOwner();
    assert.equal((await unrelated).status, 200);
    assert.equal((await publish('unrelated-owner-publication', browser)).status, 200);
  } finally { finishOwner(); }

  afterFinalCheck = undefined;
  assert.equal((await grant('read-write')).status, 200);
  outcomeOverride = 'uncertain';
  const uncertain = { status: 202, data: { status: 'uncertain' } };
  assert.deepEqual(await publish('uncertain-native-reply'), uncertain);
  const effectsBeforeReplay = native.counters.effects;
  assert.deepEqual(await publish('uncertain-native-reply'), uncertain);
  assert.equal(native.counters.effects, effectsBeforeReplay);
  // Same-key retry while still connected settles rejection but retains cleanup.
  const interrupted = database.one('SELECT id FROM folder_publication_admissions WHERE connection_id = ? ORDER BY rowid DESC LIMIT 1', id).id;
  database.run('UPDATE folder_publication_admissions SET dispatch_authorized = 0, provider_generation = ? WHERE id = ?', 'retired', interrupted);
  let recoveryResult: 'not-dispatched' | 'fenced' = 'not-dispatched';
  const recovery = t.mock.method(plugins, 'recoverFolderPublication', async () => recoveryResult);
  const rejected = await publish('uncertain-native-reply');
  assert.equal(rejected.status, 503);
  assert.equal(native.counters.effects, effectsBeforeReplay, 'retry never invokes create again');
  assert.ok(database.one('SELECT 1 FROM folder_publication_admissions WHERE id = ?', interrupted));
  assert.deepEqual(await publish('uncertain-native-reply'), rejected);
  assert.ok(database.one('SELECT 1 FROM folder_publication_admissions WHERE id = ?', interrupted), 'cleanup remains pending after definitive rejection');
  recoveryResult = 'fenced';
  assert.deepEqual(await publish('uncertain-native-reply'), rejected);
  assert.equal(database.one('SELECT 1 FROM folder_publication_admissions WHERE id = ?', interrupted), undefined);
  assert.equal(database.one('SELECT state FROM folder_publication_settlements WHERE id = ?', interrupted).state, 'fenced');
  recovery.mock.restore();

  await publish('phase-race');
  const racing = database.one('SELECT id FROM folder_publication_admissions WHERE connection_id = ? ORDER BY rowid DESC LIMIT 1', id).id;
  database.run('UPDATE folder_publication_admissions SET dispatch_authorized = 0, provider_generation = ? WHERE id = ?', 'retired', racing);
  const raced = t.mock.method(plugins, 'recoverFolderPublication', async () => {
    database.run('UPDATE folder_publication_admissions SET dispatch_authorized = 1 WHERE id = ?', racing);
    return 'fenced' as const;
  });
  assert.deepEqual(await publish('phase-race'), uncertain);
  assert.equal(database.one('SELECT dispatch_authorized FROM folder_publication_admissions WHERE id = ?', racing).dispatch_authorized, 1);
  raced.mock.restore();

  const receiptCount = database.one('SELECT COUNT(*) n FROM contract_receipts').n;
  database.db.exec("CREATE TRIGGER fail_admission BEFORE INSERT ON folder_publication_admissions BEGIN SELECT RAISE(ABORT, 'reservation interrupted'); END");
  assert.equal((await publish('atomic-reservation')).status, 500);
  assert.equal(database.one('SELECT COUNT(*) n FROM contract_receipts').n, receiptCount, 'failed admission leaves no used key');
  database.db.exec('DROP TRIGGER fail_admission');
  outcomeOverride = undefined;
  assert.equal((await publish('atomic-reservation')).status, 200);
  outcomeOverride = 'invalid';
  assert.deepEqual(await publish('malformed-after-effect'), { status: 202, data: { status: 'uncertain' } });
  const { data: { accessChange } } = await grant('read-only');
  assert.deepEqual((await call(`/connection-folder-access-changes/${accessChange.id}/confirm`, 'POST',
    { affectedRevision: accessChange.affectedRevision })).data, { state: 'pending' });

  const { requestOrigin } = await import('../server/request-origin.ts');
  const publicOrigin = { url: 'https://owner.example', generation: 'retiring', mode: 'stable' as const,
    signal: new AbortController().signal };
  const originKey = `${publicOrigin.url}#${publicOrigin.generation}`;
  const originToken = createToken(owner.id, 'Retiring origin', null, null, { originKey });
  assert.equal((await call(`/connections/${id}/folder-token-grants/${originToken.token.id}`, 'PUT', { mode: 'read-write' })).status, 200);
  const originBearer = { authorization: 'Bearer ' + originToken.secret };
  const otherOrigin = { ...publicOrigin, generation: 'other' };
  const otherOriginToken = createToken(owner.id, 'Other origin', null, null, { originKey: `${otherOrigin.url}#${otherOrigin.generation}` });
  assert.equal((await call(`/connections/${id}/folder-token-grants/${otherOriginToken.token.id}`, 'PUT', { mode: 'read-only' })).status, 200);
  outcomeOverride = undefined;
  let finishOrigin!: () => void;
  let enteredOrigin!: () => void;
  const originHold = new Promise<void>(resolve => { finishOrigin = resolve; });
  const originReady = new Promise<void>(resolve => { enteredOrigin = resolve; });
  afterFinalCheck = async () => { enteredOrigin(); await originHold; };
  const originPublication = requestOrigin.run(publicOrigin, () => publish('origin-publication', originBearer));
  await Promise.race([originReady, originPublication.then(result => assert.fail(JSON.stringify(result)))]);
  try {
    retireOriginTokens(originKey);
    assert.equal((await requestOrigin.run(publicOrigin, () => publish('origin-denied', originBearer))).status, 401);
    const originChange = database.one("SELECT id, affected_revision FROM folder_access_changes WHERE kind='reduce' ORDER BY rowid DESC LIMIT 1");
    const confirmOrigin = () => call(`/connection-folder-access-changes/${originChange.id}/confirm`, 'POST',
      { affectedRevision: originChange.affected_revision });
    assert.deepEqual((await confirmOrigin()).data, { state: 'pending' });
    finishOrigin();
    await originPublication;
    assert.equal((await requestOrigin.run(otherOrigin, () => listRoots({ authorization: 'Bearer ' + otherOriginToken.secret }))).status, 200);
    assert.deepEqual((await confirmOrigin()).data, { state: 'confirmed' });
  } finally { finishOrigin(); }
  assert.equal((await grant('read-write')).status, 200);
  deleteToken(owner.id, token.token.id);
  const tokenDeletion = database.one("SELECT id, affected_revision FROM folder_access_changes WHERE kind='reduce' ORDER BY rowid DESC LIMIT 1");
  const confirm = (change: { id: string; affected_revision: string }) =>
    call(`/connection-folder-access-changes/${change.id}/confirm`, 'POST', { affectedRevision: change.affected_revision });
  assert.deepEqual((await confirm(tokenDeletion)).data, { state: 'pending' });

  const method = plugins.services.get('fixture')!.service.authMethods[0];
  method.beforeDelete = async () => { throw new HttpError(503, 'cleanup interrupted'); };
  assert.equal((await call(`/connections/${id}`, 'DELETE')).status, 503);
  const disconnect = database.one("SELECT id, affected_revision FROM folder_access_changes WHERE kind='disconnect'");
  database.run('UPDATE folder_connection_settings SET revision = ? WHERE connection_id = ?', 'intervening-edit', id);
  database.run('DELETE FROM folder_access_change_admissions WHERE change_id = ?', disconnect.id);
  database.db.close();
  database.initDb();
  assert.deepEqual((await confirm({ id: accessChange.id, affected_revision: accessChange.affectedRevision })).data, { state: 'pending' });
  assert.deepEqual((await confirm(disconnect)).data, { state: 'pending' });
  database.run('UPDATE folder_access_changes SET direct_only = 0 WHERE id = ?', disconnect.id);
  plugins.services.delete('fixture');
  assert.equal((await call(`/connections/${id}`, 'DELETE')).data.accessChange.id, disconnect.id);
  assert.ok(database.one('SELECT 1 FROM folder_access_change_admissions WHERE change_id = ?', disconnect.id));
  assert.ok(database.one('SELECT binding_enc FROM folder_publication_admissions WHERE connection_id = ?', id).binding_enc);
  assert.deepEqual((await confirm(disconnect)).data, { state: 'pending' });
  database.run('DELETE FROM folder_publication_admissions WHERE connection_id = ?', id);
  assert.deepEqual((await confirm(disconnect)).data, { state: 'confirmed' });
});
