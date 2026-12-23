import { approveFixtures } from './support/approve-fixtures.ts';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-websocket-'));
const previewRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-websocket-preview-'));
process.env.SWITCHBOARD_DATA_DIR = dir;
process.env.SWITCHBOARD_ACTIVITY_PREVIEW_ROOT = previewRoot;
process.env.SWITCHBOARD_ACTIVITY_PREVIEW_RESTORE_SAFE = '1';
process.env.SWITCHBOARD_ACTIVITY_PREVIEW_INSTANCE = 'websocket-test';
process.env.SWITCHBOARD_ACTIVITY_PREVIEW_EPOCH = 'websocket-test';
process.env.SWITCHBOARD_MCP_TASKS = '1';
process.env.SWITCHBOARD_WATCH_PLUGINS = 'false';
process.env.SWITCHBOARD_PUBLIC_URL = 'http://switchboard.example';
const database = await import('../server/db.ts');
const { initDb, one, all, run } = database;
const { initKey } = await import('../server/crypto.ts');
const { plugins } = await import('../server/plugins/manager.ts');
const { startConnect, saveCredentials, markError } = await import('../server/connections.ts');
const { createUser, createToken, updateToken, deleteToken, createSession, deleteSession } = await import('../server/users.ts');
const { api } = await import('../server/routes/connections.ts');
const { startMcpTasks, stopMcpTasks } = await import('../server/mcp-tasks.ts');
const { mcp } = await import('../server/mcp.ts');
const { HttpError } = await import('../server/http.ts');
const { connectionChanged } = await import('../server/connection-events.ts');
const { attachWebSocketProxy } = await import('../server/websocket-proxy.ts');
const { stopWebSockets } = await import('../server/websocket-transport.ts');
const { executeWebSocket, stopWebSocketSubscriptions } = await import('../server/websocket.ts');
const { validateWebSocketCapability } = await import('../server/websocket-schema.ts');
const output = await import('../server/activity-output.ts');
const { openPreviewStore } = await import('../shared/activity-preview-store.ts');
const { config } = await import('../server/config.ts');
openPreviewStore(previewRoot, [dir, config.root], 'websocket-test');
config.previewStoreId = JSON.parse(fs.readFileSync(path.join(previewRoot, 'store.json'), 'utf8')).storeId;
initKey(); initDb(); startMcpTasks();
output.initOutputStore();
const user = createUser('owner', 'admin');
const other = createUser('other', 'user');
const full = createToken(user.id, 'full', null);
const app = new Hono();
app.onError((e, c) => c.json({ error: e.message }, e instanceof HttpError ? e.status as any : 500));
app.route('/api', api); app.route('/mcp', mcp);
const downstream = http.createServer(getRequestListener(app.fetch));
const stopProxy = attachWebSocketProxy(downstream);
let proxyBase = '';
const upstream = http.createServer();
const wss = new WebSocketServer({ noServer: true });
let base = '';
let opened = 0;
let mutations = 0;
let stopped = 0;
let latestWatch: { socket: WebSocket; id: number } | undefined;
upstream.on('upgrade', (req, socket, head) => {
  if (req.url?.includes('header') && req.headers.authorization !== 'Bearer upstream-secret') { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return; }
  wss.handleUpgrade(req, socket, head, ws => {
    opened++;
    let authenticated = !req.url?.includes('message');
    if (!authenticated) ws.send(JSON.stringify({ type: 'auth_required' }));
    ws.on('message', raw => {
      const msg = JSON.parse(String(raw));
      if (!authenticated) {
        authenticated = msg.access_token === 'upstream-secret';
        ws.send(JSON.stringify({ type: authenticated ? 'auth_ok' : 'auth_invalid' }));
        if (!authenticated) ws.close();
        return;
      }
      if (msg.type === 'wait_task' && msg.value === 'disconnect') { ws.close(); return; }
      if (msg.type === 'wait_task' && msg.value === 'hold') { mutations++; return; }
      if (msg.type === 'wait') { mutations++; return; }
      if (msg.type === 'stop') stopped++;
      ws.send(JSON.stringify({ id: msg.id, type: 'result', result: { value: msg.value ?? 'ok', ...(msg.value?.startsWith('capture:') ? { password: 'synthetic-password' } : {}) } }));
      if (msg.type === 'watch') {
        latestWatch = { socket: ws, id: msg.id };
        let i = 0;
        const send = () => {
          for (let count = 0; count < 50 && i < (msg.count ?? 1); count++, i++) {
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id: msg.id, type: 'event', event: { value: msg.payload === 'oversized' ? 'x'.repeat(256 * 1024) : msg.payload ?? String(i), ...(msg.payload?.startsWith('capture:') ? { password: 'synthetic-password' } : {}) } }));
          }
          // Deliberately take longer than the old 150ms assertion window for overflow.
          if (i < (msg.count ?? 1) && ws.readyState === WebSocket.OPEN) setTimeout(send, 10);
        };
        send();
      }
    });
  });
});
before(async () => {
  fs.mkdirSync(path.join(dir, 'plugins'), { recursive: true });
  fs.cpSync(path.join(import.meta.dirname, 'fixtures/websocket-plugin'), path.join(dir, 'plugins/websocket-test'), { recursive: true });
  await approveFixtures();
  await plugins.start();
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  await new Promise<void>(resolve => downstream.listen(0, '127.0.0.1', resolve));
  proxyBase = `ws://127.0.0.1:${(downstream.address() as AddressInfo).port}`;
});
after(async () => { stopMcpTasks(); stopProxy(); downstream.close(); stopWebSocketSubscriptions(); stopWebSockets(); for (const ws of wss.clients) ws.terminate(); wss.close(); upstream.close(); await plugins.stop(); database.db.close(); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(previewRoot, { recursive: true, force: true }); });
async function connect(method = 'message', token = 'upstream-secret') {
  const result = await startConnect(user, { service: 'websocket-test', method, config: { endpoint: base, token } });
  if (result.status !== 'connected') throw new Error('Expected connection');
  return result.connection;
}
async function request(route: string, body?: unknown, secret = full.secret, method?: string) {
  const response = await app.request(`/api${route}`, { method: method ?? (body === undefined ? 'GET' : 'POST'), headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, data: await response.json() as any };
}
const root = (id: string) => `/connections/${id}/websocket`;

async function eventually<T>(condition: () => T | Promise<T>, message: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const result = await condition();
    if (result) return result as NonNullable<T>;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out waiting for ${message}`);
}

test('real WebSockets: discovery, message/header authentication, refresh, reuse and schema validation', async () => {
  for (const method of ['message', 'header']) {
    const conn = await connect(method, 'expired');
    assert.equal(conn.hasWebSocket, true); assert.equal(conn.config.token, undefined);
    const endpoint = root(conn.id);
    const found = await request(`${endpoint}/operations?query=echo&limit=1`);
    assert.equal(found.data.operations[0].id, 'echo/value');
    assert.equal((await request(`${endpoint}/operations/${encodeURIComponent('echo/value')}`)).data.operation.mode, 'command');
    const before = opened;
    assert.equal((await request(`${endpoint}/call`, { operationId: 'echo/value', arguments: { value: method } })).data.result.value, method);
    assert.equal((await request(`${endpoint}/call`, { operationId: 'echo/value', arguments: { value: 'again' } })).data.result.value, 'again');
    assert.equal(opened - before, method === 'message' ? 2 : 1);
    assert.equal((await request(`${endpoint}/call`, { operationId: 'echo/value', arguments: { value: 3 } })).status, 400);
    assert.equal((await request(`${endpoint}/call`, { operationId: 'bad', arguments: {} })).status, 502);
    assert.equal((await request(`${endpoint}/call`, { operationId: 'watch', arguments: {} })).status, 400);
  }
});
test('scoped tokens, caller isolation, same-origin cookies and MCP token audiences', async () => {
  const conn = await connect(); const denied = createToken(user.id, 'denied', []);
  assert.equal((await request(`${root(conn.id)}/call`, { operationId: 'echo/value', arguments: { value: 'x' } }, denied.secret)).status, 403);
  assert.equal((await request(`${root(conn.id)}/operations`, undefined, createToken(other.id, 'other', null).secret)).status, 404);
  const audience = createToken(user.id, 'mcp', [conn.id], null, { audience: 'mcp' });
  assert.equal((await request(`${root(conn.id)}/operations`, undefined, audience.secret)).status, 401);
  const before = opened;
  for (const secret of [full.secret, createToken(user.id, 'separate', [conn.id]).secret]) assert.equal((await request(`${root(conn.id)}/call`, { operationId: 'echo/value', arguments: { value: 'x' } }, secret)).status, 200);
  assert.equal(opened - before, 2);
  const cookie = `switchboard_session=${createSession(user.id)}`;
  const response = await app.request(`/api${root(conn.id)}/call`, { method: 'POST', headers: { cookie, origin: 'https://other.example', 'content-type': 'application/json' }, body: JSON.stringify({ operationId: 'echo/value', arguments: { value: 'x' } }) });
  assert.equal(response.status, 403);
});
test('subscriptions acknowledge, replay cursors, long poll, stop and retain terminal events', async () => {
  const conn = await connect(); const endpoint = root(conn.id);
  const created = await request(`${endpoint}/subscriptions`, { operationId: 'watch', arguments: { count: 4 } });
  assert.equal(created.status, 200); const id = created.data.id;
  const first = await request(`${endpoint}/subscriptions/${id}/read`, { limit: 2, waitMs: 1000 });
  assert.ok(first.data.events.length > 0 && first.data.events.length <= 2); assert.equal(first.data.nextCursor, first.data.events.length);
  const replay = await request(`${endpoint}/subscriptions/${id}/read`, { limit: first.data.events.length }); assert.deepEqual(replay.data.events, first.data.events);
  let cursor = first.data.nextCursor;
  while (cursor < 4) { const next = await request(`${endpoint}/subscriptions/${id}/read`, { cursor, waitMs: 1000 }); assert.ok(next.data.events.length); cursor = next.data.nextCursor; }
  assert.equal((await request(`${endpoint}/subscriptions/${id}/read`, {}, createToken(user.id, 'wrong-handle', [conn.id]).secret)).status, 404);
  assert.equal((await request(`${endpoint}/subscriptions/${id}/read`, { cursor: 100 })).status, 400);
  const prior = stopped; const ended = await request(`${endpoint}/subscriptions/${id}`, undefined, full.secret, 'DELETE'); assert.equal(ended.data.status, 'stopped');
  await eventually(() => stopped === prior + 1, 'upstream unsubscribe acknowledgement');
  assert.equal((await request(`${endpoint}/subscriptions/${id}/read`, {})).data.events.length, 4);
  assert.equal((await request(`${endpoint}/subscriptions/${id}`, undefined, full.secret, 'DELETE')).status, 200);
});
test('bounded buffers report overflow, oversized events stop collection, and revocation removes handles', async () => {
  const conn = await connect(); const endpoint = root(conn.id);
  const created = await request(`${endpoint}/subscriptions`, { operationId: 'watch', arguments: { count: 1100 } });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const page = await eventually(async () => {
    const result = await request(`${endpoint}/subscriptions/${created.data.id}/read`, {});
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(result.data.status, 'active', JSON.stringify(result.data));
    return result.data.gap?.to >= 100 ? result : undefined;
  }, 'all 1,100 events to reach the bounded buffer');
  assert.ok(page.data.gap.to >= 100); assert.equal(page.data.events.length, 100);
  const large = await request(`${endpoint}/subscriptions`, { operationId: 'watch', arguments: { payload: 'x'.repeat(256 * 1024) } });
  assert.equal(large.status, 413);
  const oversized = await request(`${endpoint}/subscriptions`, { operationId: 'watch', arguments: { count: 0 } });
  assert.equal(oversized.status, 200, JSON.stringify(oversized.data));
  assert.ok(latestWatch);
  latestWatch.socket.send(JSON.stringify({ id: latestWatch.id, type: 'event', event: { value: 'x'.repeat(256 * 1024) } }));
  await eventually(async () => {
    const result = await request(`${endpoint}/subscriptions/${oversized.data.id}/read`, {});
    assert.equal(result.status, 200, JSON.stringify(result.data));
    return result.data.status === 'interrupted';
  }, 'oversized event to interrupt collection');
  const restricted = createToken(user.id, 'revocable', [conn.id]);
  const lease = await request(`${endpoint}/subscriptions`, { operationId: 'watch', arguments: { count: 0 } }, restricted.secret);
  updateToken(user.id, restricted.token.id, { connectionIds: [] });
  updateToken(user.id, restricted.token.id, { connectionIds: [conn.id] });
  assert.equal((await request(`${endpoint}/subscriptions/${lease.data.id}/read`, {}, restricted.secret)).status, 404);
  const lease2 = await request(`${endpoint}/subscriptions`, { operationId: 'watch' }, restricted.secret);
  deleteToken(user.id, restricted.token.id); assert.equal((await request(`${endpoint}/subscriptions/${lease2.data.id}/read`, {}, restricted.secret)).status, 401);
});
test('client role removal terminates the active subscription even if access is restored', async () => {
  const { saveClientRole } = await import('../server/client-roles.ts');
  const conn = await connect();
  const role = saveClientRole(user.id, { name: 'Watch', connectionIds: [conn.id] });
  const { secret } = createToken(user.id, 'watcher', [], null, { roleId: role.id });
  const endpoint = root(conn.id);
  const lease = await request(`${endpoint}/subscriptions`, { operationId: 'watch', arguments: { count: 0 } }, secret);
  assert.equal(lease.status, 200);
  saveClientRole(user.id, { name: role.name, connectionIds: [] }, role.id);
  saveClientRole(user.id, role, role.id);
  assert.equal((await request(`${endpoint}/subscriptions/${lease.data.id}/read`, {}, secret)).status, 404);
});

test('credential replacement and connection changes stop sessions and preserve buffered events', async () => {
  const conn = await connect(); const endpoint = root(conn.id);
  const lease = await request(`${endpoint}/subscriptions`, { operationId: 'watch', arguments: { count: 2 } });
  await eventually(async () => {
    const result = await request(`${endpoint}/subscriptions/${lease.data.id}/read`, { waitMs: 1000 });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    return result.data.events.length === 2;
  }, 'both events before replacing credentials');
  saveCredentials(conn.id, { token: 'upstream-secret' });
  const page = await request(`${endpoint}/subscriptions/${lease.data.id}/read`, {});
  assert.equal(page.data.status, 'interrupted'); assert.equal(page.data.events.length, 2);
  const second = await request(`${endpoint}/subscriptions`, { operationId: 'watch', arguments: { count: 0 } });
  connectionChanged(conn.id); assert.equal((await request(`${endpoint}/subscriptions/${second.data.id}/read`, {})).data.status, 'interrupted');
});
test('cancelled commands are sent once, close their session, and release resources', async () => {
  const conn = await connect(); const controller = new AbortController();
  const before = mutations;
  const pending = app.request(`/api${root(conn.id)}/call`, { method: 'POST', headers: { authorization: `Bearer ${full.secret}`, 'content-type': 'application/json' }, body: JSON.stringify({ operationId: 'wait', arguments: {} }), signal: controller.signal });
  try { await eventually(() => mutations > before, 'command to reach upstream'); }
  finally { controller.abort(); }
  assert.equal((await pending).status, 499); assert.equal(mutations, before + 1);
  assert.equal((await request(`${root(conn.id)}/call`, { operationId: 'echo/value', arguments: { value: 'after' } })).status, 200);
});
test('saved WebSocket commands validate and run; audit records redact arguments and omit results', async () => {
  const conn = await connect();
  const saved = await request('/calls', { name: 'echo command', connectionId: conn.id, kind: 'websocket', websocketRequest: { operationId: 'echo/value', arguments: { value: 'result-only', access_token: 'argument-secret' } } });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  assert.equal((await request(`/calls/${saved.data.id}/run`, { arguments: { value: 'overridden' } })).data.result.value, 'overridden');
  assert.equal((await request('/calls', { name: 'invalid', connectionId: conn.id, kind: 'websocket', websocketRequest: { operationId: 'watch', arguments: {} } })).status, 400);
  const rows = all('SELECT * FROM audit_log WHERE method = ?', 'WS');
  assert.ok(rows.length); assert.ok(!JSON.stringify(rows).includes('upstream-secret')); assert.ok(!JSON.stringify(rows).includes('argument-secret'));
  assert.ok(rows.some(r => r.ws_operation === 'call' && r.ws_target === 'echo/value' && r.ws_outcome === 'success'));
  assert.equal((await request('/audit?q=echo')).status, 200);
  assert.equal(one('SELECT kind FROM saved_calls WHERE id = ?', saved.data.id).kind, 'websocket');
});

test('local WebSocket output previews redact credentials and exclude metadata, failures and peers', async () => {
  const conn = await connect('message', 'expired');
  const endpoint = root(conn.id);
  const command = await request(`${endpoint}/call`, { operationId: 'echo/value', arguments: { value: 'capture:expired upstream-secret' } });
  assert.equal(command.status, 200);
  assert.deepEqual(command.data.result, { value: 'capture:expired upstream-secret', password: 'synthetic-password' });
  const preview = output.readOutput(user.id, command.data.auditId, true).preview as any;
  assert.ok(!JSON.stringify(preview).includes('expired'));
  assert.ok(!JSON.stringify(preview).includes('upstream-secret'));
  assert.equal(preview.password, '••••••••');

  const created = await request(`${endpoint}/subscriptions`, { operationId: 'watch', arguments: { count: 1, payload: 'capture:upstream-secret' } });
  assert.equal(output.readOutput(user.id, created.data.auditId, true).state, 'omitted');
  const page = await eventually(async () => {
    const response = await request(`${endpoint}/subscriptions/${created.data.id}/read`, { waitMs: 1000 });
    return response.data.events.length ? response : undefined;
  }, 'captured event');
  assert.equal(page.data.events[0].value.value, 'capture:upstream-secret');
  saveCredentials(conn.id, { token: 'new-credential' });
  const replay = await request(`${endpoint}/subscriptions/${created.data.id}/read`, {});
  const eventPreview = output.readOutput(user.id, replay.data.auditId, true).preview as any;
  assert.equal(eventPreview.events[0].value.password, '••••••••');
  assert.ok(!JSON.stringify(eventPreview).includes('upstream-secret'));
  assert.equal(output.readOutput(user.id, page.data.auditId, true).state, 'retained');
  const empty = await request(`${endpoint}/subscriptions/${created.data.id}/read`, { cursor: replay.data.nextCursor });
  assert.equal(output.readOutput(user.id, empty.data.auditId, true).state, 'omitted');
  const stopped = await request(`${endpoint}/subscriptions/${created.data.id}`, undefined, full.secret, 'DELETE');
  assert.equal(output.readOutput(user.id, stopped.data.auditId, true).state, 'omitted');

  for (const route of ['/operations', '/subscriptions']) {
    const metadata = await request(`${endpoint}${route}`);
    assert.equal(output.readOutput(user.id, metadata.data.auditId, true).state, 'omitted');
  }
  const before = one('SELECT max(id) AS id FROM audit_log').id;
  assert.equal((await request(`${endpoint}/call`, { operationId: 'bad', arguments: {} })).status, 502);
  const failed = one('SELECT id FROM audit_log WHERE id > ? AND ws_operation = ? ORDER BY id DESC', before, 'call');
  assert.equal(output.readOutput(user.id, failed.id, true).state, 'omitted');

  const caller = { source: 'mcp' as const, tokenId: null, tokenName: null, ip: null, userAgent: null, peerId: 'peer' };
  const access = { user, principal: 'peer-test', peerId: 'peer', check() {} };
  const remoteResult = await executeWebSocket(access, conn.id, { action: 'call', operationId: 'echo/value', arguments: { value: 'capture:upstream-secret' } }, undefined, caller);
  assert.equal(output.readOutput(user.id, remoteResult.auditId, true).state, 'omitted');

  const localCaller = { ...caller, peerId: undefined };
  const localAccess = { ...access, peerId: undefined };
  const localSub = await executeWebSocket(localAccess, conn.id, { action: 'subscribe', operationId: 'watch', arguments: { count: 1 } }, undefined, localCaller);
  await eventually(async () => {
    const result = await executeWebSocket(localAccess, conn.id, { action: 'read', subscriptionId: localSub.id, waitMs: 1000 }, undefined, localCaller);
    return result.events.length > 0;
  }, 'local peer-exclusion event');
  const { createPeer } = await import('../server/peers.ts');
  const peer = createPeer('Synthetic preview peer', user.id).peer;
  run('UPDATE connections SET peer_id = ?, remote_connection_id = ? WHERE id = ?', peer.id, 'remote', conn.id);
  try {
    const relayed = await executeWebSocket(localAccess, conn.id, { action: 'read', subscriptionId: localSub.id }, undefined, localCaller);
    assert.equal(output.readOutput(user.id, relayed.auditId, true).state, 'omitted');
  } finally {
    run('UPDATE connections SET peer_id = NULL, remote_connection_id = NULL WHERE id = ?', conn.id);
  }
  const controller = new AbortController(); controller.abort();
  const prior = one('SELECT max(id) AS id FROM audit_log').id;
  await assert.rejects(executeWebSocket(localAccess, conn.id, { action: 'call', operationId: 'echo/value', arguments: { value: 'cancelled' } }, controller.signal, localCaller));
  const cancelled = one('SELECT id FROM audit_log WHERE id > ? ORDER BY id DESC', prior);
  assert.equal(output.readOutput(user.id, cancelled.id, true).state, 'omitted');
  stopWebSocketSubscriptions();
});

test('MCP clients discover operations, execute structured results, and manage subscriptions on modern and legacy protocols', async () => {
  const conn = await connect();
  for (const version of ['2026-07-28', '2025-11-25']) {
    const secret = createToken(user.id, version, [conn.id], null, { audience: 'mcp' }).secret;
    const client = new Client({ name: 'ws-test', version: '1' }, { versionNegotiation: { mode: version === '2026-07-28' ? { pin: version } : 'legacy' } });
    const transport = new StreamableHTTPClientTransport(new URL('http://switchboard.example/mcp'), { requestInit: { headers: { authorization: `Bearer ${secret}` } }, fetch: async (url, init) => app.request(String(url), init as any) });
    await client.connect(transport);
    assert.equal(client.getProtocolEra(), version === '2026-07-28' ? 'modern' : 'legacy');
    const listing = await client.listTools(); assert.ok(listing.tools.some(t => t.name === 'call_websocket_operation'));
    const result = await client.callTool({ name: 'call_websocket_operation', arguments: { connection: conn.id, operationId: 'echo/value', arguments: { value: version } } });
    assert.equal((result.structuredContent as any).result.value, version);
    const sub = await client.callTool({ name: 'subscribe_websocket', arguments: { connection: conn.id, operationId: 'watch', arguments: { count: 1 } } });
    const id = (sub.structuredContent as any).id;
    const page = await client.callTool({ name: 'read_websocket_events', arguments: { connection: conn.id, subscriptionId: id, waitMs: 1000 } });
    assert.equal((page.structuredContent as any).events.length, 1);
    assert.equal((await client.callTool({ name: 'unsubscribe_websocket', arguments: { connection: conn.id, subscriptionId: id } })).isError, undefined);
    await client.close();
  }
});
test('schema registration rejects duplicate ids and unresolved external references', () => {
  const capability = plugins.service('websocket-test')!.websocket!;
  assert.throws(() => validateWebSocketCapability({ ...capability, operations: [capability.operations[0], capability.operations[0]] }));
  assert.throws(() => validateWebSocketCapability({ ...capability, operations: [{ ...capability.operations[0], inputSchema: { type: 'object', properties: { value: { $ref: 'https://outside.example/schema' } } } }] }));
});

test('lease expiry, retention, principal quotas and session logout release subscriptions', async t => {
  const conn = await connect(); const endpoint = root(conn.id);
  const caller = createToken(user.id, 'quota', [conn.id]);
  const handles: string[] = [];
  for (let i = 0; i < 8; i++) {
    const result = await request(`${endpoint}/subscriptions`, { operationId: 'watch', arguments: { count: 0 } }, caller.secret);
    assert.equal(result.status, 200, JSON.stringify(result.data)); handles.push(result.data.id);
  }
  assert.equal((await request(`${endpoint}/subscriptions`, { operationId: 'watch' }, caller.secret)).status, 429);
  const now = Date.now(); t.mock.timers.enable({ apis: ['Date'], now });
  try {
    t.mock.timers.setTime(now + 300001);
    const expired = await request(`${endpoint}/subscriptions/${handles[0]}/read`, {}, caller.secret); assert.equal(expired.data.status, 'expired');
    t.mock.timers.setTime(now + 600002);
    assert.equal((await request(`${endpoint}/subscriptions/${handles[0]}/read`, {}, caller.secret)).status, 404);
  } finally { t.mock.timers.reset(); }
  deleteToken(user.id, caller.token.id);
  const session = createSession(user.id);
  const cookieRequest = (path: string, body: unknown) => app.request(`/api${path}`, { method: 'POST', headers: { cookie: `switchboard_session=${session}`, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const response = await cookieRequest(`${endpoint}/subscriptions`, { operationId: 'watch', arguments: { count: 0 } }); assert.equal(response.status, 200);
  const handle = (await response.json() as any).id;
  deleteSession(session); assert.equal((await cookieRequest(`${endpoint}/subscriptions/${handle}/read`, {})).status, 401);
});

test('endpoints and post-authorization host changes are checked before sending credentials', async () => {
  const conn = await connect(); const service = plugins.service('websocket-test')!;
  const endpoint = service.websocket!.endpoint;
  const authorize = service.authMethods.find(m => m.id === 'message')!.authorize;
  const before = opened;
  try {
    service.websocket!.endpoint = 'wss://forbidden.example/socket';
    assert.equal((await request(`${root(conn.id)}/call`, { operationId: 'echo/value', arguments: { value: 'x' } })).status, 400);
    service.websocket!.endpoint = endpoint;
    service.authMethods.find(m => m.id === 'message')!.authorize = req => { req.url = new URL('https://forbidden.example/socket'); };
    assert.equal((await request(`${root(conn.id)}/call`, { operationId: 'echo/value', arguments: { value: 'x' } })).status, 400);
    assert.equal(opened, before);
  } finally { service.websocket!.endpoint = endpoint; service.authMethods.find(m => m.id === 'message')!.authorize = authorize; }
});


test('plugin REST bindings execute server-side WebSocket commands and publish their reference', async () => {
  const conn = await connect();
  const endpoint = `/connections/${conn.id}/plugin`;
  const before = opened;
  assert.deepEqual((await request(`${endpoint}/echo?value=from-rest`)).data, { value: 'from-rest' });
  assert.equal(opened, before + 1);
  assert.equal((await request(`${endpoint}/echo?value=again`)).status, 200);
  assert.equal(opened, before + 1);
  assert.equal((await request(`${endpoint}/echo`)).status, 400);
  assert.equal((await request(`${endpoint}/echo`, { value: 'x' })).status, 404);
  assert.equal((await request(`${endpoint}/bad`, {}, full.secret, 'PUT')).status, 502);
  const reference = await request(`${endpoint}/openapi.json`);
  assert.equal(reference.data.paths['/echo'].get.operationId, 'echo/value');
  assert.equal(reference.data.paths['/bad'].put.operationId, 'bad');
  assert.equal((await request(`${endpoint}/echo?value=x`, undefined, createToken(user.id, 'denied-rest', []).secret)).status, 403);
});

const proxyClient = async (id: string, headers: Record<string, string>) => {
  const ws = new WebSocket(`${proxyBase}/api${root(id)}/proxy`, { headers });
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return ws;
};
const frame = (ws: WebSocket) => new Promise<any>((resolve, reject) => {
  ws.once('message', value => resolve(JSON.parse(String(value))));
  ws.once('error', reject);
});

test('raw relay authenticates, preserves native frames, and isolates sockets from managed calls', async () => {
  const conn = await connect('message', 'expired');
  const first = await proxyClient(conn.id, { authorization: `Bearer ${full.secret}` });
  const second = await proxyClient(conn.id, { authorization: `Bearer ${full.secret}` });
  try {
    const a = frame(first); const b = frame(second);
    first.send(JSON.stringify({ id: 42, type: 'unregistered-provider-command', value: 'one' }));
    second.send(JSON.stringify({ id: 42, type: 'unregistered-provider-command', value: 'two' }));
    assert.deepEqual(await a, { id: 42, type: 'result', result: { value: 'one' } });
    assert.deepEqual(await b, { id: 42, type: 'result', result: { value: 'two' } });
    const managed = await request(`${root(conn.id)}/call`, { operationId: 'echo/value', arguments: { value: 'managed' } });
    assert.equal(managed.data.result.value, 'managed');
    first.close();
    const next = frame(second); second.send(JSON.stringify({ id: 43, type: 'anything', value: 'still-open' }));
    assert.equal((await next).result.value, 'still-open');
  } finally { first.terminate(); second.terminate(); }
});

test('raw proxy enforces scoped tokens and same-origin browser cookies, and closes on revocation', async () => {
  const conn = await connect();
  await assert.rejects(proxyClient(conn.id, { authorization: `Bearer ${createToken(user.id, 'denied-proxy', []).secret}` }), /403/);
  await assert.rejects(proxyClient(conn.id, {}), /401/);
  const cookie = `switchboard_session=${createSession(user.id)}`;
  await assert.rejects(proxyClient(conn.id, { cookie, origin: 'https://other.example' }), /403/);
  const browser = await proxyClient(conn.id, { cookie, origin: 'http://switchboard.example' }); browser.terminate();
  const token = createToken(user.id, 'revoke-proxy', [conn.id]);
  const client = await proxyClient(conn.id, { authorization: `Bearer ${token.secret}` });
  const closed = new Promise<void>(resolve => client.once('close', () => resolve()));
  deleteToken(user.id, token.token.id);
  await closed;
});

test('REST binding validation rejects writes exposed as GET, duplicates, and subscriptions', () => {
  const capability = plugins.service('websocket-test')!.websocket!;
  const base = capability.operations.find(op => op.id === 'echo/value')!;
  assert.throws(() => validateWebSocketCapability({ ...capability, operations: [{ ...base, readOnlyHint: false }] }), /REST binding/);
  assert.throws(() => validateWebSocketCapability({ ...capability, operations: [base, { ...base, id: 'duplicate' }] }), /REST binding/);
  assert.throws(() => validateWebSocketCapability({ ...capability, operations: [{ ...base, mode: 'subscription' }] }), /REST binding/);
});

test('metadata lookup works through a real HTTP edge that rejects encoded path slashes', async () => {
  const conn = await connect();
  const listener = getRequestListener(app.fetch);
  const edge = http.createServer((request, response) => {
    if (/%2f/i.test(request.url ?? '')) { response.writeHead(400); response.end(); return; }
    listener(request, response);
  });
  await new Promise<void>(resolve => edge.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(edge.address() as AddressInfo).port}/api${root(conn.id)}/operations`;
  try {
    const legacy = await fetch(`${url}/echo%2Fvalue`, { headers: { authorization: `Bearer ${full.secret}` } });
    assert.equal(legacy.status, 400);
    for (const operationId of ['echo/value', 'watch']) {
      const response = await fetch(`${url}/get`, { method: 'POST', headers: { authorization: `Bearer ${full.secret}`, 'content-type': 'application/json' }, body: JSON.stringify({ operationId }) });
      assert.equal(response.status, 200);
      assert.equal((await response.json() as any).operation.id, operationId);
    }
    assert.equal((await request(`${root(conn.id)}/operations/get`, {})).status, 400);
    assert.equal((await request(`${root(conn.id)}/operations/get`, { operationId: 'not-found' })).status, 404);
    const limited = createToken(user.id, 'metadata limited', []);
    assert.equal((await request(`${root(conn.id)}/operations/get`, { operationId: 'echo/value' }, limited.secret)).status, 403);
    const session = createSession(user.id);
    const cookie = `switchboard_session=${session}`;
    const body = JSON.stringify({ operationId: 'echo/value' });
    const safe = await app.request(`/api${root(conn.id)}/operations/get`, { method: 'POST', headers: { cookie, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }, body });
    assert.equal(safe.status, 200);
    const crossSite = await app.request(`/api${root(conn.id)}/operations/get`, { method: 'POST', headers: { cookie, origin: 'https://other.example', 'content-type': 'application/json' }, body });
    assert.equal(crossSite.status, 403);
    deleteSession(session);
  } finally { await new Promise<void>(resolve => edge.close(() => resolve())); }
});

test('peer summaries and per-cell sharing remain scoped to the connection owner', async () => {
  const { createPeer } = await import('../server/peers.ts');
  const peer = createPeer('Summary peer', user.id).peer;
  const conn = await connect();
  const endpoint = `/connections/${conn.id}/shares/${peer.id}`;
  assert.equal((await request(endpoint, { shared: true }, full.secret, 'PUT')).status, 200);
  const mine = (await request('/peers')).data.find((p: any) => p.id === peer.id);
  assert.equal(mine.sharedConnections, 1);
  assert.equal(mine.receivedConnections, 0);
  assert.equal(mine.lastSeenAt, null);
  run('UPDATE peers SET catalog_json = ? WHERE id = ?', JSON.stringify({ connections: [{ id: 'remote-demo', name: 'Remote demo', serviceId: 'websocket-test', serviceName: 'WebSocket test', kind: 'http', hasOpenapi: false, status: 'ok', route: ['remote-preview'] }] }), peer.id);
  assert.equal((await request('/peers')).data.find((p: any) => p.id === peer.id).receivedConnections, 1, 'offline peers retain authorized received counts');
  assert.equal((await request('/peers')).data.find((p: any) => p.id === peer.id).state, 'offline');

  for (const key of ['token', 'token_enc', 'token_hash', 'userIds', 'ownerUserId', 'connections']) assert.equal(mine[key], undefined);
  const otherToken = createToken(other.id, 'summary member', null);
  assert.equal((await request('/peers', undefined, otherToken.secret)).data.find((p: any) => p.id === peer.id).sharedConnections, 0);
  assert.equal((await request(endpoint, { shared: false }, otherToken.secret, 'PUT')).status, 404);
  assert.equal((await request(endpoint, { shared: false }, full.secret, 'PUT')).status, 200);
  assert.equal((await request('/peers')).data.find((p: any) => p.id === peer.id).sharedConnections, 0);
});

test('WebSocket authentication and reused-session successes clear stale errors',async()=>{
 const conn=await connect();markError(conn.id,'Old WebSocket error');const endpoint=root(conn.id);
 assert.equal((await request(`${endpoint}/call`,{operationId:'echo/value',arguments:{value:'recovered'}})).status,200);
 assert.equal(one('SELECT status FROM connections WHERE id=?',conn.id).status,'ok');
 const before=opened;markError(conn.id,'Another stale error');
 assert.equal((await request(`${endpoint}/call`,{operationId:'echo/value',arguments:{value:'still-working'}})).status,200);
 assert.equal(opened,before);assert.deepEqual({...one<{status:string;status_message:string|null}>('SELECT status,status_message FROM connections WHERE id=?',conn.id)},{status:'ok',status_message:null});
});

test('MCP tasks over HTTP are durable, scoped, bounded and independent of pooled subscriptions', async () => {
  const conn = await connect();
  const owner = createToken(user.id, 'task owner', [conn.id]);
  const sibling = createToken(user.id, 'sibling', [conn.id]);
  const outsider = createToken(other.id, 'outsider', null);
  const endpoint = proxyBase.replace('ws:', 'http:') + '/mcp';
  const extension = 'io.modelcontextprotocol/tasks';
  const versionKey = 'io.modelcontextprotocol/protocolVersion';
  const capKey = 'io.modelcontextprotocol/clientCapabilities';
  const modernVersion = '2026-07-28';
  async function rpc(method: string, params: Record<string, unknown> = {}, options: {
    secret?: string; capability?: boolean; name?: string; version?: string; methodHeader?: string;
  } = {}) {
    const version = options.version ?? modernVersion;
    const meta = {
      ...(version === modernVersion ? { [versionKey]: version } : {}),
      ...(options.capability === false ? {} : { [capKey]: { extensions: { [extension]: {} } } }),
    };
    const headers: Record<string, string> = {
      authorization: `Bearer ${options.secret ?? owner.secret}`, 'content-type': 'application/json',
      'Mcp-Protocol-Version': version, 'Mcp-Method': options.methodHeader ?? method,
    };
    const name = options.name ?? params.taskId ?? params.name;
    if (typeof name === 'string' && name) headers['Mcp-Name'] = name;
    const response = await fetch(endpoint, { method: 'POST', headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: meta } }),
    });
    return await response.json() as any;
  }
  const input = (value: string, operationId = 'wait_task') => ({
    name: 'call_websocket_operation', arguments: { connection: conn.id, operationId, arguments: { value } },
  });
  const create = async (value: string) => {
    const { result } = await rpc('tools/call', input(value));
    assert.equal(result.resultType, 'task', JSON.stringify(result));
    assert.equal(result.status, 'working');
    assert.equal(result.ttlMs, 900_000);
    return { taskId: result.taskId };
  };

  assert.deepEqual((await rpc('server/discover')).result.capabilities.extensions, { [extension]: {} });
  for (const version of ['2025-11-25', '2025-06-18', '2025-03-26']) {
    assert.equal((await rpc('initialize', { protocolVersion: version }, { version })).result.capabilities.extensions, undefined);
    const legacy = await rpc('tools/call', input(version), { version });
    assert.equal(legacy.result.structuredContent.result.value, version);
    assert.equal(legacy.result.resultType, undefined);
  }
  assert.equal((await rpc('tools/call', input('untagged', 'echo/value'))).result.resultType, 'complete');
  assert.equal((await rpc('tools/call', input('unaugmented'), { capability: false })).result.structuredContent.result.value, 'unaugmented');

  const task = await create('retained result');
  const first = (await rpc('tasks/get', task)).result;
  assert.equal(first.taskId, task.taskId);
  assert.ok(['working', 'completed'].includes(first.status));
  const finished = await eventually(async () => {
    const { result } = await rpc('tasks/get', task);
    return result?.status === 'completed' && result;
  }, 'completed task');
  assert.equal(finished.resultType, 'complete');
  assert.equal(finished.result.structuredContent.result.value, 'retained result');
  assert.ok(!one('SELECT payload FROM mcp_tasks WHERE id = ?', task.taskId).payload.includes('retained result'));
  assert.deepEqual((await rpc('tasks/get', task)).result, finished);
  assert.deepEqual((await rpc('tasks/update', { ...task, inputResponses: { unused: { action: 'accept' } } })).result, { resultType: 'complete' });
  assert.deepEqual((await rpc('tasks/cancel', task)).result, { resultType: 'complete' });
  assert.deepEqual((await rpc('tasks/get', task)).result, finished);

  for (const method of ['tasks/get', 'tasks/update', 'tasks/cancel']) {
    const params = { ...task, inputResponses: {} };
    assert.equal((await rpc(method, params, { name: 'wrong' })).error.code, -32020);
    assert.equal((await rpc(method, params, { name: '' })).error.code, -32020);
    assert.equal((await rpc(method, params, { methodHeader: 'wrong' })).error.code, -32020);
    assert.deepEqual((await rpc(method, params, { capability: false })).error.data.requiredCapabilities.extensions, { [extension]: {} });
    for (const secret of [sibling.secret, outsider.secret]) {
      assert.deepEqual((await rpc(method, params, { secret })).error, { code: -32602, message: 'Unknown task' });
    }
  }

  const watch = await request(`${root(conn.id)}/subscriptions`, { operationId: 'watch', arguments: { count: 0 } }, owner.secret);
  assert.equal(watch.status, 200);
  const watching = latestWatch!;
  const prior = mutations;
  const waiting = await create('hold');
  await eventually(() => mutations > prior, 'task command on upstream');
  assert.equal((await rpc('tasks/get', waiting)).result.status, 'working');
  await Promise.all([rpc('tasks/cancel', waiting), rpc('tasks/cancel', waiting)]);
  await eventually(async () => (await rpc('tasks/get', waiting)).result.status === 'cancelled', 'cancelled task');
  watching.socket.send(JSON.stringify({ id: watching.id, type: 'event', event: { value: 'still watching' } }));
  const page = await request(`${root(conn.id)}/subscriptions/${watch.data.id}/read`, { waitMs: 1000 }, owner.secret);
  assert.equal(page.data.events[0].value.value, 'still watching');
  await request(`${root(conn.id)}/subscriptions/${watch.data.id}`, undefined, owner.secret, 'DELETE');

  const interrupted = await create('disconnect');
  const toolError = await eventually(async () => {
    const { result } = await rpc('tasks/get', interrupted);
    return result?.status === 'completed' && result;
  }, 'tool error result');
  assert.equal(toolError.result.isError, true);

  const active = await Promise.all(Array.from({ length: 4 }, () => create('hold')));
  assert.equal((await rpc('tools/call', input('hold'))).result.isError, true);
  updateToken(user.id, owner.token.id, { connectionIds: [] });
  for (const method of ['tasks/get', 'tasks/update', 'tasks/cancel']) {
    assert.equal((await rpc(method, { ...task, inputResponses: {} })).error.code, -32602);
  }
  updateToken(user.id, owner.token.id, { connectionIds: [conn.id] });
  for (const pending of active) {
    await eventually(async () => (await rpc('tasks/get', pending)).result.status === 'cancelled', 'grant revocation to cancel task');
  }

  // Seed an abandoned row, then exercise the startup recovery used after a process exit.
  stopMcpTasks();
  run("UPDATE mcp_tasks SET status = 'working', payload = NULL WHERE id = ?", active[0].taskId);
  startMcpTasks();
  const failed = (await rpc('tasks/get', active[0])).result;
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error.code, -32603);
  assert.deepEqual((await rpc('tasks/get', task)).result, finished);
  run('UPDATE mcp_tasks SET expires_at = 0 WHERE id = ?', task.taskId);
  assert.equal((await rpc('tasks/get', task)).error.code, -32602);
  deleteToken(user.id, owner.token.id);
  assert.equal((await rpc('tasks/get', active[0])).error.code, -32001);
});
