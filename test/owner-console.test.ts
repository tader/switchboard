import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect, createServer as createBridge } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';

test('private owner console requires an isolated channel, fresh login and one-use proofs', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'owner-console-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  process.env.SWITCHBOARD_DATA_DIR = dir;
  const { initDb } = await import('../server/db.ts');
  const { createUser, setPassword, updateUser, createSession } = await import('../server/users.ts');
  const { listenForOwnerConsole, ownerConsoleOrigin: origin, ownerConsoleChannelPath } = await import('../server/owner-console.ts');
  initDb();
  const database = await import('../server/db.ts');
  t.after(() => database.db.close());
  const owner = createUser('owner', 'admin');
  const password = 'owner console fixture';
  setPassword(owner.id, password);
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  function proof(nonce: string, operation: string, payload: string) {
    return sign('sha256', Buffer.from(JSON.stringify([origin, nonce, operation, payload])), {
      key: privateKey, dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
  }
  const socketPath = path.join(await realpath(dir), 'owner.sock');
  let calls = 0;
  let commits = 0;
  let markPrepared!: () => void;
  let releaseCommit!: () => void;
  let markCompleted!: () => void;
  const prepared = new Promise<void>(resolve => { markPrepared = resolve; });
  const continueCommit = new Promise<void>(resolve => { releaseCommit = resolve; });
  const completed = new Promise<void>(resolve => { markCompleted = resolve; });
  let activeSignal: AbortSignal | undefined;
  const start = () => listenForOwnerConsole(socketPath, async (authority, operation, input) => {
    authority.assertActive();
    activeSignal = authority.signal;
    calls++;
    if (operation === 'fail') throw new Error('private fixture path');
    if (operation === 'prepare') {
      markPrepared();
      await continueCommit;
      try {
        authority.assertActive();
        commits++;
      } finally { markCompleted(); }
    }
    return { userId: authority.userId, operation, input };
  }, (_req, res) => res.end('fixture'));
  await chmod(dir, 0o755);
  await assert.rejects(start(), /private socket directory/);
  await chmod(dir, 0o700);
  const stop = await start();
  t.after(stop);
  assert.equal((await stat(socketPath)).mode & 0o777, 0o600);

  // An ordinary HTTP listener has no management upgrade handler.
  const bridge = createServer();
  bridge.on('upgrade', (_req, conn) => conn.destroy());
  bridge.listen(0, '127.0.0.1');
  await once(bridge, 'listening');
  t.after(() => { bridge.close(); });
  const base = bridge.address();
  assert.ok(base && typeof base === 'object');
  const denied = new WebSocket(`ws://127.0.0.1:${base.port}${ownerConsoleChannelPath}`, { origin, headers: { Host: new URL(origin).host } });
  await once(denied, 'error');
  const pipes = createBridge(incoming => {
    const remote = connect(socketPath);
    incoming.on('error', () => remote.destroy());
    remote.on('error', () => incoming.destroy());
    incoming.once('close', () => remote.destroy());
    remote.once('close', () => incoming.destroy());
    incoming.pipe(remote).pipe(incoming);
  });
  pipes.listen(0, '127.0.0.1');
  await once(pipes, 'listening');
  t.after(() => { pipes.close(); });
  const forwardAddress = pipes.address();
  assert.ok(forwardAddress && typeof forwardAddress === 'object');
  const forwardPort = forwardAddress.port;
  function open(headers: Record<string, string> = {}, browserOrigin = origin) {
    return new WebSocket(`ws://127.0.0.1:${forwardPort}${ownerConsoleChannelPath}`, {
      origin: browserOrigin, headers: { Host: new URL(origin).host, ...headers },
    });
  }
  const wrongOrigin = open({}, 'http://example.invalid');
  const [wrongOriginError] = await once(wrongOrigin, 'error');
  assert.match(wrongOriginError.message, /403/);
  const wrongHost = open({ Host: 'example.invalid' });
  const [wrongHostError] = await once(wrongHost, 'error');
  assert.match(wrongHostError.message, /403/);
  const next = async (socket: WebSocket) => JSON.parse((await once(socket, 'message'))[0].toString());
  function send(socket: WebSocket, message: object) { socket.send(JSON.stringify(message)); }
  const ambient = open({ Cookie: 'switchboard_session=' + createSession(owner.id) });
  await next(ambient);
  send(ambient, { type: 'call', operation: 'browse' });
  await once(ambient, 'close');
  assert.equal(calls, 0);

  async function login() {
    const socket = open();
    const { nonce } = await next(socket);
    send(socket, {
      type: 'login', username: owner.username, password,
      payload: owner.username,
      publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
      signature: proof(nonce, 'login', owner.username),
    });
    const signedIn = await next(socket);
    assert.equal(signedIn.type, 'signed_in');
    return { socket, nonce: signedIn.nonce as string };
  }
  const first = await login();
  const payload = JSON.stringify({ draft: 'fixture' });
  const call = (nonce: string) => ({ type: 'call', operation: 'browse', payload, signature: proof(nonce, 'browse', payload) });
  send(first.socket, call(first.nonce));
  assert.deepEqual((await next(first.socket)).result, { userId: owner.id, operation: 'browse', input: { draft: 'fixture' } });
  send(first.socket, call(first.nonce));
  await once(first.socket, 'close');
  assert.ok(activeSignal);
  assert.equal(activeSignal.aborted, true);
  assert.equal(calls, 1);

  const second = await login();
  send(second.socket, call(first.nonce));
  await once(second.socket, 'close');
  assert.equal(calls, 1);

  const third = await login();
  const fail = { type: 'call', operation: 'fail', payload, signature: proof(third.nonce, 'fail', payload) };
  send(third.socket, fail);
  const failure = await next(third.socket);
  assert.deepEqual(failure, { type: 'error', code: 'request_failed', nonce: failure.nonce });
  assert.equal(calls, 2);
  const backup = createUser('backup', 'admin');
  setPassword(backup.id, 'backup fixture');
  const thirdClosed = once(third.socket, 'close');
  updateUser(owner.id, { role: 'user' });
  updateUser(owner.id, { role: 'admin' });
  await thirdClosed;
  assert.equal(calls, 2);

  const fourth = await login();
  // Exercise an entitlement change that bypasses in-process access events.
  database.run('UPDATE users SET role = ? WHERE id = ?', 'user', owner.id);
  database.run('UPDATE users SET role = ? WHERE id = ?', 'admin', owner.id);
  const fourthClosed = once(fourth.socket, 'close');
  send(fourth.socket, call(fourth.nonce));
  await fourthClosed;
  assert.equal(calls, 2);

  const fifth = await login();
  send(fifth.socket, { type: 'call', operation: 'prepare', payload, signature: proof(fifth.nonce, 'prepare', payload) });
  await prepared;
  assert.ok(activeSignal);
  const aborted = once(activeSignal, 'abort');
  fifth.socket.close();
  await aborted;
  releaseCommit();
  await completed;
  assert.equal(commits, 0);

  const { dispatchOwnerConsole } = await import('../server/owner-console-dispatch.ts');
  const { plugins } = await import('../server/plugins/manager.ts');
  const { describeContract } = await import('../server/contracts/engine.ts');
  const { initKey, encrypt } = await import('../server/crypto.ts');
  initKey();
  const firstDraft = new AbortController();
  const otherDraft = new AbortController();
  const scope = (controller: AbortController, userId = owner.id) => ({
    userId, signal: controller.signal, assertActive() { assert.equal(controller.signal.aborted, false); },
  });
  let providerSignal: AbortSignal | undefined;
  plugins.services.set('owner-fixture', {
    pluginId: 'owner-fixture',
    service: {
      id: 'owner-fixture', name: 'Owner fixture', authMethods: [{
        id: 'folder', name: 'Folder', privateManagement: true,
        connect: () => { throw Error('Generic Connect called'); }, authorize() {},
        ownerFolderPicker: {
          async open({ signal }) { providerSignal = signal; return { location: 'native-root' }; },
          async browse({ location }) {
            if (location === 'native-root') return {
              name: 'Locations', children: [{ name: 'Files', location: 'native-child', selectable: true }],
              nextCursor: 'native-cursor',
            };
            return { name: 'Files', selection: 'native-selection', parent: 'native-root', children: [] };
          },
        },
      }],
    },
  });
  const primary = scope(firstDraft);
  const unrelated = scope(otherDraft, backup.id);
  const opened = await dispatchOwnerConsole(primary, 'openDraft', { serviceId: 'owner-fixture', methodId: 'folder' }) as {
    draftId: string; browseHandle: string; canSave: boolean;
  };
  assert.equal(opened.canSave, false);
  await assert.rejects(dispatchOwnerConsole(unrelated, 'browse', opened), /draft_expired/);
  await assert.rejects(dispatchOwnerConsole(primary, 'browse', { ...opened, browseHandle: 'native-root' }), /invalid_handle/);
  const page = await dispatchOwnerConsole(primary, 'browse', opened) as {
    name: string; selection?: string; children: { name: string; browseHandle: string; selectable: boolean }[]; nextCursor: string;
  };
  assert.equal(page.name, 'Locations');
  assert.equal(page.selection, undefined);
  assert.equal(page.children[0].selectable, true);
  assert.ok(!JSON.stringify(page).includes('native-'));
  const childRequest = { draftId: opened.draftId, browseHandle: page.children[0].browseHandle };
  await assert.rejects(dispatchOwnerConsole(primary, 'browse', { ...childRequest, cursor: page.nextCursor }), /invalid_handle/);
  const leaf = await dispatchOwnerConsole(primary, 'browse', childRequest) as { name: string; selection: string };
  assert.equal(leaf.name, 'Files');
  assert.ok(leaf.selection);
  assert.notEqual(leaf.selection, 'native-selection');
  assert.deepEqual(await dispatchOwnerConsole(primary, 'cancelDraft', { draftId: opened.draftId }), { cancelled: true });
  assert.equal(providerSignal?.aborted, true);
  await dispatchOwnerConsole(primary, 'openDraft', { serviceId: 'owner-fixture', methodId: 'folder' });
  firstDraft.abort();
  assert.equal(providerSignal?.aborted, true);

  const stamp = Date.now();
  database.run(`INSERT INTO connections(id,user_id,service_id,method_id,name,private_management,
    config_enc,credentials_enc,created_at,updated_at) VALUES(?,?,'owner-fixture','folder','private-test',1,?,?,?,?)`,
    'private-test', owner.id, encrypt({}), encrypt({}), stamp, stamp);
  await assert.rejects(describeContract({ user: owner, principal: 'fixture', check() {} }, 'private-test', otherDraft.signal),
    /operation_not_available/);

});
