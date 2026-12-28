import { checkResponseTransport, streamingPolicy } from './public-transport.ts';
import { contractAuthRevision } from './contracts/auth-revision.ts';
import { config } from './config.ts';
import { HTTP_TRANSPORT_FEATURE, CONTRACT_PEER_FEATURE, CONTRACT_BINDINGS_FEATURE, FILESYSTEM_PEER_FEATURE, contractPeerOperation } from './peer-protocol.ts';
import { provideCredentials } from './credential-providers.ts';
import { one } from './db.ts';
import { executeWebSocket } from './websocket.ts';
import { peerWebsocketAccess } from './websocket-access.ts';
import { toView, loadConnection } from './connections.ts';
import { plugins } from './plugins/manager.ts';
import { credentialSafeHeaders, execute, type CallInput } from './proxy.ts';
import { setResponseSize, type AuditSource, type Caller } from './audit.ts';
import { describe } from './openapi.ts';
import { getUser } from './users.ts';
import { all } from './db.ts';
import { executeMcp } from './provider-mcp.ts';
import { sharedConnection } from './peer-settings.ts';
import { httpBinding, peerConnection } from './peers.ts';
import { instanceId, MAX_PEER_HOPS, PEER_OPERATIONS } from './peer-protocol.ts';
import { HttpError } from './http.ts';

const auditSources = new Set<AuditSource>(['proxy', 'call', 'saved-call', 'console', 'token', 'mcp', 'plugin']);
export function sharedCatalogue(peerId: string, targetInstance?: string) {
  const connections = all(`SELECT c.* FROM connections c JOIN connection_peer_shares sh ON sh.connection_id = c.id
    JOIN users u ON u.id = c.user_id WHERE sh.peer_id = ? AND u.disabled = 0 AND u.peer_shadow = 0 ORDER BY c.id`, peerId).flatMap(row => {
    const c = toView(row);
    let route = [instanceId()];
    if (row.peer_id) {
      try { route = [...peerConnection(row.user_id, row.peer_id, row.remote_connection_id).route, instanceId()]; }
      catch { return []; }
    }
    if (route.length > MAX_PEER_HOPS || new Set(route).size !== route.length || (targetInstance && route.includes(targetInstance))) return [];
    return [{ id: row.id, name: c.name, serviceId: c.serviceId, serviceName: c.serviceName, kind: c.kind,
      connectionPolicyLabels: c.connectionPolicyLabels,
      httpBinding: c.status === 'unavailable' ? undefined : row.peer_id ? c.bindingRevision : httpBinding(row),
      icon: row.peer_id ? peerConnection(row.user_id, row.peer_id, row.remote_connection_id).icon : plugins.service(c.serviceId)?.icon,
      credentialProvider: !row.peer_id && c.status !== 'unavailable' && c.credentialProvider && one('SELECT 1 FROM connection_credential_shares WHERE connection_id = ? AND peer_id = ?', row.id, peerId) ? (() => { const method = loadConnection(row.user_id, row.id, true).method; return method.credentialProvider ? { format: method.credentialProvider.format } : undefined; })() : undefined,
      contractAuthRevision: config.sharedContracts ? (row.peer_id ? peerConnection(row.user_id, row.peer_id, row.remote_connection_id).contractAuthRevision : plugins.service(c.serviceId)?.contracts ? contractAuthRevision(row.id) : undefined) : undefined,
      hasContracts: config.sharedContracts && (row.peer_id ? peerConnection(row.user_id, row.peer_id, row.remote_connection_id).hasContracts : !!plugins.service(c.serviceId)?.contracts),
      hasOpenapi: c.hasOpenapi, hasWebSocket: c.hasWebSocket, status: c.status, route }];
  });
  return { instanceId: instanceId(), connections, features: [HTTP_TRANSPORT_FEATURE, ...(config.sharedContracts ? [CONTRACT_PEER_FEATURE, CONTRACT_BINDINGS_FEATURE, FILESYSTEM_PEER_FEATURE] : [])] };
}
function decodeInput(raw: any): CallInput {
  return { method: String(raw?.method ?? 'GET'), url: String(raw?.url ?? ''), pathParams: raw?.pathParams, query: raw?.query, headers: raw?.headers,
    body: raw?.body == null ? null : raw.bodyEncoding === 'base64' ? Buffer.from(String(raw.body), 'base64') : String(raw.body) };
}
function peerCaller(peerId: string, peerUserId: string, raw: any): Caller {
  const source = auditSources.has(raw?.source) ? raw.source as AuditSource : 'call';
  return { source, peerId, peerUserId: peerUserId.slice(0, 200),
    tokenId: `peer:${peerId}:${typeof raw?.tokenId === 'string' ? raw.tokenId.slice(0, 200) : 'web:' + peerUserId.slice(0, 200)}`,
    tokenName: `Peer: ${typeof raw?.tokenName === 'string' ? raw.tokenName.slice(0, 200) : 'Web console'}`,
    ip: typeof raw?.ip === 'string' ? raw.ip.slice(0, 100) : null, userAgent: typeof raw?.userAgent === 'string' ? raw.userAgent.slice(0, 300) : 'Peer Switchboard',
    savedCall: typeof raw?.savedCall === 'string' ? raw.savedCall.slice(0, 200) : undefined };
}
export async function handleSharedRequest(peerId: string, peerUserId: string, operation: string, payload: any, signal?: AbortSignal, features: readonly string[] = []) {
  if (!PEER_OPERATIONS.has(operation)) throw new HttpError(403, 'Peers may only execute explicitly shared connections');
  if (!payload || typeof payload.connection !== 'string') throw new HttpError(400, 'A shared connection id is required');
  const contractOperation = operation === "contracts" ? contractPeerOperation(payload, features) : undefined;
  const row = sharedConnection(peerId, payload.connection);
  const user = getUser(row.user_id)!;
  const caller = peerCaller(peerId, peerUserId, payload.caller);
  if (operation === 'session') {
    const {servePeerSession}=await import('./plugins/sandbox/peer-session.ts')
    return servePeerSession(peerId,peerUserId,caller,payload,signal??AbortSignal.timeout(120000))
  }
  if (operation === 'credentials') {
    if (row.peer_id || !one('SELECT 1 FROM connection_credential_shares WHERE connection_id = ? AND peer_id = ?', row.id, peerId)) throw new HttpError(403, 'Authentication is not shared with this peer');
    return provideCredentials(user.id, row.id, payload.format, payload.forceAuthentication === true, signal);
  }
  if (operation === 'contracts') {
    const { handleContractPeer } = await import('./contracts/peer.ts');
    return handleContractPeer(peerWebsocketAccess(user, peerId, peerUserId, caller.tokenId!), row.id, payload, signal ?? new AbortController().signal, caller, features, contractOperation);
  }
  if (operation === 'websocket') return executeWebSocket(peerWebsocketAccess(user, peerId, peerUserId, caller.tokenId!), row.id, payload.input, signal, caller);
  if (operation === 'mcp') return executeMcp(user, row.id, payload.input, signal, caller);
  if (operation === 'openapi') {
    if (row.peer_id) {
      const { requestPeer } = await import('./peers.ts');
      return requestPeer(row.peer_id, user.id, 'openapi', { connection: row.remote_connection_id, refresh: !!payload.refresh }, 120_000, signal);
    }
    const { conn, service } = loadConnection(user.id, row.id); return describe(service, conn, !!payload.refresh);
  }
  const bound = operation === 'bound-call';
  if (bound && (typeof payload.binding !== 'string' || !payload.binding)) throw new HttpError(400, 'Missing HTTP binding');
  const ex = await streamingPolicy.run(payload.transport?.sse !== false, () =>
    execute(user, row.id, decodeInput(payload.input), signal, caller,
      bound ? () => { sharedConnection(peerId, row.id); } : undefined, bound ? payload.binding : undefined));
  await streamingPolicy.run(payload.transport?.sse !== false, () => checkResponseTransport(ex.response));
  const reader = ex.response.body?.getReader(); const chunks: Buffer[] = []; let size = 0;
  if (reader) try {
    for (;;) { const chunk = await reader.read(); if (chunk.done) break; size += chunk.value.length;
      if (size > 1024 * 1024) { await reader.cancel(); throw new HttpError(502, 'Peer response exceeded the size limit'); }
      chunks.push(Buffer.from(chunk.value)); }
  } finally { reader.releaseLock(); }
  const body = Buffer.concat(chunks); if (ex.auditId) setResponseSize(ex.auditId, body.length);
  return { status: ex.response.status, statusText: ex.response.statusText, headers: credentialSafeHeaders(ex.response.headers), body: body.toString('base64'),
    url: ex.sent.url, durationMs: ex.durationMs,
    sent: { ...ex.sent, body: bound || ex.sent.body == null ? undefined : Buffer.from(ex.sent.body as any).toString('base64'), bodyEncoding: bound || ex.sent.body == null ? undefined : 'base64' } };
}
