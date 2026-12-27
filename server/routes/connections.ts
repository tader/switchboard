import { mappedServices } from '../plugins/sandbox/web-api.ts';
import { gatewayUpload } from '../plugins/sandbox/gateway-service.ts';
import { boundAttempt, finishAttempt, outcome, redeem, remember, verifyAttempt } from '../diagnostics.ts';
import { localRoutes } from './local-operations.ts';
import { plugins } from '../plugins/manager.ts';
import { localDispatch } from '../plugins/sandbox/instance.ts';
import { bufferedBody, proxyUpload } from '../plugins/sandbox/upload.ts';
import { views, withViews } from './views.ts';
import { browseFolders } from '../folder-input.ts';
import { readOutput } from '../activity-output.ts';
import { listBrowserProfiles, renameBrowserProfile } from '../browser-profiles.ts';
import { contracts } from '../contracts/routes.ts';
import { validateWebSocketValue } from '../websocket-schema.ts';
import { executeWebSocket } from '../websocket.ts';
import { websocketAccess } from '../websocket-access.ts';
import { getConnInfo } from '@hono/node-server/conninfo';
import { Hono, type Context } from 'hono';
import { type Env, assertConnectionAccess, identify, requireFullAccess, requireUser } from '../auth.ts';
import { config } from '../config.ts';
import {
  cancelFlow, completeFromPaste, completeRedirect, deleteConnection, getConnectionRow, listConnections, listServices, loadConnection, pollDevice, renameConnection, startConnect,
} from '../connections.ts';
import { decrypt, randomId } from '../crypto.ts';
import { all, now, one, run } from '../db.ts';
import { HttpError, badRequest, notFound } from '../http.ts';
import { describe } from '../openapi.ts';
import { type CallInput, envelope, execute, passThrough } from '../proxy.ts';
import { auditFacets, auditHistogram, callerFrom, getAudit, queryAudit } from '../audit.ts';
import { getDoc, guidesByService, listDocs } from '../docs.ts';
import { listPeers, requestPeer } from '../peers.ts';
import { connectionShares, setConnectionShares, setConnectionPeerShare, sharingMatrix } from '../peer-settings.ts';
import { mcpClientMetadata } from '../mcp-auth.ts';
import { executeMcp, validateMcpInput, type McpInput, type McpOperation } from '../provider-mcp.ts';

export const api = new Hono<Env>();
api.use('/audit/:id/output*', async (c, next) => { c.header('cache-control', 'no-store'); await next(); });
api.use('/connections/:id/views/*', async (c, next) => { c.header('cache-control', 'no-store'); await next(); });
api.use('*', requireUser);
api.route('/', views);
api.route('/', localRoutes);
if(config.sharedContracts)api.route('/', contracts);

api.get('/services', (c) => {
  const guides = guidesByService();
  return c.json(listServices(c.get('user').id).map((s) => ({ ...s, guides: guides.get(s.id) ?? [] })));
});

// Host browsing is available only for a currently declared connection folder field.
// Scoped connection tokens cannot browse the host outside their existing grants.
api.post('/connection-fields/folders', requireFullAccess, async c => {
  const body = await c.req.json();
  const service = listServices(c.get('user').id).find(s => s.id === body.serviceId && !s.peer);
  const method = service?.methods.find(m => m.id === body.methodId && !m.unavailable);
  if (!method?.fields.some(f => f.key === body.fieldKey && f.type === 'folder'))
    throw badRequest('Folder field is unavailable');
  c.header('cache-control', 'no-store');
  return c.json(await browseFolders(JSON.stringify([c.get('user').id, service!.id, method.id, body.fieldKey]), body));
});

api.get('/docs', (c) => c.json(listDocs(c.get('user').role === 'admin')));
api.get('/docs/*', (c) => c.json(getDoc(decodeURIComponent(c.req.path.replace(/^\/api\/docs\//, '')), c.get('user').role === 'admin')));

api.get('/peers', requireFullAccess, (c) => {
  const userId = c.get('user').id;
  const shares = sharingMatrix(userId).shares;
  return c.json(listPeers().map(({ id, name, url, disabled, state, direction, remoteInstanceId, lastSeenAt, connections, userIds }) => ({
    id, name, url, disabled, state, direction, remoteInstanceId, lastSeenAt,
    sharedConnections: shares.filter(share => share.peer_id === id).length,
    receivedConnections: !disabled && userIds.includes(userId) ? connections.length : 0,
  })));
});
api.get('/connection-shares', requireFullAccess, c => c.json(sharingMatrix(c.get('user').id)));
api.put('/connections/:ref/shares/:peerId', requireFullAccess, async c => c.json(setConnectionPeerShare(c.get('user').id, c.req.param('ref'), c.req.param('peerId'), (await c.req.json()).shared)));
api.get('/connections/:ref/shares', requireFullAccess, (c) => c.json(connectionShares(c.get('user').id, c.req.param('ref'))));
api.put('/connections/:ref/shares', requireFullAccess, async (c) => c.json(setConnectionShares(c.get('user').id, c.req.param('ref'), await c.req.json())));

api.get('/browser-profiles', requireFullAccess, c => { listConnections(c.get('user').id); return c.json(listBrowserProfiles(c.get('user').id)); });
api.patch('/browser-profiles/:id', requireFullAccess, async c => c.json(renameBrowserProfile(c.get('user').id, c.req.param('id'), (await c.req.json()).name)));

api.get('/connections', (c) => {
  c.header('cache-control', 'no-store');
  const ids = c.get('token')?.connectionIds;
  return c.json(listConnections(c.get('user').id, ids).map(view =>
    ids && view.credential ? { ...view, credential: null, reusable: false } : withViews(c, view)));
});

api.get('/connections/:ref', (c) => {
  const row = getConnectionRow(c.get('user').id, c.req.param('ref'));
  assertConnectionAccess(c, row.id);
  const view = listConnections(c.get('user').id, c.get('token')?.connectionIds).find(view => view.id === row.id)!;
  return c.json(c.get('token')?.connectionIds && view.credential ? { ...view, credential: null, reusable: false } : view);
});

// POST keeps argument values out of query strings and requires same-origin cookie requests.
api.post('/connections/:ref/mcp/tools/get', async c => {
  const row = getConnectionRow(c.get('user').id, c.req.param('ref'));
  assertConnectionAccess(c, row.id);
  const { name } = await c.req.json();
  if (typeof name !== 'string' || !name) throw badRequest('MCP tool name is required');
  const result = await executeMcp(c.get('user'), row.id, { operation: 'tools/list' }, c.req.raw.signal, callerFrom(c, 'call'));
  const tool = result.tools.find((t: any) => t.name === name);
  if (!tool) throw notFound('MCP tool not found');
  return c.json(tool);
});
for (const operation of ['tools/list', 'tools/call', 'resources/list', 'resources/templates/list', 'resources/read', 'prompts/list', 'prompts/get', 'completion/complete'] as McpOperation[]) {
  api.post(`/connections/:ref/mcp/${operation}`, async (c) => {
    const row = getConnectionRow(c.get('user').id, c.req.param('ref')!);
    assertConnectionAccess(c, row.id);
    const body = await c.req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('MCP input must be an object');
    c.set('diagnosticConnection', row.id);
    const result = await executeMcp(c.get('user'), row.id, { ...body, operation } as McpInput, c.req.raw.signal, callerFrom(c, 'call'));
    // Keep the provider-owned result opaque, including any field called diagnostic.
    if (result?.isError === true) {
      const diagnostic = outcome(c, row.id, 'TOOL_ERROR');
      if (diagnostic) c.header('Switchboard-Diagnostic', JSON.stringify(diagnostic));
    }
    return c.json(result);
  });
}

// WebSocket operations use the same identity, scopes and cookie-origin protection.
api.use('/connections/:ref/websocket/*', async (c, next) => {
  // The execution layer checks the operation. Only a local canonical ID can add evidence.
  c.set('diagnosticConnection', c.req.param('ref'));
  await next();
});
api.get('/connections/:ref/websocket/operations', async c => c.json(await executeWebSocket(websocketAccess(c), c.req.param('ref'), {
  action: 'operations', query: c.req.query('query'), limit: c.req.query('limit') === undefined ? undefined : Number(c.req.query('limit')),
  offset: c.req.query('offset') === undefined ? undefined : Number(c.req.query('offset')),
}, c.req.raw.signal, callerFrom(c, 'call'))));
// Keep operation ids in JSON: hosted proxies may reject encoded path slashes.
api.post('/connections/:ref/websocket/operations/get', async c => {
  const body = await c.req.json();
  if (!body || typeof body.operationId !== 'string' || !body.operationId) throw badRequest('operationId is required');
  return c.json(await executeWebSocket(websocketAccess(c), c.req.param('ref'), { action: 'operation', operationId: body.operationId }, c.req.raw.signal, callerFrom(c, 'call')));
});
// Legacy lookup remains available; use the JSON lookup when a proxy rejects encoded slashes.
api.get('/connections/:ref/websocket/operations/:operationId', async c => c.json(await executeWebSocket(websocketAccess(c), c.req.param('ref'), { action: 'operation', operationId: c.req.param('operationId') }, c.req.raw.signal, callerFrom(c, 'call'))));
api.get('/connections/:ref/websocket/subscriptions', async c => c.json(await executeWebSocket(websocketAccess(c), c.req.param('ref'), { action: 'subscriptions' }, c.req.raw.signal, callerFrom(c, 'call'))));
for (const [path, action] of [['call', 'call'], ['subscriptions', 'subscribe'], ['subscriptions/:id/read', 'read']] as const) {
  api.post(`/connections/:ref/websocket/${path}`, async c => {
    const body = await c.req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('WebSocket input must be an object');
    return c.json(await executeWebSocket(websocketAccess(c), c.req.param('ref')!, { ...body, action, ...(action === 'read' ? { subscriptionId: c.req.param('id') } : {}) }, c.req.raw.signal, callerFrom(c, 'call')));
  });
}
api.delete('/connections/:ref/websocket/subscriptions/:id', async c => c.json(await executeWebSocket(websocketAccess(c), c.req.param('ref'), { action: 'unsubscribe', subscriptionId: c.req.param('id') }, c.req.raw.signal, callerFrom(c, 'call'))));

// Plugin-defined REST facades execute declared WebSocket commands server-side.
api.all('/connections/:ref/plugin/*', async c => {
  const access = websocketAccess(c);
  const row = getConnectionRow(access.user.id, c.req.param('ref')!);
  access.check(row.id);
  if (row.peer_id) throw badRequest('Plugin REST endpoints currently require a local connection');
  const { service } = loadConnection(access.user.id, row.id);
  const path = '/' + c.req.path.split('/plugin/').slice(1).join('/plugin/');
  const operations = service.websocket?.operations ?? [];
  if (path === '/openapi.json' && c.req.method === 'GET') {
    const paths: Record<string, any> = {};
    for (const op of operations) if (op.rest) {
      const item = paths[op.rest.path] ??= {};
      item[op.rest.method.toLowerCase()] = {
        operationId: op.id, summary: op.title, description: op.description,
        ...(op.rest.method === 'GET' ? { parameters: Object.entries(op.inputSchema.properties as Record<string, unknown> ?? {}).map(([name, schema]) => ({ name, in: 'query', schema })) } : { requestBody: { required: true, content: { 'application/json': { schema: op.inputSchema } } } }),
        responses: { '200': { description: 'Home Assistant WebSocket operation result', content: { 'application/json': { schema: op.outputSchema ?? {} } } } },
      };
    }
    return c.json({ openapi: '3.1.0', info: { title: `${service.name} plugin API`, version: '1.0.0' }, servers: [{ url: `${config.publicUrl}/api/connections/${encodeURIComponent(row.id)}/plugin` }], paths });
  }
  const op = operations.find(op => op.rest?.path === path && op.rest.method === c.req.method);
  if (!op) throw notFound('Plugin API endpoint not found');
  const args: Record<string, unknown> = c.req.method === 'GET' ? { ...c.req.query() } : await c.req.json();
  if (c.req.method === 'GET') for (const [key, value] of Object.entries(args)) {
    const schema = (op.inputSchema.properties as Record<string, any> | undefined)?.[key];
    if (schema?.type === 'boolean' && (value === 'true' || value === 'false')) args[key] = value === 'true';
  }
  const result = await executeWebSocket(access, row.id, { action: 'call', operationId: op.id, arguments: args }, c.req.raw.signal, callerFrom(c, 'call'));
  if (result.auditId) c.header('x-switchboard-audit-id', result.auditId);
  return c.json(result.result);
});

function isLoopbackBrowserRequest(c: Context<Env>): boolean {
  try {
    const address = getConnInfo(c).remote.address?.replace(/^::ffff:/, '');
    const host = new URL(c.req.url).hostname;
    return (address === '127.0.0.1' || address === '::1') &&
      (host === 'localhost' || host === '127.0.0.1' || host === '[::1]');
  } catch { return false; }
}

api.post('/connections', requireFullAccess, async (c) => {
  const body = await c.req.json();
  const result = await startConnect(c.get('user'), body, {
    localBrowserRequest: isLoopbackBrowserRequest(c),
    consoleSession: Boolean(c.get('sessionToken')),
  });
  if (result.status === 'redirect' || result.status === 'device') remember(c, result.flowId);
  if ('stage' in result) return c.json(result, result.stage === 'denied' ? 403 : 503);
  return c.json(result);
});

api.post('/connections/:ref/reconnect', requireFullAccess, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  c.set('diagnosticConnection', c.req.param('ref'));
  const result = await startConnect(c.get('user'), { ...body, connection: c.req.param('ref') }, {
    localBrowserRequest: isLoopbackBrowserRequest(c),
    consoleSession: Boolean(c.get('sessionToken')),
  });
  if (result.status === 'redirect' || result.status === 'device') remember(c, result.flowId);
  if ('stage' in result) return c.json(result, result.stage === 'denied' ? 403 : 503);
  return c.json(result);
});

api.patch('/connections/:ref', requireFullAccess, async (c) => {
  const { name } = await c.req.json<{ name: string }>();
  return c.json(renameConnection(c.get('user').id, c.req.param('ref'), name ?? ''));
});

api.delete('/connections/:ref', requireFullAccess, async (c) => {
  await deleteConnection(c.get('user').id, c.req.param('ref'));
  return c.json({ ok: true });
});

api.get('/connections/:ref/openapi', async (c) => {
  const row = getConnectionRow(c.get('user').id, c.req.param('ref'));
  assertConnectionAccess(c, row.id);
  if (row.peer_id) {
    const d = await requestPeer(row.peer_id, c.get('user').id, 'openapi', { connection: row.remote_connection_id, refresh: c.req.query('refresh') === '1' });
    if (!d) throw notFound('This service has no API description');
    return c.json(d);
  }
  const { conn, service } = loadConnection(c.get('user').id, row.id);
  const d = await describe(service, conn, c.req.query('refresh') === '1');
  if (!d) throw notFound(`${service.name} has no API description`);
  return c.json(d);
});

api.post('/connect/recovery', requireFullAccess, async c => {
  c.header('Cache-Control', 'no-store');
  return c.json(redeem(c, (await c.req.json().catch(() => null))?.handle));
});

api.use('/connect/:flow/*', async (c, next) => {
  verifyAttempt(c, c.req.param('flow')!);
  await next();
});

api.post('/connect/:flow/complete', requireFullAccess, async (c) => {
  const { url } = await c.req.json<{ url: string }>();
  return c.json({ status: 'connected', connection: await completeFromPaste(c.req.param('flow'), url, c.get('user')) });
});
api.post('/connect/:flow/poll', requireFullAccess, async (c) => c.json(await pollDevice(c.req.param('flow'), c.get('user'))));
api.delete('/connect/:flow', requireFullAccess, async (c) => {
  await cancelFlow(c.req.param('flow'), c.get('user'));
  return c.json({ ok: true });
});

// --- calls ---

type Pair = { key: string; value: string; enabled?: boolean };

function pairs(v: unknown): [string, string][] {
  if (!v) return [];
  if (Array.isArray(v)) {
    return v
      .map((p: any) => (Array.isArray(p) ? { key: p[0], value: p[1] } : p) as Pair)
      .filter((p) => p && p.key && p.enabled !== false)
      .map((p) => [String(p.key), String(p.value ?? '')]);
  }
  if (typeof v === 'object') {
    return Object.entries(v as Record<string, unknown>).flatMap(([k, val]) =>
      Array.isArray(val) ? val.map((x) => [k, String(x)] as [string, string]) : [[k, String(val ?? '')] as [string, string]],
    );
  }
  throw badRequest('query and headers must be arrays or objects');
}

interface CallBody {
  connection: string;
  method?: string;
  url?: string;
  pathParams?: Record<string, string>;
  query?: unknown;
  headers?: unknown;
  body?: unknown;
  bodyEncoding?: 'utf8' | 'base64';
}

function toInput(b: CallBody): CallInput {
  let body: string | Uint8Array | null = null;
  if (b.body !== undefined && b.body !== null && b.body !== '') {
    if (b.bodyEncoding === 'base64') body = Buffer.from(String(b.body), 'base64');
    else body = typeof b.body === 'string' ? b.body : JSON.stringify(b.body);
  }
  const headers = pairs(b.headers);
  if (b.body && typeof b.body === 'object' && !headers.some(([k]) => k.toLowerCase() === 'content-type')) headers.push(['content-type', 'application/json']);
  return { method: b.method ?? 'GET', url: b.url ?? '', pathParams: b.pathParams, query: pairs(b.query), headers, body };
}

/** Runs a request and returns a JSON envelope with status, headers and body. */
api.post('/call', async (c) => {
  const b = await c.req.json<CallBody>();
  if (!b.connection) throw badRequest('connection is required');
  const row = getConnectionRow(c.get('user').id, b.connection);
  assertConnectionAccess(c, row.id);
  c.set('diagnosticConnection', row.id);
  const result = await envelope(await execute(c.get('user'), row.id, toInput(b), c.req.raw.signal, callerFrom(c, 'call')));
  return c.json({ ...result, diagnostic: result.status >= 400 ? outcome(c, row.id, 'HTTP_ERROR') : undefined });
});

// --- audit trail ---

// Limited tokens (agents) cannot read the trail: it covers all of the user's connections.
const includePeerActivity = (c: Context<Env>) => c.get('user').role === 'admin';
api.get('/audit', requireFullAccess, (c) => {
  const q = c.req.query();
  const num = (v?: string) => (v ? Number(v) : undefined);
  return c.json(queryAudit(c.get('user').id, { ...q, from: num(q.from), to: num(q.to), limit: num(q.limit), offset: num(q.offset) }, includePeerActivity(c)));
});
api.get('/audit/histogram', requireFullAccess, (c) => {
  const q = c.req.query();
  const num = (v?: string) => (v ? Number(v) : undefined);
  return c.json(auditHistogram(c.get('user').id, { ...q, from: num(q.from), to: num(q.to), tz: num(q.tz), buckets: num(q.buckets) }, includePeerActivity(c)));
});
api.get('/audit/facets', requireFullAccess, (c) => c.json(auditFacets(c.get('user').id, includePeerActivity(c))));
for (const [suffix, payload] of [['output', true], ['output/status', false]] as const) {
  api.get(`/audit/:id/${suffix}`, requireFullAccess, (c) => {
    c.header('cache-control', 'no-store');
    return c.json(readOutput(c.get('user').id, Number(c.req.param('id')), payload));
  });
}
api.get('/audit/:id', requireFullAccess, (c) => c.json(getAudit(c.get('user').id, Number(c.req.param('id')), includePeerActivity(c))));

// --- saved calls ---

const toSaved = (r: any) => ({
  id: r.id,
  kind: r.kind,
  mcpRequest: r.mcp_request ? JSON.parse(r.mcp_request) : null,
  websocketRequest: r.websocket_request ? JSON.parse(r.websocket_request) : null,
  name: r.name,
  connectionId: r.connection_id,
  method: r.method,
  url: r.url,
  pathParams: r.path_params ? JSON.parse(r.path_params) : {},
  query: r.query ? JSON.parse(r.query) : [],
  headers: r.headers ? JSON.parse(r.headers) : [],
  body: r.body ?? '',
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

function savedFields(b: any) {
  const kind = b.kind ?? 'http';
  if (!['http', 'mcp', 'websocket'].includes(kind)) throw badRequest('Saved request kind must be http, mcp or websocket');
  if (kind === 'websocket' && (!b.websocketRequest || typeof b.websocketRequest.operationId !== 'string' || !b.websocketRequest.arguments || typeof b.websocketRequest.arguments !== 'object' || Array.isArray(b.websocketRequest.arguments))) throw badRequest('A saved WebSocket command needs operationId and object arguments');
  if (kind === 'mcp') {
    validateMcpInput(b.mcpRequest);
    if (!['tools/call', 'resources/read', 'prompts/get'].includes(b.mcpRequest.operation)) throw badRequest('Save a tool call, resource read or prompt request');
  }
  const name = String(b.name ?? '').trim();
  if (!name) throw badRequest('Give the call a name');
  const list = (v: any): Pair[] => (Array.isArray(v) ? v.filter((p) => p && (p.key || p.value)).map((p) => ({ key: String(p.key ?? ''), value: String(p.value ?? ''), enabled: p.enabled !== false })) : []);
  return {
    kind,
    mcpRequest: kind === 'mcp' ? JSON.stringify(b.mcpRequest) : null,
    websocketRequest: kind === 'websocket' ? JSON.stringify({ operationId: b.websocketRequest.operationId, arguments: b.websocketRequest.arguments }) : null,
    name,
    method: String(b.method ?? 'GET').toUpperCase(),
    url: String(b.url ?? ''),
    pathParams: JSON.stringify(b.pathParams ?? {}),
    query: JSON.stringify(list(b.query)),
    headers: JSON.stringify(list(b.headers)),
    body: typeof b.body === 'string' ? b.body : b.body == null ? '' : JSON.stringify(b.body, null, 2),
  };
}

function savedConnectionId(c: Context<Env>, ref: unknown, kind?: string): string | null {
  if (!ref) return null;
  const row = getConnectionRow(c.get('user').id, String(ref));
  assertConnectionAccess(c, row.id);
  if (kind && row.kind !== (kind === 'websocket' ? 'http' : kind)) throw badRequest('The saved request and connection must use the same protocol');
  return row.id;
}

api.get('/calls', (c) => {
  const ids = c.get('token')?.connectionIds;
  const rows = all('SELECT * FROM saved_calls WHERE user_id = ? ORDER BY name COLLATE NOCASE', c.get('user').id);
  return c.json(rows.filter((r) => !ids || ids.includes(r.connection_id)).map(toSaved));
});

api.post('/calls', requireFullAccess, async (c) => {
  const b = await c.req.json();
  const f = savedFields(b);
  if (f.kind === 'websocket') {
    if (!b.connectionId) throw badRequest('A saved WebSocket command needs a connection');
    const { operation } = await executeWebSocket(websocketAccess(c), b.connectionId, { action: 'operation', operationId: b.websocketRequest.operationId });
    if (operation.mode !== 'command') throw badRequest('Only WebSocket commands can be saved');
    validateWebSocketValue(operation, 'input', b.websocketRequest.arguments);
  }
  const id = randomId('s');
  run(
    `INSERT INTO saved_calls (id, user_id, connection_id, name, method, url, path_params, query, headers, body, created_at, updated_at, kind, mcp_request, websocket_request)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, c.get('user').id, savedConnectionId(c, b.connectionId, f.kind), f.name, f.method, f.url, f.pathParams, f.query, f.headers, f.body, now(), now(), f.kind, f.mcpRequest, f.websocketRequest,
  );
  return c.json(toSaved(one('SELECT * FROM saved_calls WHERE id = ?', id)), 201);
});

function getSaved(c: Context<Env>, id: string) {
  const r = one('SELECT * FROM saved_calls WHERE user_id = ? AND (id = ? OR name = ?)', c.get('user').id, id, id);
  if (!r) throw notFound('Saved call not found');
  const ids = c.get('token')?.connectionIds;
  if (ids && !ids.includes(r.connection_id)) throw notFound('Saved call not found');
  return r;
}

api.get('/calls/:id', (c) => c.json(toSaved(getSaved(c, c.req.param('id')))));

api.put('/calls/:id', requireFullAccess, async (c) => {
  const r = getSaved(c, c.req.param('id'));
  const b = await c.req.json();
  const f = savedFields(b);
  if (f.kind === 'websocket') {
    if (!b.connectionId) throw badRequest('A saved WebSocket command needs a connection');
    const { operation } = await executeWebSocket(websocketAccess(c), b.connectionId, { action: 'operation', operationId: b.websocketRequest.operationId });
    if (operation.mode !== 'command') throw badRequest('Only WebSocket commands can be saved');
    validateWebSocketValue(operation, 'input', b.websocketRequest.arguments);
  }
  run(
    `UPDATE saved_calls SET connection_id = ?, name = ?, method = ?, url = ?, path_params = ?, query = ?, headers = ?, body = ?, updated_at = ?, kind = ?, mcp_request = ?, websocket_request = ? WHERE id = ?`,
    savedConnectionId(c, b.connectionId, f.kind), f.name, f.method, f.url, f.pathParams, f.query, f.headers, f.body, now(), f.kind, f.mcpRequest, f.websocketRequest, r.id,
  );
  return c.json(toSaved(one('SELECT * FROM saved_calls WHERE id = ?', r.id)));
});

api.delete('/calls/:id', requireFullAccess, (c) => {
  run('DELETE FROM saved_calls WHERE id = ? AND user_id = ?', getSaved(c, c.req.param('id')).id, c.get('user').id);
  return c.json({ ok: true });
});

/**
 * Runs a saved call and passes the peer response through as-is.
 * The JSON body may override connection, pathParams, query (merged), headers (merged) and body.
 */
api.post('/calls/:id/run', async (c) => {
  const s = toSaved(getSaved(c, c.req.param('id')));
  const o = await c.req.json().catch(() => ({}));
  const connection = o.connection ?? s.connectionId;
  if (!connection) throw badRequest('This saved call has no connection; pass one as "connection"');
  const row = getConnectionRow(c.get('user').id, connection);
  assertConnectionAccess(c, row.id);
  if (s.kind === 'websocket') {
    if (o.arguments !== undefined && (!o.arguments || typeof o.arguments !== 'object' || Array.isArray(o.arguments))) throw badRequest('WebSocket arguments must be an object');
    return c.json(await executeWebSocket(websocketAccess(c), row.id, { action: 'call', ...s.websocketRequest, arguments: { ...s.websocketRequest.arguments, ...o.arguments } }, c.req.raw.signal, callerFrom(c, 'saved-call', s.name)));
  }
  if (s.kind === 'mcp') {
    if (o.arguments !== undefined && (!o.arguments || typeof o.arguments !== 'object' || Array.isArray(o.arguments))) throw badRequest('MCP arguments must be an object');
    const input = { ...s.mcpRequest, ...(o.arguments === undefined ? {} : { arguments: { ...s.mcpRequest.arguments, ...o.arguments } }), ...(o.uri === undefined ? {} : { uri: o.uri }) };
    return c.json(await executeMcp(c.get('user'), row.id, input, c.req.raw.signal, callerFrom(c, 'saved-call', s.name)));
  }
  const merge = (base: Pair[], extra: unknown) => {
    const m = new Map(pairs(base).map(([k, v]) => [k.toLowerCase(), [k, v] as [string, string]]));
    for (const [k, v] of pairs(extra)) m.set(k.toLowerCase(), [k, v]);
    return [...m.values()].map(([key, value]) => ({ key, value }));
  };
  const input = toInput({
    connection: row.id,
    method: s.method,
    url: s.url,
    pathParams: { ...s.pathParams, ...(o.pathParams ?? {}) },
    query: merge(s.query, o.query),
    headers: merge(s.headers, o.headers),
    body: o.body !== undefined ? o.body : s.body,
    bodyEncoding: o.bodyEncoding,
  });
  const ex = await execute(c.get('user'), row.id, input, c.req.raw.signal, callerFrom(c, 'saved-call', s.name));
  return passThrough(ex);
});

// --- transparent proxy: /proxy/<connection>/<path relative to the base URL, or an absolute URL> ---

export const proxy = new Hono<Env>();

const proxyHandler = async (c: Context<Env>) => {
  const raw = new URL(c.req.url);
  const m = raw.pathname.match(/^\/proxy\/([^/]+)(.*)$/);
  if (!m) throw notFound();
  const row = getConnectionRow(c.get('user').id, decodeURIComponent(m[1]));
  assertConnectionAccess(c, row.id);
  // /proxy/<conn>/https://host/path (some clients collapse "//")
  const abs = m[2].match(/^\/(https?):\/\/?(.*)$/);
  const url = abs ? `${abs[1]}://${abs[2]}` : m[2];
  const query = [...raw.searchParams.entries()];
  const headers: [string, string][] = [];
  c.req.raw.headers.forEach((v, k) => headers.push([k, v]));
  const upload = c.req.header('x-switchboard-upload') === 'stream' ? proxyUpload(c.req.raw) : undefined;
  const service = !row.peer_id && plugins.service(row.service_id);
  let body: Uint8Array | null = null;
  if (!upload && !['GET', 'HEAD'].includes(c.req.method)) {
    body = service && localDispatch.has(service)
      ? await bufferedBody(c.req.raw,c.req.method==='POST' && (gatewayUpload(service,url) || mappedServices.has(service)))
      : new Uint8Array(await c.req.arrayBuffer());
  }
  const ex = await execute(c.get('user'), row.id, { method: c.req.method, url, query, headers, body }, c.req.raw.signal, callerFrom(c, 'proxy'), undefined, undefined, upload);
  return passThrough(ex);
};
proxy.all('/:ref', requireUser, proxyHandler);
proxy.all('/:ref/*', requireUser, proxyHandler);

// --- OAuth redirect target ---

export const oauth = new Hono<Env>();
oauth.get('/mcp-client-metadata', (c) => c.json(mcpClientMetadata()));

oauth.get('/callback', async (c) => {
  const params = Object.fromEntries(new URL(c.req.url).searchParams.entries());
  const back = (q: Record<string, string>) => c.redirect(`${config.publicUrl}/connections?${new URLSearchParams(q)}`);
  let handle: string | undefined;
  try {
    if (!identify(c) || !params.state) throw badRequest('Missing attempt');
    const user = c.get('user');
    const flow = one("SELECT connection_id, config_enc FROM connect_flows WHERE id = ? AND user_id = ? AND kind = 'redirect' AND expires_at >= ?", params.state, user.id, now());
    const verified = !!flow && verifyAttempt(c, params.state, true);
    if (!verified && boundAttempt(params.state)) throw badRequest('Invalid sign-in session');
    const independent = verified && decrypt(flow.config_enc)?.__credentialRequest?.independent === true;
    const conn = await completeRedirect(params.state, params, user, error => {
      if (verified) handle = finishAttempt(c, params.state, independent, error);
    });
    return back({ connected: conn.id, ...(flow?.connection_id ? { reconnected: '1' } : {}) });
  } catch {
    const query = new URLSearchParams({ error: 'Sign-in could not be completed.' });
    return c.redirect(`${config.publicUrl}/connections?${query}${handle ? '#recovery=' + handle : ''}`);
  }
});
