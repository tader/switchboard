import { fixedIssuer } from './plugins/sandbox/host-api.ts';
import { bridgeOwners } from './plugins/sandbox/program-bridge.ts';
import { connectionBindings, localOperations, deletionGuards, disconnecting, localInitializers } from './plugins/sandbox/local.ts';
import { bindingStorageKey } from './local-clients.ts';
import { assertOriginActive, originKey, requestOrigin } from './request-origin.ts';
import { bindConnectionPolicies, effectiveConnectionPolicies } from './connection-policies.ts';
import { authenticationFailed, authenticationRecovered } from './attention.ts';
import { browserProfileView, browserFlowDeadline, registerBrowserProfile, reserveBrowserProfile, flowBrowserProfile, commitBrowserProfile, releaseBrowserFlow, collectBrowserProfile } from './browser-profiles.ts';
import { isDeepStrictEqual } from 'node:util';
import { credentialCall, credentialMethod, SOURCE_SIGN_IN_REQUIRED } from './credential-providers.ts';
import { assertBinding, assertCompatible, binding, covers, exportCredential, importCredential, getCredential, notifyCredential, privateConfig, replaceCredential, sourceConnection } from './credentials.ts';
import { invalidateAttempt, pluginFailure } from './diagnostics.ts';
import { callbackUrl } from './config.ts';
import { connectionChanged, connectionHealthChanged, credentialsChanged } from './connection-events.ts';
import { connectionStamp, recoveryKey } from './plugins/upgrade-settings.ts';
import { bindSessionLink, checkLinkedSite, linkedSession, sessionBinding } from './plugins/sandbox/session-link.ts';
import { decrypt, encrypt, randomId, randomToken, sha256 } from './crypto.ts';
import { all, db, now, one, run } from './db.ts';
import { HttpError, badRequest, notFound } from './http.ts';
import type { AuthMethod, ConnectArgs, ConnectStep, Connected, Connection, DeviceAuthorization, Field, ServiceDefinition } from './plugins/api.ts';
import { plugins } from './plugins/manager.ts';
import type { User } from './users.ts';
import { getPeer, httpBinding, parseRemoteServiceId, peerConnection, syncPeerConnections, userCanUsePeer } from './peers.ts';

export interface ConnectionView {
  connectionPolicyLabels?: { key: string; label: string }[];
  bindingRevision?: string;
  connectionPolicies?: Record<string, boolean>;
  browserProfile?: ReturnType<typeof browserProfileView>;
  kind: 'http' | 'mcp';
  icon?: string;
  readOnly: boolean;
  /** A stale imported handle can be removed locally without changing its origin. */
  canRemove?: boolean;
  id: string;
  name: string;
  serviceId: string;
  serviceName: string;
  methodId: string;
  methodName: string;
  account: { id?: string; label: string; avatarUrl?: string } | null;
  /** Non-secret config values the user entered. */
  config: Record<string, any>;
  status: 'ok' | 'error' | 'unavailable';
  statusMessage: string | null;
  baseUrl: string | null;
  hasOpenapi: boolean;
  hasLocalOperations?: boolean;
  hasWebSocket: boolean;
  /** Redirect URI used instead of Switchboard's own when signing in; suggested again on reconnect. */
  redirectUri: string | null;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  credential?: { id: string; name: string; kind: string; version: number } | null;
  reusable?: boolean;
  credentialProvider?: boolean;
  peer: { id: string; name: string; connectionName?: string; consoleUrl?: string; online: boolean; lastSeenAt: number | null } | null;
}

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9._@+-]{0,99}$/;

function connectionConfig(r: any, source: any) {
  const localConfig = decrypt(r.config_enc) ?? {};
  const lifecycle = source ? decrypt(source.config_enc) : {};
  const inheritedConfig = source ? Object.fromEntries(JSON.parse(source.config_keys).map((key: string) => [key, lifecycle[key]])) : {};
  return { ...inheritedConfig, ...localConfig };
}

function rowToConnection(r: any): Connection {
  const source = r.credential_id ? getCredential(r.user_id, r.credential_id) : undefined;
  const method = source ? plugins.service(r.service_id)?.authMethods.find(method => method.id === r.method_id) : undefined;
  const credentials = decrypt(source ? source.credentials_enc : r.credentials_enc);
  return {
    bindingRevision: r.binding_revision || undefined,
    browserProfileId: r.browser_profile_id ?? undefined, id: r.id, kind: r.kind ?? 'http', name: r.name, serviceId: r.service_id, methodId: r.method_id,
    config: connectionConfig(r, source),
    credentials: source && method ? importCredential(method, credentials) : credentials,
    account: r.account_label ? { id: r.account_id ?? undefined, label: r.account_label, avatarUrl: r.account_avatar ?? undefined } : undefined,
  };
}

export function findMethod(service: ServiceDefinition, methodId: string): AuthMethod | undefined {
  return service.authMethods.find((m) => m.id === methodId);
}

function boundMethod(service: ServiceDefinition, conn: Connection): AuthMethod | undefined {
  if (connectionBindings.get(service)?.(conn) === false) return;
  return findMethod(service, conn.methodId);
}

// Only a fresh method switch can replace an archived pre-isolation session.
// Check the exact upgrade snapshot both before sign-in and inside the save transaction.
function archivedSession(service: ServiceDefinition, conn: Connection, target: string, row: any) {
  const owner = plugins.services.get(service.id);
  if (!owner || owner.service !== service || row.peer_id || row.service_id !== service.id || !row.account_id) return false;
  const plugin = plugins.get(owner.pluginId);
  const source = plugin.source;
  if (!source || !plugin.manifest.permissions) return false;

  // Linked sessions additionally pin the original tenant. Other adapters
  // identify their account during fresh sign-in, without a browser session.
  const link = sessionBinding(service, target);
  if (link) {
    if (row.credential_id || conn.config.sourceBinding !== undefined ||
        sha256(JSON.stringify([plugin.id, source.repo.toLowerCase(), source.path])) !== link.source) return false;
    const origin = link.consumer ? conn.credentials?.origin : conn.config.origin;
    const site = URL.parse(origin);
    if (!site || site.origin !== origin || !row.account_id.startsWith(site.host + ':')) return false;
  }
  const settings = one('SELECT settings_enc FROM plugins WHERE id = ?', plugin.id);
  const history = settings && decrypt(settings.settings_enc)?.[recoveryKey];
  const stamp = connectionStamp(row);
  const matches = (ref?: { repo: string; path?: string }) =>
    ref?.repo?.toLowerCase() === source.repo.toLowerCase() && ref.path === source.path;
  return Array.isArray(history) && history.some(entry => matches(entry.source) && matches(entry.destination) &&
    Array.isArray(entry.connections) && entry.connections.includes(stamp));
}

function checkReconnect(service: ServiceDefinition, conn: Connection, target?: string, row?: any) {
  if (connectionBindings.get(service)?.(conn) === false) {
    if (target && row && archivedSession(service, conn, target, row)) return true;
    throw badRequest('The original sign-in method or plugin source has changed. Create a new connection.');
  }
}

// Legacy consumers stored the site in the credential bundle. Only compare it
// locally, and derive the replacement identity from the live, approved session.
function checkSwitch(owner: string, service: ServiceDefinition, previous: Connection, method: string, cfg: Record<string, any>) {
  if (sessionBinding(service, method)?.consumer && previous.config.sourceBinding === undefined) {
    const origin = previous.credentials?.origin;
    checkLinkedSite(service, { ...previous, config: { origin } }, method, cfg);
    if (cfg.browserPeer) throw badRequest('Choose a local connection for the original account');
    const session = linkedSession(owner, service, { ...previous, config: cfg }, loadConnection);
    const parent = session && loadConnection(owner, session.id).conn;
    if (!parent?.account?.id || parent.account.id !== previous.account?.id ||
        parent.account.id !== new URL(origin).host + ':' + parent.credentials.session?.subject)
      throw badRequest('Choose a connection for the original account');
    return parent.account;
  }
  checkLinkedSite(service, previous, method, cfg);
}

function publicConfig(fields: Field[] | undefined, configValues: Record<string, any>) {
  const out: Record<string, any> = {};
  for (const f of fields ?? []) if (f.type !== 'secret' && configValues[f.key] !== undefined) out[f.key] = configValues[f.key];
  return out;
}

export function resolveBaseUrl(service: ServiceDefinition, conn: Connection): string | undefined {
  const b = typeof service.baseUrl === 'function' ? service.baseUrl(conn) : service.baseUrl;
  return b || undefined;
}

export function toView(r: any): ConnectionView {
  const conn = rowToConnection(r);
  if (r.peer_id) {
    let peer: any; let remote: any;
    try { peer = getPeer(r.peer_id); remote = peerConnection(r.user_id, r.peer_id, r.remote_connection_id); } catch {}
    const unavailable = !peer?.online || !remote || remote.status !== 'ok';
    return { kind: r.kind ?? 'http', bindingRevision: httpBinding(r, remote), readOnly: true, canRemove: !remote, id: conn.id, name: conn.name, serviceId: conn.serviceId,
      icon: remote?.icon, connectionPolicyLabels: remote?.connectionPolicyLabels, serviceName: remote?.serviceName ?? conn.serviceId.split('/').at(-1)!.split('-').map(part => part.charAt(0).toUpperCase() + part.slice(1)).join(' '), methodId: 'shared', methodName: 'Shared connection', account: null, config: {},
      status: unavailable ? 'unavailable' : 'ok', statusMessage: !remote ? 'This connection is no longer shared with you' : !peer?.online ? `${peer.name} is offline` : remote.status !== 'ok' ? 'The connection is unavailable on its peer' : null,
      baseUrl: null, hasOpenapi: !!remote?.hasOpenapi, hasWebSocket: !!remote?.hasWebSocket, redirectUri: null,
      createdAt: r.created_at, updatedAt: r.updated_at, lastUsedAt: r.last_used_at,
      peer: { id: r.peer_id, name: peer?.name ?? r.peer_id, ...(remote ? { connectionName: remote.name } : {}), ...(peer?.url ? { consoleUrl: peer.url } : {}), online: !!peer?.online, lastSeenAt: peer?.lastSeenAt ?? null } };
  }
  const service = plugins.service(conn.serviceId);
  const method = service && boundMethod(service, conn);
  let baseUrl: string | null = null;
  try {
    baseUrl = (service && resolveBaseUrl(service, conn)) ?? null;
  } catch {}
  const unavailable = !service ? 'The plugin providing this service is not active' : !method ? 'This sign-in method is no longer offered' : null;
  return {
    bindingRevision: r.binding_revision,
    connectionPolicies: effectiveConnectionPolicies(r),
    connectionPolicyLabels: service?.connectionPolicies?.map(({ key, label }) => ({ key, label })),
    browserProfile: r.browser_profile_id ? browserProfileView(r.user_id, r.browser_profile_id) : undefined,
    credential: r.credential_id ? (() => { const source = getCredential(r.user_id, r.credential_id); return { id: source.id, name: source.name, kind: source.kind, version: source.version }; })() : null,
    reusable: !!method?.reusable && (method.reusable.kind !== 'oauth' || (service?.kind !== 'mcp' && !service?.websocket)),
    credentialProvider: !!method?.credentialProvider,
    readOnly: false,
    id: conn.id,
    kind: r.kind ?? 'http',
    name: conn.name,
    serviceId: conn.serviceId,
    icon: service?.icon,
    serviceName: service?.name ?? conn.serviceId,
    methodId: conn.methodId,
    methodName: method?.name ?? conn.methodId,
    account: conn.account ?? null,
    config: publicConfig(method?.fields, conn.config),
    status: unavailable ? 'unavailable' : r.credential_id && getCredential(r.user_id, r.credential_id).status !== 'ok' ? 'error' : r.status,
    statusMessage: unavailable ?? (r.credential_id && getCredential(r.user_id, r.credential_id).status !== 'ok' ? 'Shared credential needs reconnection' : r.status_message),
    baseUrl,
    hasOpenapi: !!service?.openapi,
    ...(service && (service.localOperations || localOperations.has(service)) ? { hasLocalOperations: true } : {}),
    hasWebSocket: !!service?.websocket,
    redirectUri: r.redirect_uri ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastUsedAt: r.last_used_at,
    peer: null,
  };
}

export function listConnections(userId: string, only?: string[] | null): ConnectionView[] {
  syncPeerConnections(userId);
  return all('SELECT * FROM connections WHERE user_id = ? ORDER BY service_id, name COLLATE NOCASE', userId)
    .filter((r) => !only || only.includes(r.id))
    .map(row => { const view = toView(row); if (only) delete view.browserProfile; return view; });
}

/** Looks a connection up by id or name. */
export function getConnectionRow(userId: string, ref: string): any {
  syncPeerConnections(userId);
  const r = storedConnection(userId, ref);
  if (!r) throw notFound(`Connection "${ref}" not found`);
  return r;
}

// Canonical IDs take precedence over names when a name collides with an ID.
function storedConnection(userId: string, ref: string) {
  return one('SELECT * FROM connections WHERE user_id = ? AND (id = ? OR name = ?) ORDER BY (id = ?) DESC LIMIT 1', userId, ref, ref, ref);
}

function attentionMethod(method: AuthMethod, id: string): AuthMethod {
  const wrapped = { ...method };
  for (const key of ['authorize', 'token', 'authenticateWebSocket'] as const) {
    const fn = method[key]; if (!fn) continue;
    (wrapped as any)[key] = async (...args: any[]) => {
      try { const result = await (fn as any).apply(method, args); authenticationRecovered(id); return result; }
      catch (error) { authenticationFailed(id, error); throw error; }
    };
  }
  return wrapped;
}
export function loadConnection(userId: string, ref: string, management = false) {
  const row = getConnectionRow(userId, ref);
  if (row.peer_id) throw new HttpError(500, 'Peer connections must be executed through the peer transport');
  const conn = rowToConnection(row);
  const service = plugins.service(conn.serviceId);
  if (!service) throw new HttpError(503, `Service "${conn.serviceId}" is not available (its plugin is not active)`);
  const rawMethod = boundMethod(service, conn);
  const method = rawMethod && credentialMethod(userId, rawMethod);
  if (!method) throw new HttpError(503, `Sign-in method "${conn.methodId}" is no longer offered by ${service.name}`);
  if (row.credential_id && !management) assertBinding(row, conn, method);
  if (row.credential_id && method.reusable?.kind === 'oauth' && !management) {
    const auth = method;
    const fixed = fixedIssuer(auth);
    const source = () => { const sourceRow = getCredential(userId, row.credential_id); return { sourceRow, ...sourceConnection(sourceRow) }; };
    const token: NonNullable<AuthMethod['token']> = async (_conn, opts) => {
      const current = fixed ? { sourceRow:getCredential(userId,row.credential_id), method:auth, conn:_conn } : source();
      if (fixed) {
        const link = _conn.config.fixedLink;
        const record = current.sourceRow;
        if (!link || record.id !== link.id || record.service_id !== link.service || record.method_id !== 'oauth' ||
            record.account_id !== link.account || record.status !== 'ok' || _conn.id !== row.id)
          throw new HttpError(403, 'The shared OAuth source changed');
        assertBinding(row, _conn, auth);
      }
      // Source bundles can carry several API audiences. Project a token through the consumer's method/config.
      const issuer = auth.credentialConsumer ? auth : current.method;
      const issuerConnection = auth.credentialConsumer ? { ..._conn, credentials: importCredential(auth, decrypt(current.sourceRow.credentials_enc)) } : current.conn;
      if (!issuer.token) throw badRequest('Shared OAuth provider cannot issue tokens');
      try {
        let expected = current.sourceRow;
        const persist = (value: any) => { replaceCredential(expected, exportCredential(issuer, value)); expected = getCredential(userId, expected.id); };
        const result = await credentialCall(userId, issuer, issuerConnection.config, () => fixed ? fixed(issuerConnection, opts) : issuer.token!(issuerConnection, { ...opts, persistCredentials: persist }));
        if (result.credentials !== undefined) persist(result.credentials);
        return { ...result, credentials: undefined };
      } catch (error: any) {
        authenticationFailed(row.id, error);
        if (error.code === 'invalid_grant' && run("UPDATE credentials SET status = 'error', status_message = 'OAuth authorization expired or revoked' WHERE id = ? AND version = ?", row.credential_id, current.sourceRow.version).changes) notifyCredential(row.credential_id, true, false);
        if (error instanceof HttpError) throw error;
        throw new HttpError(502, error.code === 'invalid_grant' ? 'The shared OAuth authorization expired or was revoked; reconnect it' : 'Could not refresh the shared OAuth authorization');
      }
    };
    const shared: AuthMethod = { ...auth, token, async authorize(req, target, opts) {
      if (!auth.reusable?.allowRequest?.(req, target)) throw new HttpError(403, 'Request exceeds this connection permission boundary');
      const issued = await token(target, opts);
      const credentials = importCredential(auth, decrypt(getCredential(userId, row.credential_id).credentials_enc));
      if (!covers(auth, credentials, target.config)) throw new HttpError(403, 'Refreshed credentials do not preserve this connection permissions');
      await auth.reusable!.applyToken!(req, { ...target, credentials }, issued);
      if (!auth.reusable?.allowRequest?.(req, { ...target, credentials })) throw new HttpError(403, 'The provider changed the request outside this connection boundary');
    } };
    if (fixed) delete shared.token;
    return { row, conn, service, method: attentionMethod(shared, row.id) };
  }
  if (!row.credential_id && method.reusable?.kind === 'oauth') {
    const auth = method;
    const enforce = (request: import('./plugins/api.ts').OutgoingRequest, target: Connection, credentials: any) => {
      const r = auth.reusable!;
      const required = r.requiredScopes?.(target.config) ?? [];
      const granted = r.grantedScopes?.(credentials) ?? [];
      const broader = r.coversScopes ? !r.coversScopes(required, granted) : granted.some(scope => !required.includes(scope));
      if (broader && !r.allowRequest?.(request, { ...target, credentials })) throw new HttpError(403, 'Request exceeds this connection permission boundary');
    };
    const guarded: AuthMethod = { ...auth, async authorize(req, target, opts) {
      enforce(req, target, target.credentials);
      const updated = await auth.authorize(req, target, opts);
      // Retain rotated refresh tokens even when a broader grant makes the requested operation unsafe.
      if (updated?.credentials !== undefined) saveCredentials(row.id, updated.credentials);
      enforce(req, target, updated?.credentials ?? target.credentials);
    } };
    return { row, conn, service, method: attentionMethod(guarded, row.id) };
  }
  return { row, conn, service, method: attentionMethod(method, row.id) };
}

export function renameConnection(userId: string, ref: string, name: string) {
  const row = getConnectionRow(userId, ref);
  name = typeof name === 'string' ? name.trim() : '';
  if (!NAME.test(name)) throw badRequest('Names may contain letters, digits, ".", "_", "@", "+" and "-"');
  if (one('SELECT 1 FROM connections WHERE user_id = ? AND name = ? AND id != ?', userId, name, row.id)) throw badRequest('You already have a connection with that name');
  run('UPDATE connections SET name = ?, updated_at = ? WHERE id = ?', name, now(), row.id);
  return toView(one('SELECT * FROM connections WHERE id = ?', row.id));
}

export async function deleteConnection(userId: string, ref: string) {
  const row = getConnectionRow(userId, ref);
  if (row.peer_id) {
    let shared = false;
    try { peerConnection(userId, row.peer_id, row.remote_connection_id); shared = true; } catch {}
    if (shared) throw new HttpError(403, 'This connection is still shared by its peer');
    connectionChanged(row.id);
    run('DELETE FROM connections WHERE id = ?', row.id);
    errorRevisions.delete(row.id);
    run('UPDATE saved_calls SET connection_id = NULL WHERE connection_id = ?', row.id);
    return;
  }
  for (const flow of all('SELECT id FROM connect_flows WHERE user_id = ? AND connection_id = ?', userId, row.id)) await cancelFlow(flow.id, { id: userId } as User, true);
  connectionChanged(row.id);
  const conn = rowToConnection(row);
  const service = plugins.service(conn.serviceId);
  const method = service && findMethod(service, conn.methodId);
  const guard = service && deletionGuards.get(service);
  if (disconnecting.has(row.id)) throw new HttpError(409, 'Disconnect in progress');
  if (guard) disconnecting.add(row.id);
  try {
    const registration = plugins.services.get(row.service_id);
    if (guard) {
      if (!registration || !row.binding_revision) throw new HttpError(409, 'Missing binding');
      await guard(userId, conn, bindingStorageKey(registration.pluginId, row));
      const live = one('SELECT binding_revision FROM connections WHERE id=? AND user_id=?', row.id, userId);
      if (live?.binding_revision !== row.binding_revision || plugins.services.get(row.service_id) !== registration)
        throw new HttpError(409, 'Connection changed');
    } else {
      await method?.beforeDelete?.(conn, registration && row.binding_revision
        ? { storageKey: bindingStorageKey(registration.pluginId, row) } : undefined);
      try {
        if (!row.credential_id) await method?.revoke?.(conn);
      } catch (e: any) {
        console.warn(`revoke failed for ${conn.id}: ${e.message}`);
      }
    }
    run('DELETE FROM connections WHERE id = ?', row.id);
  } finally {
    if (guard) disconnecting.delete(row.id);
  }
  errorRevisions.delete(row.id);
  run('UPDATE saved_calls SET connection_id = NULL WHERE connection_id = ?', row.id);
  if (row.browser_profile_id) await collectBrowserProfile(row.browser_profile_id);
}

export function saveCredentials(id: string, credentials: unknown) {
  authenticationRecovered(id);
  const linked = one('SELECT credential_id, user_id, credentials_enc FROM connections WHERE id = ?', id);
  if (linked?.credential_id) { replaceCredential(getCredential(linked.user_id, linked.credential_id), exportCredential(loadConnection(linked.user_id, id, true).method, credentials)); return; }
  run(`UPDATE connections SET credentials_enc = ?, updated_at = ? WHERE id = ?`, encrypt(credentials), now(), id);
  credentialsChanged(id, !isDeepStrictEqual(decrypt(linked?.credentials_enc), credentials));
}

const errorRevisions = new Map<string, number>();

export function markError(id: string, message: string) {
  const result = run(`UPDATE connections SET status = 'error', status_message = ?, updated_at = ? WHERE id = ?`, message.slice(0, 500), now(), id);
  if (result.changes) {
    errorRevisions.set(id, (errorRevisions.get(id) ?? 0) + 1);
    connectionHealthChanged();
  }
}

/** Capture the error an operation can resolve; an older success must not erase a newer failure. */
export function trackConnectionHealth(id: string): () => void {
  const previous = one('SELECT status, status_message FROM connections WHERE id = ?', id);
  const revision = errorRevisions.get(id) ?? 0;
  return () => {
    if (!previous || !['ok', 'error'].includes(previous.status) || (previous.status === 'ok' && !previous.status_message) || (errorRevisions.get(id) ?? 0) !== revision) return;
    const row = one(`UPDATE connections SET status = 'ok', status_message = NULL, updated_at = ?
      WHERE id = ? AND status IN ('ok', 'error') AND status_message IS ?
      RETURNING service_id, method_id, peer_id`, now(), id, previous.status_message);
    if (!row) return;
    connectionHealthChanged();
    const service = !row.peer_id && plugins.service(row.service_id);
    const provider = service && findMethod(service, row.method_id)?.credentialProvider;
    if (provider) recoverSourceSignInErrors(new Map([[id, provider.format]]));
  };
}

/**
 * Only fresh provider evidence can resolve the source prompt. Never use the
 * last cached peer catalogue here: it can predate the sign-in failure.
 * Keys are local connection IDs, including per-user handles for peer sources.
 */
export function recoverSourceSignInErrors(sources: ReadonlyMap<string, string>) {
  if (!sources.size) return;
  const rows = all(`SELECT * FROM connections WHERE peer_id IS NULL AND status = 'error' AND status_message = ?
    AND NOT EXISTS (SELECT 1 FROM connection_attention WHERE connection_id = connections.id AND updated_at > connections.updated_at)`, SOURCE_SIGN_IN_REQUIRED);
  for (const row of rows) {
    const service = plugins.service(row.service_id);
    const consumer = service && findMethod(service, row.method_id)?.credentialConsumer;
    if (!consumer) continue;
    let ref: unknown;
    try {
      const shared = row.credential_id ? getCredential(row.user_id, row.credential_id) : undefined;
      if (shared && shared.status !== 'ok') continue;
      ref = connectionConfig(row, shared)[consumer.field];
    } catch { continue; } // A missing or unreadable binding cannot establish recovery.
    if (typeof ref !== 'string') continue;
    const source = storedConnection(row.user_id, ref);
    if (!source || sources.get(source.id) !== consumer.format) continue;
    if (source.peer_id && !userCanUsePeer(row.user_id, source.peer_id)) continue;
    run("UPDATE connections SET status = 'ok', status_message = NULL, updated_at = ? WHERE id = ?", now(), row.id);
    authenticationRecovered(row.id);
    connectionHealthChanged();
  }
}

/** Recover pre-fix status rows only when the latest recorded operation proves later recovery. */
export function recoverHistoricalConnectionErrors() {
  return run(`UPDATE connections SET status = 'ok', status_message = NULL, updated_at = ?
    WHERE peer_id IS NULL AND status = 'error'
      AND NOT EXISTS (SELECT 1 FROM credentials WHERE id = connections.credential_id AND status != 'ok')
      AND EXISTS (SELECT 1 FROM audit_log AS activity
        WHERE activity.id = (SELECT id FROM audit_log WHERE user_id = connections.user_id AND connection_id = connections.id ORDER BY created_at DESC, id DESC LIMIT 1)
          AND activity.status BETWEEN 200 AND 299 AND activity.error IS NULL
          AND activity.created_at - MAX(COALESCE(activity.duration_ms, 0), 0) > connections.updated_at)`, now()).changes;
}

export function touch(id: string) {
  run('UPDATE connections SET last_used_at = ? WHERE id = ?', now(), id);
}

// --- per-connection lock so concurrent requests do not refresh the same token twice ---

const locks = new Map<string, Promise<unknown>>();

export function withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  id = one('SELECT credential_id FROM connections WHERE id = ?', id)?.credential_id ?? id;
  const prev = locks.get(id) ?? Promise.resolve();
  const p = prev.then(fn, fn);
  const tail = p.catch(() => {});
  locks.set(id, tail);
  tail.then(() => locks.get(id) === tail && locks.delete(id));
  return p;
}

// --- connect flows ---

export interface ServiceView {
  connectionPolicies?: ServiceDefinition['connectionPolicies'];
  kind: 'http' | 'mcp';
  id: string;
  name: string;
  description?: string;
  icon?: string;
  docsUrl?: string;
  pluginId: string;
  methods: { id: string; name: string; description?: string; fields: Field[]; unavailable?: string; redirect: boolean; deviceVerification?: boolean; browserProfile?: boolean; reusable?: boolean }[];
  peer?: { id: string; name: string; online: boolean };
}

export function listServices(userId?: string): ServiceView[] {
  const local = [...plugins.services.values()]
    .map(({ service: s, pluginId }) => ({
      kind: s.kind ?? 'http',
      id: s.id,
      name: s.name,
      description: s.description,
      icon: s.icon,
      docsUrl: s.docsUrl,
      connectionPolicies: s.connectionPolicies,
      pluginId,
      methods: s.authMethods.filter((m) => !m.hidden).map((m) => ({ id: m.id, name: m.name, description: m.description, fields: m.fields ?? [], unavailable: m.unavailable, redirect: !!m.callback, ...(m.deviceVerification ? { deviceVerification: true } : {}), browserProfile: !!m.browserProfile && !m.browserProfile.freshLocal, reusable: !!m.reusable && (m.reusable.kind !== 'oauth' || (s.kind !== 'mcp' && !s.websocket)) })),
    }))
  return local.sort((a, b) => a.name.localeCompare(b.name));
}

export type FlowResult =
  | { status: 'connected'; connection: ConnectionView }
  /** `manual`: the provider redirects to a URI other than Switchboard's; the user pastes the address it sent them to. */
  | { status: 'redirect'; flowId: string; url: string; manual?: boolean }
  | { status: 'device'; flowId: string; device: DeviceAuthorization & { interval: number } };

function validateConfig(method: AuthMethod, input: Record<string, any>, previous?: Record<string, any>) {
  const out: Record<string, any> = {};
  for (const f of method.fields ?? []) {
    let v = input[f.key];
    // Secrets left empty on reconnect keep their previous value.
    if ((v === undefined || v === '') && f.type === 'secret' && previous?.[f.key] !== undefined) v = previous[f.key];
    if (v === undefined || v === '') v = f.default;
    if (f.type === 'boolean') v = v === true || v === 'true';
    else if (v !== undefined && v !== null) v = f.type === 'folder' ? String(v) : String(v).trim();
    if (f.required && (v === undefined || v === '')) throw badRequest(`${f.label} is required`);
    if (f.type === 'select' && v && f.options && !f.options.some((o) => o.value === v)) throw badRequest(`Invalid value for ${f.label}`);
    if (f.type === 'url' && v) {
      try {
        new URL(v);
      } catch {
        throw badRequest(`${f.label} must be a URL`);
      }
    }
    if (v !== undefined && v !== '') out[f.key] = v;
  }
  return out;
}

const missingReconnectIdentity = 'Switchboard can’t verify the original provider account. Use Connect to add a separate connection, then update anything that uses the old one.';

function usesProviderBrowser(method: AuthMethod) {
  return !method.browserProfile && (!!method.callback || !!method.deviceVerification);
}

export async function startConnect(
  user: User,
  input: { service: string; method?: string; config?: Record<string, any>; name?: string; connection?: string; redirectUri?: string; credentialId?: string; independent?: boolean; browserProfileId?: string; browserProfileName?: string },
  entry: { localBrowserRequest?: boolean; consoleSession?: boolean } = {},
): Promise<FlowResult | { status?: never; stage: 'handoff_unavailable' | 'denied' }> {
  const existingRow = input.connection ? getConnectionRow(user.id, input.connection) : undefined;
  const remoteParsed = existingRow?.peer_id
    ? parseRemoteServiceId(existingRow.service_id)
    : parseRemoteServiceId(existingRow?.service_id ?? input.service ?? '');
  if (existingRow?.peer_id || remoteParsed) throw new HttpError(403, 'Create and manage peer connections on the peer, then explicitly share them');
  let existing: Connection | undefined;
  if (input.connection) existing = rowToConnection(getConnectionRow(user.id, input.connection));
  const serviceId = existing?.serviceId ?? input.service;
  const service = plugins.service(serviceId);
  if (!service) throw badRequest(`Unknown service "${serviceId}"`);
  const methodId = input.method ?? existing?.methodId ?? service.authMethods.find((m) => !m.hidden && !m.unavailable)?.id;
  const method = methodId ? findMethod(service, methodId) : undefined;
  if (!method) throw badRequest(`Unknown sign-in method "${methodId}"`);
  // A reused method ID does not make archived credentials compatible.
  const restoring = existing && checkReconnect(service, existing, method.id, existingRow);
  const switching = !!existing && (restoring || existing.methodId !== method.id);
  if (switching && (method.hidden || input.credentialId || input.browserProfileId || input.browserProfileName !== undefined))
    throw badRequest('Choose an available method and sign in independently');
  if (method.ownerBootstrap) {
    // Preflight ships without a provider. Stop before reserving a profile or calling plugin code.
    const { acknowledgementField } = method.ownerBootstrap;
    const acknowledged = method.fields?.some(field => field.key === acknowledgementField && field.type === 'boolean') &&
      Object.hasOwn(input.config ?? {}, acknowledgementField) && input.config?.[acknowledgementField] === true;
    const fresh = method.browserProfile?.freshLocal && !existingRow &&
      input.browserProfileId === undefined && input.browserProfileName === undefined && input.credentialId === undefined;
    if (!entry.consoleSession || !entry.localBrowserRequest || requestOrigin.getStore() || !fresh || !acknowledged) {
      return { stage: 'denied' };
    }
    return { stage: 'handoff_unavailable' };
  }
  if (method.unavailable) throw badRequest(method.unavailable);
  if (method.browserProfile?.freshLocal) {
    if (!entry.localBrowserRequest || requestOrigin.getStore()) throw new HttpError(403, 'Use Switchboard on this device to start browser sign-in');
    const verifiedReconnect = method.browserProfile.verifyReconnectAccount && existing?.methodId===method.id &&
      existingRow?.browser_profile_id && existingRow.account_id;
    if ((existing && !switching && !verifiedReconnect) || input.browserProfileId || input.browserProfileName !== undefined || input.credentialId) {
      throw badRequest('This sign-in requires a fresh browser profile');
    }
  }
  if (existingRow && usesProviderBrowser(method) && !existingRow.account_id) {
    const scope = existing?.serviceId === 'mcp' && existing.methodId === 'oauth' ? existing.credentials?.requiredScope : undefined;
    if (typeof scope === 'string' && scope.length <= 8192 && /^[!#-\[\]-~]+(?: +[!#-\[\]-~]+)*$/.test(scope)) {
      throw badRequest(`Switchboard can’t verify the original provider account. Choose Connect → MCP server → OAuth and enter the same MCP endpoint and client settings. Under Advanced → Scopes, add ${scope} alongside any existing scopes. After approval, update anything that uses the old connection.`);
    }
    throw badRequest(missingReconnectIdentity);
  }
  if (existingRow) connectionChanged(existingRow.id);
  if (input.browserProfileId && !method.browserProfile) throw badRequest('This sign-in method does not support browser profiles');
  if (existingRow && !switching && method.browserProfile) { registerBrowserProfile(existingRow, method, plugins.services.get(service.id)!.pluginId); existing!.browserProfileId = existingRow.browser_profile_id; }
  const sameMethod = existing && !switching;
  const requestedCredential = switching || input.independent ? undefined : input.credentialId ?? existingRow?.credential_id;
  if (existingRow?.credential_id && input.credentialId && input.credentialId !== existingRow.credential_id) throw badRequest('Make this connection independent before changing its credential');
  const source = requestedCredential ? getCredential(user.id, requestedCredential) : undefined;
  if (!switching && input.independent && existingRow?.credential_id && method.reusable?.kind !== 'oauth') throw badRequest('Use Make independent for static credentials');
  const previous = sameMethod ? { ...(source ? decrypt(source.config_enc) : {}), ...existing!.config } : undefined;
  const inputConfig = { ...(input.config ?? {}) };
  if (source) for (const key of JSON.parse(source.config_keys)) if (inputConfig[key] === '' || inputConfig[key] === undefined) delete inputConfig[key];
  const cfg = validateConfig(method, source ? { ...decrypt(source.config_enc), ...importCredential(method, decrypt(source.credentials_enc)), ...inputConfig } : inputConfig, previous);
  if (method.fields?.some(f=>f.key==='browserConnection' && f.credentialFormat?.startsWith('routes/')) &&
      getConnectionRow(user.id,cfg.browserConnection).peer_id) {
    const {bindPeerSession}=await import('./plugins/sandbox/peer-session.ts');
    await bindPeerSession(user.id,service,cfg,method.id);
  } else bindSessionLink(user.id, service, cfg, loadConnection, method.id);
  if (switching) checkSwitch(user.id, service, existing!, method.id, cfg);
  if (source) {
    const candidate = { ...existing, id: existing?.id ?? '', name: existing?.name ?? '', serviceId, methodId: method.id, config: cfg, credentials: importCredential(method, decrypt(source.credentials_enc)) } as Connection;
    assertCompatible(source, candidate, method);
    cfg.__credentialScopes = [...new Set([...(method.reusable?.grantedScopes?.(candidate.credentials) ?? []), ...(method.reusable?.requiredScopes?.(cfg) ?? []), ...all('SELECT id FROM connections WHERE credential_id = ?', source.id).flatMap(row => { const loaded = loadConnection(user.id, row.id, true); return loaded.method.reusable?.requiredScopes?.(loaded.conn.config) ?? []; })])];
    cfg.__credentialRequest = { id: source.id, version: source.version, reuseOnly: source.status === 'ok' && !!input.credentialId && !existingRow?.credential_id && covers(method, candidate.credentials, cfg) };
  }
  if (input.independent || switching) cfg.__credentialRequest = { independent: true };
  if (input.name && !NAME.test(input.name.trim())) throw badRequest('Names may contain letters, digits, ".", "_", "@", "+" and "-"');
  // Checked now so a redirect or device flow does not fail at the very end.
  if (input.name && one('SELECT 1 FROM connections WHERE user_id = ? AND name = ? AND id != ?', user.id, input.name.trim(), existing?.id ?? '')) {
    throw badRequest('You already have a connection with that name');
  }

  const redirectUri = checkRedirectUri(input.redirectUri, method);

  const flowId = randomToken(24);
  const browserProfile = method.browserProfile ? await reserveBrowserProfile(user.id, plugins.services.get(service.id)!.pluginId, flowId, switching ? undefined : existingRow?.browser_profile_id, input.browserProfileId, input.browserProfileName) : undefined;
  const args: ConnectArgs = { browserProfile, config: cfg, callbackUrl: redirectUri ?? callbackUrl(), state: flowId, connection: switching ? undefined : existing };
  bridgeOwners.set(args,user.id);
  const reuseOnly = cfg.__credentialRequest?.reuseOnly;
  let step: ConnectStep | undefined;
  try {
    step = reuseOnly ? { credentials: importCredential(method, decrypt(source!.credentials_enc)), account: await method.reusable!.validate!({ ...existing, id: existing?.id ?? '', name: existing?.name ?? '', serviceId, methodId: method.id, config: cfg, credentials: importCredential(method, decrypt(source!.credentials_enc)) } as Connection) } : await callPlugin(() => credentialCall(user.id, method, cfg, () => method.connect(args)));
    return await handleStep(user, step, { flowId, service, method, cfg, switchFrom: switching ? {method:existing!.methodId,revision:existingRow.binding_revision,archive:restoring ? connectionStamp(existingRow) : undefined} : undefined, name: input.name?.trim(), connectionId: existing?.id, redirectUri });
  } catch (error) { await releaseBrowserFlow(flowId); if (step && 'pending' in step) await method.cancel?.(step.pending); throw error; }
}

/**
 * Some providers only allow redirect URIs that cannot point at Switchboard (often localhost). Sign-in
 * then sends the browser there, and the user pastes that address back to complete it.
 */
function checkRedirectUri(value: string | undefined, method: AuthMethod): string | undefined {
  const v = value?.trim();
  if (!v || v === callbackUrl()) return undefined;
  if (!method.callback) throw badRequest('This sign-in method does not use a redirect URI');
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw badRequest('The redirect URI must be an absolute URL, e.g. http://localhost:8080/callback');
  }
  if (!/^https?:$/.test(u.protocol)) throw badRequest('The redirect URI must start with http:// or https://');
  if (u.hash) throw badRequest('The redirect URI cannot have a #fragment');
  return v;
}

interface FlowInfo {
  switchFrom?: {method:string;revision:string;archive?:string};
  initial?: {id:string; revision:string; commit:()=>void};
  flowId: string;
  service: ServiceDefinition;
  method: AuthMethod;
  cfg: Record<string, any>;
  name?: string;
  connectionId?: string;
  redirectUri?: string;
}

/** Apply the same contract to initial presentations and updates from poll(). */
function validateDevice(device: DeviceAuthorization): DeviceAuthorization & { interval: number } {
  if (!device || typeof device !== 'object') throw badRequest('Invalid device authorization');
  const qr = device.qrCode !== undefined, browser = device.browser !== undefined;
  if (qr) {
    if (typeof device.qrCode !== 'string' || !device.qrCode || device.qrCode.length > 4096 ||
      browser || device.userCode !== undefined || device.verificationUri !== undefined || device.verificationUriComplete !== undefined ||
      (device.qrExpiresAt !== undefined && (!Number.isFinite(device.qrExpiresAt) || device.qrExpiresAt <= 0))) throw badRequest('Invalid QR pairing data');
  } else if (browser) {
    if (device.browser !== true || typeof device.instructions !== 'string' || !device.instructions.trim() ||
      device.userCode !== undefined || device.verificationUri !== undefined || device.verificationUriComplete !== undefined || device.qrExpiresAt !== undefined) throw badRequest('Invalid browser sign-in data');
  } else if (typeof device.userCode !== 'string' || !device.userCode || typeof device.verificationUri !== 'string' || !device.verificationUri || device.qrExpiresAt !== undefined) {
    throw badRequest('Invalid device code data');
  }
  if ('instructions' in device && device.instructions !== undefined && (typeof device.instructions !== 'string' || device.instructions.length > 1000)) throw badRequest('Invalid pairing instructions');
  if ((device.expiresIn !== undefined && (!Number.isFinite(device.expiresIn) || device.expiresIn <= 0)) ||
    (device.interval !== undefined && (!Number.isFinite(device.interval) || device.interval <= 0))) throw badRequest('Invalid device authorization timing');
  return { ...device, interval: device.interval ?? 5 };
}

async function handleStep(user: User, step: ConnectStep, f: FlowInfo): Promise<FlowResult> {
  if ('redirect' in step) {
    saveFlow(user, f, 'redirect', step.pending, 15 * 60);
    return { status: 'redirect', flowId: f.flowId, url: step.redirect, ...(f.redirectUri ? { manual: true } : {}) };
  }
  if ('device' in step) {
    const device = validateDevice(step.device);
    const expiresIn = step.device.expiresIn ?? 900;
    saveFlow(user, f, 'device', step.pending, expiresIn);
    return { status: 'device', flowId: f.flowId, device };
  }
  const initialize = localInitializers.get(f.service);
  if (initialize && !f.connectionId) {
    const registration = plugins.services.get(f.service.id);
    if (registration?.service !== f.service) throw badRequest('Service changed during connection');
    const id = randomId('c'), revision = randomToken();
    const key = bindingStorageKey(registration.pluginId, {id, service_id:f.service.id, binding_revision:revision});
    const commit = await initialize(user.id, id, key);
    if (plugins.services.get(f.service.id) !== registration) throw badRequest('Service changed during initialization');
    f.initial = {id,revision,commit};
  }
  const connection = storeConnection(user, f, step);
  void releaseBrowserFlow(f.flowId);
  return { status: 'connected', connection };
}

function saveFlow(user: User, f: FlowInfo, kind: string, pending: unknown, ttlSecs: number) {
  assertOriginActive();
  browserFlowDeadline(f.flowId, now() + ttlSecs * 1000);
  run(
    `INSERT INTO connect_flows (id, user_id, service_id, method_id, connection_id, name, config_enc, pending_enc, kind, expires_at, created_at, redirect_uri, origin_key, redirect_override)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    f.flowId, user.id, f.service.id, f.method.id, f.connectionId ?? null, f.name ?? null, encrypt(f.switchFrom ? {...f.cfg,__switchFrom:f.switchFrom} : f.cfg), encrypt(pending ?? null), kind, now() + ttlSecs * 1000, now(), f.redirectUri ?? callbackUrl(), originKey(), f.redirectUri ?? null,
  );
}

function loadFlow(flowId: string, kind: string) {
  const r = one('SELECT * FROM connect_flows WHERE id = ? AND kind = ?', flowId, kind);
  if (!r || (r.origin_key ?? 'local') !== originKey() || r.expires_at < now()) throw badRequest('This sign-in attempt has expired. Please try again.');
  const service = plugins.service(r.service_id);
  const method = service && findMethod(service, r.method_id);
  if (!service || !method) throw badRequest('The service is no longer available');
  const {__switchFrom:switchFrom,...cfg} = decrypt(r.config_enc) ?? {};
  return { r, service, method, cfg, switchFrom, pending: decrypt(r.pending_enc) };
}

function existingConn(userId: string, connectionId: string | null, service:ServiceDefinition, method:AuthMethod) {
  if (!connectionId) return undefined;
  const row = one('SELECT * FROM connections WHERE id = ? AND user_id = ?', connectionId, userId);
  if (!row) throw badRequest('The connection was deleted during sign-in');
  const conn = rowToConnection(row);
  checkReconnect(service,conn);
  if (conn.methodId !== method.id) throw badRequest('Connection changed during sign-in');
  return conn;
}

const completingRedirects = new Set<string>();

/** Completes a redirect flow after verifying its initiating user. */
export async function completeRedirect(
  flowId: string, params: Record<string, string>, user: User, onFailure?: (error: unknown) => void,
): Promise<ConnectionView> {
  if (one('SELECT 1 FROM connect_flows WHERE id = ? AND peer_id IS NOT NULL', flowId)) throw badRequest('Legacy peer sign-in is no longer supported; sign in on the peer');
  const { r, service, method, cfg, pending, switchFrom } = loadFlow(flowId, 'redirect');
  if (r.user_id !== user.id) throw badRequest('This sign-in was started by another user');
  if (completingRedirects.has(flowId)) throw badRequest('This sign-in is already being completed');
  completingRedirects.add(flowId);
  try {
    // MCP validates the issuer even on denied-consent callbacks.
    if (params.error && service.kind !== 'mcp') throw pluginFailure(badRequest('Sign-in could not be completed.'), params.error);
    if (!method.callback) throw badRequest('This method does not support redirects');
    const connection = switchFrom ? undefined : existingConn(user.id, r.connection_id, service, method);
    // The token request must name the same redirect URI as the authorization request.
    const redirect = r.redirect_uri ?? callbackUrl();
    const result = await callPlugin(() => credentialCall(user.id, method, cfg, () => method.callback!({ config: cfg, callbackUrl: redirect, state: flowId, pending, params, connection, browserProfile: flowBrowserProfile(flowId) })));
    loadFlow(flowId, 'redirect');
    return storeConnection(user, { flowId, service, method, cfg, switchFrom, name: r.name ?? undefined, connectionId: r.connection_id ?? undefined, redirectUri: r.redirect_override ?? undefined }, result);
  } catch (error) {
    if (one('SELECT 1 FROM connect_flows WHERE id = ?', flowId)) {
      // Revalidate diagnostic ownership while the flow is still active, before cleanup.
      onFailure?.(error);
      run('DELETE FROM connect_flows WHERE id = ?', flowId);
      await method.cancel?.(pending);
    }
    throw error;
  } finally {
    run('DELETE FROM connect_flows WHERE id = ?', flowId);
    invalidateAttempt(flowId);
    completingRedirects.delete(flowId);
    await releaseBrowserFlow(flowId);
  }
}

/**
 * Completes a redirect flow from what the user pasted: the address the provider sent them to, or
 * just the code. A pasted address must belong to this flow (its state is the flow id).
 */
export async function completeFromPaste(flowId: string, pasted: string, user: User): Promise<ConnectionView> {
  if (one('SELECT 1 FROM connect_flows WHERE id = ? AND peer_id IS NOT NULL', flowId)) throw badRequest('Legacy peer sign-in is no longer supported; sign in on the peer');
  const text = String(pasted ?? '').trim();
  if (!text) throw badRequest('Paste the address you were sent to after signing in');
  let params: Record<string, string>;
  let url: URL | undefined;
  try {
    url = new URL(text);
  } catch {}
  if (url) {
    // Some providers put the result in the #fragment instead of the query.
    params = Object.fromEntries([...new URLSearchParams(url.hash.slice(1)), ...url.searchParams]);
    if (!params.code && !params.error) throw badRequest('That address has no code. Copy the full address from the browser after signing in.');
    if (params.state && params.state !== flowId) throw badRequest('That address belongs to another sign-in. Start again, or paste the latest address.');
  } else if (/^[\w.~\-/+=%]+$/.test(text)) {
    params = { code: decodeURIComponent(text), state: flowId };
  } else {
    throw badRequest('Paste the full address you were sent to, or the code from it');
  }
  return completeRedirect(flowId, { ...params, state: flowId }, user);
}

export async function pollDevice(flowId: string, user: User): Promise<FlowResult | { status: 'pending'; interval?: number; device?: DeviceAuthorization & { interval: number } }> {
  if (one('SELECT 1 FROM connect_flows WHERE id = ? AND peer_id IS NOT NULL', flowId)) throw badRequest('Legacy peer sign-in is no longer supported; sign in on the peer');
  const { r, service, method, cfg, pending, switchFrom } = loadFlow(flowId, 'device');
  if (r.user_id !== user.id) throw notFound();
  if (!method.poll) throw badRequest('This method does not support polling');
  let result;
  try {
    const connection = switchFrom ? undefined : existingConn(user.id, r.connection_id, service, method);
    result = await callPlugin(() => credentialCall(user.id, method, cfg, () => method.poll!({ config: cfg, callbackUrl: callbackUrl(), state: flowId, pending, connection, browserProfile: flowBrowserProfile(flowId) })));
  } catch (e) {
    run('DELETE FROM connect_flows WHERE id = ?', flowId);
    await releaseBrowserFlow(flowId);
    await method.cancel?.(pending);
    throw e;
  }
  // A user may cancel, or the original deadline may pass, during plugin I/O.
  // Never complete or update an attempt that no longer exists.
  try { loadFlow(flowId, 'device'); } catch (error) { await releaseBrowserFlow(flowId); throw error; }
  if ('wait' in result) {
    let device;
    try { device = result.device === undefined ? undefined : validateDevice(result.device); }
    catch (error) { run('DELETE FROM connect_flows WHERE id = ?', flowId); await releaseBrowserFlow(flowId); throw error; }
    if (result.pending !== undefined) run('UPDATE connect_flows SET pending_enc = ? WHERE id = ?', encrypt(result.pending), flowId);
    return { status: 'pending', interval: result.interval, ...(device ? { device } : {}) };
  }
  run('DELETE FROM connect_flows WHERE id = ?', flowId);
  try {
    const view = storeConnection(user, { flowId, service, method, cfg, switchFrom, name: r.name ?? undefined, connectionId: r.connection_id ?? undefined }, result);
    return { status: 'connected', connection: view };
  } catch (error) { await method.cancel?.(pending); throw error; }
  finally { await releaseBrowserFlow(flowId); }
}

export async function cancelFlow(flowId: string, user: User, internalCleanup = false) {
  const row = one('SELECT * FROM connect_flows WHERE id = ? AND user_id = ?', flowId, user.id);
  if (!row) return;
  if (!internalCleanup && (row.origin_key ?? 'local') !== originKey()) throw notFound();
  const method = plugins.service(row.service_id)?.authMethods.find(m => m.id === row.method_id);
  run('DELETE FROM connect_flows WHERE id = ? AND user_id = ?', flowId, user.id);
  invalidateAttempt(flowId);
  const releasing = releaseBrowserFlow(flowId);
  try { await method?.cancel?.(decrypt(row.pending_enc)); } finally { await releasing; }
}

/** Release pending plugin resources before removing expired sign-in attempts. */
export async function sweepConnectFlows() {
  for (const row of all('SELECT id,user_id FROM connect_flows WHERE expires_at < ?', now())) {
    try { await cancelFlow(row.id, { id: row.user_id } as User, true); }
    catch { console.warn('Could not release expired sign-in resources'); }
  }
}

function storeConnection(user: User, f: FlowInfo, result: Connected): ConnectionView {
  assertOriginActive();
  db.exec('BEGIN IMMEDIATE');
  try {
    const oldProfile = f.switchFrom && one('SELECT browser_profile_id FROM connections WHERE id=?',f.connectionId!)?.browser_profile_id;
    const value = storeConnectionUnchecked(user, f, result);
    db.exec('COMMIT');
    if (oldProfile) void collectBrowserProfile(oldProfile).catch(() => console.warn('Could not clean up unused browser profile'));
    return value;
  }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
function storeConnectionUnchecked(user: User, f: FlowInfo, result: Connected): ConnectionView {
  if (!result || result.credentials === undefined) throw badRequest('The plugin did not return credentials');
  const cfg = { ...(result.config ?? f.cfg) };
  const request = f.cfg.__credentialRequest;
  delete cfg.__credentialRequest;
  let account = result.account;
  let id = f.connectionId;
  // Signing in again to an account that is already connected the same way updates that connection,
  // unless the user named the new one or explicitly started a browser-profile flow.
  // A new browser sign-in must never rebind an existing connection to another profile.
  if (!f.initial && !id && account?.id && !f.name && !f.method.browserProfile) {
    id = one(
      'SELECT id FROM connections WHERE user_id = ? AND service_id = ? AND method_id = ? AND account_id = ?',
      user.id, f.service.id, f.method.id, account.id,
    )?.id;
  }
  const original = id ? one('SELECT * FROM connections WHERE id = ? AND user_id = ?', id, user.id) : undefined;
  if (id && !original) throw badRequest('The connection was deleted during sign-in');
  if (f.switchFrom?.archive && (!original || connectionStamp(original) !== f.switchFrom.archive ||
      !connectionBindings.has(f.service) || !archivedSession(f.service, rowToConnection(original), f.method.id, original)))
    throw badRequest('The connection or plugin source changed during sign-in. Start again.');
  if (connectionBindings.has(f.service)) {
    if (plugins.service(f.service.id) !== f.service) throw badRequest('Plugin changed during sign-in. Start again.');
    if (original && !f.switchFrom?.archive) checkReconnect(f.service, rowToConnection(original));
  }
  if (f.switchFrom) {
    if (!original || original.method_id !== f.switchFrom.method || original.binding_revision !== f.switchFrom.revision ||
        plugins.service(f.service.id) !== f.service) throw badRequest('Connection changed during sign-in');
    account = checkSwitch(user.id, f.service, rowToConnection(original), f.method.id, cfg) ?? account;
    if (original.account_id && account?.id !== original.account_id) throw badRequest('Sign in with the original account');
    run('UPDATE connections SET browser_profile_id=NULL, account_label=NULL, account_avatar=NULL WHERE id=?', original.id);
  } else if (f.connectionId && f.method.id !== original?.method_id) throw badRequest('Sign-in method changed during reconnect');
  if (f.connectionId && (usesProviderBrowser(f.method) || f.method.browserProfile?.verifyReconnectAccount)) {
    if (!original?.account_id) throw badRequest(missingReconnectIdentity);
    if (account?.id !== original.account_id) throw badRequest(`Choose ${original.account_label ?? original.name} to reconnect.`);
  }
  if (original) authenticationRecovered(original.id);
  const previousCredentials = original ? rowToConnection(original).credentials : undefined;
  let sharedSource: any;
  let providerReuseOnly = false;
  if (request?.id) {
    sharedSource = getCredential(user.id, request.id);
    if (sharedSource.version !== request.version) throw new HttpError(409, 'The shared credential changed during sign-in; retry reconnection');
    if (sharedSource.kind === 'oauth' && sharedSource.account_id && account?.id !== sharedSource.account_id) throw badRequest('Sign in with the existing shared credential account');
    const candidate = { id: id ?? '', name: '', serviceId: f.service.id, methodId: f.method.id, config: cfg, credentials: result.credentials } as Connection;
    assertCompatible(sharedSource, candidate, f.method);
    if (!covers(f.method, result.credentials, cfg)) throw badRequest('Required permissions were not granted');
    for (const linked of all('SELECT id FROM connections WHERE credential_id = ?', sharedSource.id)) {
      const consumer = loadConnection(user.id, linked.id, true);
      if (!covers(consumer.method, result.credentials, consumer.conn.config)) throw badRequest('Required permissions for an existing connection were not granted');
    }
  }
  if (!sharedSource && !request?.independent && f.method.credentialConsumer && f.method.reusable) {
    const reuse = f.method.reusable;
    if (!covers(f.method, result.credentials, cfg)) throw badRequest('The authentication source lacks required permissions');
    const context = reuse.context(cfg);
    sharedSource = all('SELECT * FROM credentials WHERE user_id = ? AND format = ?', user.id, reuse.format).find(source => decrypt(source.context_enc) === context);
    if (sharedSource && sharedSource.status !== 'ok') throw new HttpError(409, 'Reconnect an existing connection before reusing this authentication credential');
    if (sharedSource && sharedSource.account_id !== account?.id) throw badRequest('The authentication source changed accounts');
    if (sharedSource) {
      providerReuseOnly = covers(f.method, importCredential(f.method, decrypt(sharedSource.credentials_enc)), cfg);
      if (!providerReuseOnly) for (const linked of all('SELECT id FROM connections WHERE credential_id = ?', sharedSource.id)) {
        const consumer = loadConnection(user.id, linked.id, true);
        if (!covers(consumer.method, result.credentials, consumer.conn.config)) throw badRequest('The replacement authentication bundle would remove an existing connection permission');
      }
    }
    if (!sharedSource) {
      const credentialId = randomId('cred');
      let credentialName = `${account?.label ?? 'Account'} authentication`;
      for (let suffix = 2; one('SELECT 1 FROM credentials WHERE user_id = ? AND name = ?', user.id, credentialName); suffix++) credentialName = `${account?.label ?? 'Account'} authentication ${suffix}`;
      run('INSERT INTO credentials(id,user_id,name,service_id,method_id,format,kind,context_enc,config_keys,config_enc,credentials_enc,account_id,account_label,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', credentialId,user.id,credentialName,f.service.id,f.method.id,reuse.format,reuse.kind,encrypt(context),JSON.stringify(reuse.configKeys ?? []),encrypt(cfg),encrypt(exportCredential(f.method,result.credentials)),account?.id ?? null,account?.label ?? null,now(),now());
      sharedSource = getCredential(user.id, credentialId);
    }
  }
  const t = now();
  if (id) {
    run(
      `UPDATE connections SET method_id = ?, config_enc = ?, credentials_enc = ?, account_id = COALESCE(?, account_id),
         account_label = COALESCE(?, account_label), account_avatar = COALESCE(?, account_avatar),
         status = 'ok', status_message = NULL, updated_at = ?, redirect_uri = ?, kind = ? WHERE id = ?`,
      f.method.id, encrypt(cfg), encrypt(result.credentials), account?.id ?? null, account?.label ?? null, account?.avatarUrl ?? null, t, f.redirectUri ?? null, f.service.kind ?? 'http', id,
    );
    if (f.name) renameConnection(user.id, id, f.name);
  } else {
    id = f.initial?.id ?? randomId('c');
    const name = uniqueName(user.id, f.name || defaultName(f.service, account?.label));
    run(
      `INSERT INTO connections (id, user_id, service_id, method_id, name, account_id, account_label, account_avatar, config_enc, credentials_enc, created_at, updated_at, redirect_uri, kind)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, user.id, f.service.id, f.method.id, name, account?.id ?? null, account?.label ?? null, account?.avatarUrl ?? null, encrypt(cfg), encrypt(result.credentials), t, t, f.redirectUri ?? null, f.service.kind ?? 'http',
    );
  }
  if (f.initial) run('UPDATE connections SET binding_revision=? WHERE id=?', f.initial.revision, id);
  if (sharedSource) {
    // Materialize the final consumer config before evaluating policy continuity.
    // The source may retain config/credentials instead of using the sign-in result.
    run('UPDATE connections SET credential_id = ?, credentials_enc = NULL, credential_binding_enc = NULL, config_enc = ? WHERE id = ?', sharedSource.id, encrypt(privateConfig(cfg, JSON.parse(sharedSource.config_keys))), id);
    if (!request?.reuseOnly && !providerReuseOnly) {
      replaceCredential(sharedSource, exportCredential(f.method, result.credentials), sharedSource.kind === 'oauth' ? cfg : undefined, sharedSource.kind === 'oauth' ? account : undefined, true, { connectionId: id, previous: original, account });
    } else {
      const final = rowToConnection(one('SELECT * FROM connections WHERE id = ?', id));
      run('UPDATE connections SET credential_binding_enc = ? WHERE id = ?', encrypt(binding(final, f.method)), id);
      bindConnectionPolicies(id, original, { ...final, account }, f.method);
    }
  } else {
    if (f.switchFrom || request?.independent) run('UPDATE connections SET credential_id = NULL, credential_binding_enc = NULL WHERE id = ?', id);
    bindConnectionPolicies(id, original, { ...rowToConnection(one('SELECT * FROM connections WHERE id = ?', id)), account }, f.method);
  }
  if (f.method.browserProfile) commitBrowserProfile(f.flowId, id);
  if (original && f.method.credentialProvider) {
    recoverSourceSignInErrors(new Map([[id, f.method.credentialProvider.format]]));
    connectionHealthChanged();
  }
  const saved = one('SELECT * FROM connections WHERE id = ?', id);
  if (!isDeepStrictEqual(previousCredentials, rowToConnection(saved).credentials)) credentialsChanged(id);
  const view = toView(saved);
  f.initial?.commit();
  return view;
}

function defaultName(service: ServiceDefinition, label?: string) {
  const who = label?.split('@')[0]?.toLowerCase().replace(/[^a-z0-9._+-]+/g, '-').replace(/^-+|-+$/g, '');
  return who ? `${service.id}-${who}` : service.id;
}

function uniqueName(userId: string, base: string) {
  base = base.replace(/[^a-zA-Z0-9._@+-]+/g, '-').replace(/^[^a-zA-Z0-9]+/, '') || 'connection';
  let name = base;
  for (let i = 2; one('SELECT 1 FROM connections WHERE user_id = ? AND name = ?', userId, name); i++) name = `${base}-${i}`;
  return name;
}

/** Errors thrown by plugins become 400s with their message; hub errors pass through. */
async function callPlugin<T>(fn: () => Promise<T> | T): Promise<T> {
  try {
    return await fn();
  } catch (e: any) {
    if (e instanceof HttpError) throw e;
    throw pluginFailure(new HttpError(e?.status && e.status >= 400 && e.status < 600 ? e.status : 400, e?.message ?? String(e)), e?.code);
  }
}
