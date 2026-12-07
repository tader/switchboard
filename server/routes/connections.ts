import { approveReceivedFolderPeer, approveReceivedFolderToken, receivedFolderLabel } from '../received-folder-grants.ts';
import { approveFolderPeer, approveFolderToken, recoverFolderAccessChange } from '../folder-root-access.ts';
import { getFolderAccessChange, listFolderAccessChanges } from '../folder-access-changes.ts';
import {
  browseFolderDraft, cancelFolderDraft, folderMutationStatus, folderSettingsActor, openFolderDraft, renewFolderMutation, saveFolderSettings,
} from '../connection-folder-settings.ts';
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
  cancelFlow, completeFromPaste, completeRedirect, deleteConnection, getConnectionRow, listConnections, listServices, loadConnection, toView, pollDevice, renameConnection, startConnect,
} from '../connections.ts';
import { decrypt, randomId } from '../crypto.ts';
import { all, now, one, run } from '../db.ts';
import { HttpError, badRequest, notFound } from '../http.ts';
import { describe } from '../openapi.ts';
import { type CallInput, envelope, execute, issueToken, passThrough } from '../proxy.ts';
import { auditFacets, auditHistogram, callerFrom, getAudit, queryAudit } from '../audit.ts';
import { getDoc, guidesByService, listDocs } from '../docs.ts';
import { listPeers, requestPeer } from '../peers.ts';
import { peersChanged, connectionShares, setConnectionShares, setConnectionPeerShare, sharingMatrix } from '../peer-settings.ts';
import { mcpClientMetadata } from '../mcp-auth.ts';
import { executeMcp, validateMcpInput, type McpInput, type McpOperation } from '../provider-mcp.ts';

export const api = new Hono<Env>();
api.use('/audit/:id/output*', async (c, next) => { c.header('cache-control', 'no-store'); await next(); });
api.use('*', requireUser);
if(config.sharedContracts)api.route('/', contracts);

api.get('/services', (c) => {
  const guides = guidesByService();
  return c.json(listServices(c.get('user').id).map((s) => ({ ...s, guides: guides.get(s.id) ?? [] })));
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

async function connectionLabel(c: Context<Env>, id: string) {
  const access = websocketAccess(c);
  const row = one<{ id: string; user_id: string; peer_id: string; remote_connection_id: string }>(
    'SELECT id,user_id,peer_id,remote_connection_id FROM connections WHERE id = ? AND user_id = ? AND peer_id IS NOT NULL',
    id, access.user.id,
  );
  return row ? receivedFolderLabel(access, row, c.req.raw.signal) : undefined;
}

function serializeConnection(c: Context<Env>, row: any, evidence: Awaited<ReturnType<typeof connectionLabel>>) {
  const view = toView(row);
  if (view.peer && evidence?.current())
    return { ...view, displayLabel: evidence.label, status: 'ok' as const, statusMessage: null,
      peer: { ...view.peer, connectionName: evidence.label } };
  if (c.get('token')?.connectionIds) {
    delete view.browserProfile;
    if (view.credential) return { ...view, credential: null, reusable: false, canIssueToken: false };
  }
  return view;
}

function revalidateConnectionCaller(c: Context<Env>, userId: string) {
  if (!identify(c) || c.get('user').id !== userId) throw new HttpError(401, 'Sign in or pass an API token');
}

api.get('/connections', async c => {
  c.header('cache-control', 'no-store');
  const userId = c.get('user').id;
  const views = listConnections(userId, c.get('token')?.connectionIds);
  const evidence = new Map<string, Awaited<ReturnType<typeof connectionLabel>>>();
  for (let offset = 0; offset < views.length; offset += 8)
    await Promise.all(views.slice(offset, offset + 8).map(async view => {
      if (view.peer) evidence.set(view.id, await connectionLabel(c, view.id));
    }));
  revalidateConnectionCaller(c, userId);
  const scope = c.get('token')?.connectionIds;
  return c.json(views.flatMap(view => {
    if (scope && !scope.includes(view.id)) return [];
    const row = one('SELECT * FROM connections WHERE id = ? AND user_id = ?', view.id, userId);
    return row ? [serializeConnection(c, row, evidence.get(view.id))] : [];
  }));
});

api.get('/connections/:ref', async c => {
  c.header('cache-control', 'no-store');
  const userId = c.get('user').id;
  const row = getConnectionRow(userId, c.req.param('ref'));
  assertConnectionAccess(c, row.id);
  const evidence = row.peer_id ? await connectionLabel(c, row.id) : undefined;
  revalidateConnectionCaller(c, userId);
  assertConnectionAccess(c, row.id);
  const current = one('SELECT * FROM connections WHERE id = ? AND user_id = ?', row.id, userId);
  if (!current) throw notFound();
  return c.json(serializeConnection(c, current, evidence));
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
    return c.json(await executeMcp(c.get('user'), row.id, { ...body, operation } as McpInput, c.req.raw.signal, callerFrom(c, 'call')));
  });
}

// WebSocket operations use the same identity, scopes and cookie-origin protection.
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

api.use('/connection-folder-drafts/*', async (c, next) => {
  c.header('cache-control', 'no-store');
  await next();
});
api.post('/connection-folder-drafts', requireFullAccess, async c => {
  c.header('cache-control', 'no-store');
  return c.json(await openFolderDraft(folderSettingsActor(c), await c.req.json()), 201);
});
api.post('/connection-folder-drafts/:id/browse', requireFullAccess, async c =>
  c.json(await browseFolderDraft(folderSettingsActor(c), c.req.param('id'), await c.req.json())));
api.post('/connection-folder-drafts/:id/mutation', requireFullAccess, c =>
  c.json(renewFolderMutation(folderSettingsActor(c), c.req.param('id'))));
api.delete('/connection-folder-drafts/:id', requireFullAccess, c =>
  c.json(cancelFolderDraft(folderSettingsActor(c), c.req.param('id'))));
api.get('/connection-folder-access-changes', requireFullAccess, c => {
  c.header('cache-control', 'no-store');
  return c.json(listFolderAccessChanges(folderSettingsActor(c).userId, c.req.query('cursor')));
});
api.post('/connection-folder-access-changes/:id/confirm', requireFullAccess, async c => {
  const request = await c.req.json<{ affectedRevision?: string }>();
  if (typeof request?.affectedRevision !== 'string') throw badRequest('Affected revision required');
  return c.json(await recoverFolderAccessChange(folderSettingsActor(c).userId, c.req.param('id'), request.affectedRevision, () => { folderSettingsActor(c); }));
});
api.put('/connections/:ref/folder-peer-grants/:peerId', requireFullAccess, async c => {
  const request = await c.req.json<{ mode?: string | null }>();
  const actor = folderSettingsActor(c);
  const target = getConnectionRow(actor.userId, c.req.param('ref'));
  if (target.peer_id) {
    const changed = approveReceivedFolderPeer(actor.userId, target, c.req.param('peerId'), request?.mode);
    peersChanged();
    return c.json(changed);
  }
  return c.json(approveFolderPeer(actor.userId, target.id, c.req.param('peerId'), request?.mode));
});
api.put('/connections/:ref/folder-received-token-grants/:tokenId', requireFullAccess, async c => {
  const request = await c.req.json<{ mode?: string | null }>();
  const actor = folderSettingsActor(c);
  const target = getConnectionRow(actor.userId, c.req.param('ref'));
  return c.json(approveReceivedFolderToken(actor.userId, target, c.req.param('tokenId'), request?.mode));
});
api.put('/connections/:ref/folder-token-grants/:tokenId', requireFullAccess, async c => {
  const request = await c.req.json<{ mode?: string | null }>();
  const actor = folderSettingsActor(c);
  const target = getConnectionRow(actor.userId, c.req.param('ref'));
  return c.json(approveFolderToken(actor.userId, target.id, c.req.param('tokenId'), request?.mode));
});

api.get('/connection-folder-access-changes/:id', requireFullAccess, c => {
  c.header('cache-control', 'no-store');
  const change = getFolderAccessChange(folderSettingsActor(c).userId, c.req.param('id'));
  if (!change) throw notFound('Access change not found');
  return c.json(change);
});
api.get('/connection-folder-mutations/:id', requireFullAccess, c => {
  c.header('cache-control', 'no-store');
  return c.json(folderMutationStatus(folderSettingsActor(c), c.req.param('id')));
});

api.post('/connections', requireFullAccess, async (c) => {
  const body = await c.req.json();
  if (body && Object.hasOwn(body, 'folderSettings')) {
    return c.json(await saveFolderSettings(folderSettingsActor(c), { serviceId: body.service, methodId: body.method },
      body.folderSettings, body.name));
  }
  const result = await startConnect(c.get('user'), body, {
    localBrowserRequest: isLoopbackBrowserRequest(c),
    consoleSession: Boolean(c.get('sessionToken')),
  });
  if ('stage' in result) return c.json(result, result.stage === 'denied' ? 403 : 503);
  return c.json(result);
});

api.post('/connections/:ref/reconnect', requireFullAccess, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (body && Object.hasOwn(body, 'folderSettings')) {
    const row = getConnectionRow(c.get('user').id, c.req.param('ref'));
    return c.json(await saveFolderSettings(folderSettingsActor(c), { connectionId: row.id }, body.folderSettings, body.name));
  }
  const result = await startConnect(c.get('user'), { ...body, connection: c.req.param('ref') });
  if ('stage' in result) return c.json(result, result.stage === 'denied' ? 403 : 503);
  return c.json(result);
});

api.patch('/connections/:ref', requireFullAccess, async (c) => {
  const { name } = await c.req.json<{ name: string }>();
  return c.json(renameConnection(c.get('user').id, c.req.param('ref'), name ?? ''));
});

api.delete('/connections/:ref', requireFullAccess, async (c) => {
  const result = await deleteConnection(c.get('user').id, c.req.param('ref'), () => { folderSettingsActor(c); });
  return c.json({ ok: true, ...result });
});

const tokenHandler = async (c: Context<Env>) => {
  const row = getConnectionRow(c.get('user').id, c.req.param('ref')!);
  assertConnectionAccess(c, row.id);
  return c.json(await issueToken(c.get('user'), row.id, c.req.query('force') === '1', callerFrom(c, 'token')));
};
api.get('/connections/:ref/token', tokenHandler);
api.post('/connections/:ref/token', tokenHandler);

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
  return c.json(await envelope(await execute(c.get('user'), row.id, toInput(b), c.req.raw.signal, callerFrom(c, 'call'))));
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
  const body = ['GET', 'HEAD'].includes(c.req.method) ? null : new Uint8Array(await c.req.arrayBuffer());
  const ex = await execute(c.get('user'), row.id, { method: c.req.method, url, query, headers, body }, c.req.raw.signal, callerFrom(c, 'proxy'));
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
  let reconnectId: string | undefined;
  let makeIndependent = false;
  try {
    if (!identify(c) || !params.state) throw badRequest('This sign-in can’t be completed. Sign in to Switchboard with the account that started it, then start again.');
    const user = c.get('user');
    const flow = one('SELECT connection_id, config_enc FROM connect_flows WHERE id = ? AND user_id = ? AND kind = ? AND expires_at >= ?', params.state, user.id, 'redirect', now());
    if (flow?.connection_id) {
      makeIndependent = decrypt(flow.config_enc)?.__credentialRequest?.independent === true;
      reconnectId = flow.connection_id;
    }
    const conn = await completeRedirect(params.state, params, user);
    return back({ connected: conn.id, ...(reconnectId ? { reconnected: '1' } : {}) });
  } catch (e: any) {
    const message = e?.message ?? 'Connecting failed';
    const denial = makeIndependent ? 'Access wasn’t approved.' : 'Access wasn’t approved. Start again when you’re ready.';
    const error = /sign-in attempt has expired|started by another user/.test(message)
      ? 'This sign-in can’t be completed. Sign in to Switchboard with the account that started it, then start again.'
      : ['access_denied', 'authorization_declined'].includes(params.error) ? denial : message;
    if (makeIndependent) return back({ error: `${error} To retry, open the connection’s actions and choose Make independent again.` });
    return back({ error, ...(reconnectId ? { reconnect: reconnectId } : {}) });
  }
});
