import type { Upload } from './plugins/sandbox/upload.ts';
import { linkedSession, renewLinkedSession } from './plugins/sandbox/session-link.ts';
import { localDispatch } from './plugins/sandbox/instance.ts';
import { checkResponseTransport, canStream } from './public-transport.ts';
import { observeOutput, type OutputSecret } from './activity-output.ts';
import { authenticationFailed, authenticationRecovered } from './attention.ts';
import { terminalAuthenticationError } from './auth-errors.ts';
import { one } from './db.ts';
import { getCredential, sourceConnection } from './credentials.ts';
import { HttpError, badRequest } from './http.ts';
import type { Connection, ServiceDefinition } from './plugins/api.ts';
import { loadConnection, markError, resolveBaseUrl, saveCredentials, touch, trackConnectionHealth, withLock } from './connections.ts';
import type { User } from './users.ts';
import { type Caller, countingStream, record, redactBody, setResponseSize } from './audit.ts';
import { getConnectionRow } from './connections.ts';
import { httpBinding, peerConnection, requestPeer } from './peers.ts';

export interface CallInput {
  method: string;
  /** Absolute, or relative to the service's base URL. May contain {placeholders}. */
  url: string;
  pathParams?: Record<string, string>;
  query?: [string, string][];
  headers?: [string, string][];
  body?: Uint8Array | string | null;
}

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
  'host', 'content-length', 'cookie', 'authorization', 'x-switchboard-token', 'x-hub-token', 'origin', 'referer',
]);
/** Filter before the first peer hop as well as before local upstream authorization. */
export function serviceHeaders(headers?: [string, string][]): [string, string][] {
  const result = new Headers();
  for (const [k, v] of headers ?? []) {
    const lower = k.toLowerCase();
    if (!k || HOP_BY_HOP.has(lower) || lower.startsWith('x-switchboard-') || lower.startsWith('x-hub-')) continue;
    try { result.append(k, v); } catch { throw badRequest(`Invalid header ${k}`); }
  }
  return [...result.entries()];
}
const CREDENTIAL_HEADERS = new Set(['set-cookie', 'set-cookie2', 'authorization', 'proxy-authorization']);
/** Remove provider credentials before returning or forwarding HTTP response headers. */
export function credentialSafeHeaders(headers: Headers): [string, string][] {
  return [...headers.entries()].filter(([name]) => !CREDENTIAL_HEADERS.has(name.toLowerCase()));
}
const RESPONSE_DROP = new Set([...CREDENTIAL_HEADERS, 'connection', 'keep-alive', 'transfer-encoding', 'content-encoding', 'content-length', 'alt-svc', 'strict-transport-security']);

export function allowedHosts(service: ServiceDefinition, conn: Connection): string[] {
  const list = typeof service.allowedHosts === 'function' ? service.allowedHosts(conn) : service.allowedHosts;
  if (list?.length) return list.map((h) => h.toLowerCase());
  const base = resolveBaseUrl(service, conn);
  return base ? [new URL(base).host.toLowerCase()] : [];
}

export function hostAllowed(host: string, patterns: string[]) {
  host = host.toLowerCase();
  return patterns.some((p) => (p.startsWith('*.') ? host.endsWith(p.slice(1)) && host.length > p.length - 1 : host === p));
}

/**
 * Escapes a path parameter but keeps "/": values such as Google's resource names
 * ("notes/abc", "projects/p/topics/t") are paths, not single segments.
 */
export function encodePathValue(v: string) {
  return String(v).split('/').map(encodeURIComponent).join('/');
}

export function buildUrl(service: ServiceDefinition, conn: Connection, input: Pick<CallInput, 'url' | 'pathParams' | 'query'>): URL {
  let raw = (input.url ?? '').trim();
  for (const [k, v] of Object.entries(input.pathParams ?? {})) raw = raw.split(`{${k}}`).join(encodePathValue(v));
  let url: URL;
  if (/^https?:\/\//i.test(raw)) {
    url = new URL(raw);
  } else {
    const base = resolveBaseUrl(service, conn);
    if (!base) throw badRequest(`${service.name} has no base URL; use an absolute URL`);
    url = new URL(base.replace(/\/+$/, '') + (raw ? '/' + raw.replace(/^\/+/, '') : ''));
  }
  for (const [k, v] of input.query ?? []) if (k) url.searchParams.append(k, v);
  const allowed = allowedHosts(service, conn);
  if (!hostAllowed(url.host, allowed)) {
    throw badRequest(`${url.host} is not an allowed host for ${service.name}${allowed.length ? ` (allowed: ${allowed.join(', ')})` : ''}`);
  }
  if (url.protocol !== 'https:') {
    const base = resolveBaseUrl(service, conn);
    if (!base || new URL(base).protocol !== 'http:') throw badRequest('Only https URLs are allowed');
  }
  return url;
}

export interface Executed {
  response: Response;
  url: URL;
  durationMs: number;
  /** What was sent upstream, with credentials masked. */
  sent: SentRequest;
  /** Audit trail entry, when recorded. */
  auditId?: number;
}

export interface SentRequest {
  method: string;
  url: string;
  /** [name, value, addedByHub]; values the auth method added or changed are masked. */
  headers: [string, string, boolean][];
  /** Query parameters the auth method added (masked in `url`). */
  authQuery: string[];
  body?: Uint8Array | string;
  /** The first attempt got a 401 and was retried with refreshed credentials. */
  retried: boolean;
}

const captureSecrets = new WeakMap<Response, OutputSecret[]>();
function secretStrings(value: unknown, name = ''): OutputSecret[] {
  if (typeof value === 'string') return value ? [{ value, kind: /token/i.test(name) && !/secret|password|private/i.test(name) ? 'token' : 'secret' }] : [];
  if (typeof value === 'number' && Number.isFinite(value) && /pass|secret|token|key|^pin$|^otp$|^code$/i.test(name)) return [{ value: String(value), kind: 'secret' }];
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => secretStrings(item, key));
}
function configSecrets(config: Record<string, unknown>, fields: { key: string; type?: string }[] | undefined): OutputSecret[] {
  return Object.entries(config).flatMap(([key, value]) =>
    fields?.some(field => field.key === key && field.type === 'secret') || /pass|secret|token|api[-_]?key|credential|^pin$|^otp$/i.test(key) ? secretStrings(value, key) : []);
}
const MASK = '••••••••';

/** Masks a credential, keeping a scheme word like "Bearer" or "Basic" so the header stays readable. */
function mask(value: string) {
  const m = value.match(/^([A-Za-z][\w-]*) +\S/);
  return m && m[1].length <= 16 ? `${m[1]} ${MASK}` : MASK;
}

/** Compares the request before and after the auth method ran and masks what it added. */
function describeSent(method: string, before: { url: URL; headers: Headers }, after: { url: URL; headers: Headers }, body: CallInput['body'], retried: boolean): SentRequest {
  const headers: [string, string, boolean][] = [];
  after.headers.forEach((v, k) => {
    const byHub = before.headers.get(k) !== v;
    headers.push([k, byHub ? mask(v) : v, byHub]);
  });
  const url = new URL(after.url);
  const authQuery: string[] = [];
  for (const k of new Set(url.searchParams.keys())) {
    if (before.url.searchParams.getAll(k).join('\0') !== url.searchParams.getAll(k).join('\0')) {
      authQuery.push(k);
      url.searchParams.set(k, MASK);
    }
  }
  return { method, url: url.toString(), headers, authQuery, body: body ?? undefined, retried };
}

export async function execute(user: User, connectionRef: string, input: CallInput, signal?: AbortSignal, caller?: Caller, beforeSend?: () => void, binding?: string, upload?: Upload): Promise<Executed> {
  const method = (input.method || 'GET').toUpperCase();
  if (!/^[A-Z]+$/.test(method)) throw badRequest('Invalid HTTP method');
  const remoteRow = getConnectionRow(user.id, connectionRef);
  if (remoteRow.kind === 'mcp') throw badRequest('This connection is an MCP server; use an MCP operation');
  // Only trusted callers opt into bound calls. Recheck the exact share and
  // account even after waiting for the authorization lock. Audit metadata only.
  const bound = binding !== undefined;
  if (bound) {
    const guard = beforeSend;
    beforeSend = () => {
      guard?.();
      const row = one('SELECT * FROM connections WHERE id = ? AND user_id = ?', connectionRef, user.id);
      const remote = row?.peer_id ? peerConnection(user.id, row.peer_id, row.remote_connection_id) : undefined;
      if (!row || httpBinding(row, remote) !== binding) throw new HttpError(409, 'Shared connection changed');
    };
    beforeSend();
  }
  if (upload && (remoteRow.peer_id || caller?.source !== 'proxy' || caller.peerId || !canStream() || input.body != null)) {
    throw badRequest('Streaming uploads require direct proxy access');
  }
  if (remoteRow.peer_id) {
    const result = await executeRemote(user, remoteRow, input, method, signal, caller, beforeSend, bound);
    if (bound) beforeSend?.();
    await checkResponseTransport(result.response);
    return result;
  }
  const loaded = loadConnection(user.id, connectionRef);
  const { conn } = loaded;
  if (upload && !localDispatch.has(loaded.service)) throw badRequest('Streaming uploads require an isolated service');
  const started = Date.now();
  try {
    const mode = bound ? (['GET', 'HEAD'].includes(method) ? 'read' : 'command') : undefined;
    const ex = await executeLoaded(loaded, user, input, method, signal, beforeSend, mode, !bound && caller?.source === 'proxy' && !caller.peerId && canStream(), upload);
    if (bound) beforeSend?.();
    await checkResponseTransport(ex.response);
    if (caller) {
      const type = ex.sent.headers.find(([k]) => k === 'content-type')?.[1] ?? '';
      const length = ex.response.headers.get('content-length');
      ex.auditId = record({
        userId: user.id,
        caller,
        connection: { id: conn.id, name: conn.name, serviceId: conn.serviceId },
        method,
        url: ex.sent.url,
        status: ex.response.status,
        durationMs: ex.durationMs,
        requestSize: upload ? upload.length : ex.sent.body ? Buffer.byteLength(ex.sent.body as any) : 0,
        responseSize: length ? Number(length) : null,
        responseType: ex.response.headers.get('content-type'),
        retried: ex.sent.retried,
        requestHeaders: ex.sent.headers.map(([name, value, byHub]) => ({ name, value, byHub })),
        requestBody: bound ? undefined : redactBody(ex.sent.body, type),
      });
    }
    if (ex.auditId && !caller?.peerId && caller?.source !== 'plugin' && !one('SELECT peer_shadow FROM users WHERE id = ?', user.id)?.peer_shadow) {
      try {
        const secrets = captureSecrets.get(ex.response);
        const rules=localDispatch.has(loaded.service) ? loaded.service.outputPreviews : undefined;
        if (secrets && rules?.length) {
          const projection=rules.find(rule=>rule.method===method && rule.origin+rule.path===ex.url.href &&
            rule.authMethods.includes(conn.methodId));
          if (projection) ex.response=observeOutput(ex.response,ex.auditId,user.id,secrets,projection);
        } else if (secrets) ex.response = observeOutput(ex.response, ex.auditId, user.id, secrets);
      } catch { console.warn('Activity output capture omitted: could not initialize capture'); }
    }
    return ex;
  } catch (e: any) {
    // Failures are recorded too: refused hosts and failed sign-ins are what you want to see from an agent.
    if (caller) {
      let url = input.url;
      try {
        url = buildUrl(loaded.service, conn, input).toString();
      } catch {}
      record({
        userId: user.id,
        caller,
        connection: { id: conn.id, name: conn.name, serviceId: conn.serviceId },
        method,
        url,
        status: e instanceof HttpError ? e.status : 500,
        durationMs: Date.now() - started,
        error: e?.message ?? String(e),
      });
    }
    throw e;
  }
}

async function executeRemote(user: User, row: any, input: CallInput, method: string, signal?: AbortSignal, caller?: Caller, beforeSend?: () => void, bound = false): Promise<Executed> {
  const started = Date.now();
  const recovered = trackConnectionHealth(row.id);
  const encoded = {
    ...input,
    headers: serviceHeaders(input.headers),
    body: input.body == null ? null : Buffer.from(input.body as any).toString('base64'),
    bodyEncoding: input.body == null ? undefined : 'base64',
  };
  let aborted = false;
  const abort = () => { aborted = true; };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    if (signal?.aborted) throw new HttpError(499, 'Request cancelled');
    beforeSend?.();
    const binding = bound ? peerConnection(user.id, row.peer_id, row.remote_connection_id).httpBinding : undefined;
    const r = await requestPeer<any>(row.peer_id, user.id, bound ? 'bound-call' : 'call', {
      connection: row.remote_connection_id, binding, input: encoded, caller, transport: { sse: canStream() },
    }, 120_000, signal);
    if (aborted) throw new HttpError(499, 'Request cancelled; the outcome may be unknown');
    const sent: SentRequest = {
      ...r.sent,
      body: r.sent?.body == null ? undefined : Buffer.from(r.sent.body, r.sent.bodyEncoding === 'base64' ? 'base64' : 'utf8'),
    };
    const ex: Executed = {
      response: new Response([204, 205, 304].includes(r.status) || method === 'HEAD' ? null : Buffer.from(r.body ?? '', 'base64'), { status: r.status, statusText: r.statusText, headers: r.headers }),
      url: new URL(r.url), durationMs: r.durationMs, sent,
    };
    if (caller) {
      const type = sent.headers.find(([k]) => k === 'content-type')?.[1] ?? '';
      ex.auditId = record({
        userId: user.id, caller, connection: { id: row.id, name: row.name, serviceId: row.service_id }, method,
        url: sent.url, status: ex.response.status, durationMs: ex.durationMs,
        requestSize: bound ? (input.body ? Buffer.byteLength(input.body) : 0) : sent.body ? Buffer.byteLength(sent.body as any) : 0,
        responseSize: Buffer.byteLength(r.body ?? '', 'base64'), responseType: ex.response.headers.get('content-type'), retried: sent.retried,
        requestHeaders: sent.headers.map(([name, value, byHub]) => ({ name, value, byHub })), requestBody: bound ? undefined : redactBody(sent.body, type),
      });
    }
    touch(row.id);
    if (ex.response.ok) recovered();
    return ex;
  } catch (e: any) {
    if (caller) record({
      userId: user.id, caller, connection: { id: row.id, name: row.name, serviceId: row.service_id }, method,
      url: input.url, status: e instanceof HttpError ? e.status : 500, durationMs: Date.now() - started, error: e?.message ?? String(e),
    });
    throw e;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

// For browser actions bound to an exact connection. Callers own auditing. Never replay a command.
export async function boundRequest(user: User, id: string, input: CallInput, signal: AbortSignal, check: () => void, readOnly: boolean) {
  check();
  const loaded = loadConnection(user.id, id);
  const method = input.method.toUpperCase();
  if (loaded.conn.id !== id || !/^[A-Z]+$/.test(method) || (readOnly && !['GET', 'HEAD'].includes(method))) {
    throw badRequest('Invalid bound request');
  }
  const result = await executeLoaded(loaded, user, input, method, signal, check, readOnly ? 'read' : 'command');
  check();
  return result.response;
}

async function executeLoaded(loaded: ReturnType<typeof loadConnection>, user: User, input: CallInput, method: string, signal?: AbortSignal, beforeSend?: () => void, boundMode?: 'read' | 'command', streaming = false, upload?: Upload): Promise<Executed> {
  const { conn, service, method: auth } = loaded;
  const recovered = trackConnectionHealth(conn.id);
  const url = buildUrl(service, conn, input);

  const baseHeaders = new Headers(serviceHeaders(input.headers));
  const body = method === 'GET' || method === 'HEAD' ? undefined : input.body ?? undefined;
  const attemptSecrets: OutputSecret[] = [];
  let secretInventoryAvailable = true;
  const collectConnectionSecrets = () => {
    try {
      const current = loadConnection(user.id, conn.id).conn;
      attemptSecrets.push(...secretStrings(current.credentials));
      attemptSecrets.push(...configSecrets(current.config, auth.fields));
      if (loaded.row.credential_id) {
        const source = sourceConnection(getCredential(user.id, loaded.row.credential_id));
        attemptSecrets.push(...secretStrings(source.conn.credentials));
        attemptSecrets.push(...configSecrets(source.conn.config, source.method.fields));
      }
    } catch {
      if (secretInventoryAvailable) console.warn('Activity output capture omitted: secret inventory unavailable');
      secretInventoryAvailable = false;
    }
  };

  const attempt = async (force: boolean) => {
    const req = { method, url: new URL(url), headers: new Headers(baseHeaders) };
    let authorized = conn;
    const before = { url: new URL(url), headers: new Headers(baseHeaders) };
    await withLock(conn.id, async () => {
      beforeSend?.();
      // Re-read inside the lock: another request may just have refreshed the credentials.
      const fresh = loadConnection(user.id, conn.id).conn;
      collectConnectionSecrets();
      try {
        const result = await auth.authorize(req, fresh, { force, signal });
        if (boundMode) beforeSend?.();
        authenticationRecovered(conn.id);
        if (result && result.credentials !== undefined) saveCredentials(conn.id, result.credentials);
        authorized = result && result.credentials !== undefined ? {...fresh,credentials:result.credentials} : fresh;
      } catch (e: any) {
        beforeSend?.();
        authenticationFailed(conn.id, e);
        const terminal = terminalAuthenticationError(e);
        if (auth.credentialConsumer && e instanceof HttpError && e.status === 503 && ['signin_required', 'authentication_required'].includes((e as any).code)) markError(conn.id, e.message);
        if (terminal) Object.assign(e, { code: 'authentication_required' });
        if (e instanceof HttpError && ([403, 409].includes(e.status) || auth.credentialConsumer && [503, 504].includes(e.status))) throw e;
        const reason = loaded.row.credential_id ? 'Shared credential authentication failed; check or reconnect it' : e?.message ?? String(e);
        markError(conn.id, reason);
        const wrapped = new HttpError(502, `Could not authenticate with ${service.name}: ${reason}`);
        if (terminal) Object.assign(wrapped, { code: 'authentication_required' });
        throw wrapped;
      }
    });
    if (!hostAllowed(req.url.host, allowedHosts(service, conn))) throw badRequest('The plugin changed the request to a host that is not allowed');
    // Keep this synchronous and outside the transport error wrapper.
    beforeSend?.();
    const started = performance.now();
    let response: Response;
    try {
      const isolated = localDispatch.get(service);
      if (isolated && authorized.config.browserConnection && !authorized.config.browserPeer) {
        await withLock(authorized.config.browserConnection,async()=>{
          beforeSend?.()
          await renewLinkedSession(user.id,service,authorized,loadConnection,method,
            signal ?? AbortSignal.timeout(30_000),saveCredentials)
        })
        beforeSend?.()
      }
      const linked = isolated && (authorized.config.browserPeer
        ? await (await import('./plugins/sandbox/peer-session.ts')).remoteSession(user.id,service,authorized,method,signal??AbortSignal.timeout(120000))
        : linkedSession(user.id, service, authorized, loadConnection));
      try {
        if (linked?.cookie) for (const pair of linked.cookie.split('; ')) attemptSecrets.push({value:pair.slice(pair.indexOf('=')+1),kind:'secret'});
        response = isolated ? await isolated(req.url, method, signal, {
          headers:req.headers, streaming, upload, linked, methodId:authorized.methodId, user:user.id, connection:conn.id, origin:authorized.config.origin,
          session:authorized.credentials?.session, values:authorized.config, body,
          sharedToken:auth.reusable?.format==='isolated/bearer/v1' ? authorized.credentials.token :
            auth.reusable?.format==='isolated/oauth/v1' ? req.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1] : undefined,
        }) : await fetch(req.url, {
          method,
          headers: req.headers,
          body: body as any,
          redirect: 'manual',
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000),
        });
      } finally { linked?.close?.(); }
    } catch (e: any) {
      if (e?.cause instanceof HttpError && e.cause.status === 503) throw e.cause;
      throw new HttpError(502, `Request to ${req.url.host} failed: ${e?.cause?.message ?? e?.message ?? e}`);
    }
    try {
      collectConnectionSecrets();
      for (const [k, v] of req.headers) if (before.headers.get(k) !== v || /authorization|cookie|token|secret|api[-_]?key/i.test(k)) {
        const scheme = /^(?:Bearer|Basic)\s+(.+)$/i.exec(v);
        attemptSecrets.push({ value: scheme ? scheme[1] : v, kind: /^Bearer$/i.test(v.split(' ')[0]) ? 'token' : 'secret' });
      }
      for (const [k, v] of req.url.searchParams) if (before.url.searchParams.getAll(k).join('\0') !== req.url.searchParams.getAll(k).join('\0') || /password|token|secret|api[-_]?key|authorization/i.test(k)) {
        attemptSecrets.push(...secretStrings(v, k));
      }
      if (secretInventoryAvailable) captureSecrets.set(response, [...attemptSecrets]);
    } catch {
      if (secretInventoryAvailable) console.warn('Activity output capture omitted: secret inventory unavailable');
      secretInventoryAvailable = false;
    }
    return { response, url: req.url, durationMs: Math.round(performance.now() - started), sent: describeSent(method, before, req, body, force) };
  };

  let result: Executed = await attempt(false);
  if (!upload && boundMode !== 'command' && result.response.status === 401) {
    await result.response.body?.cancel();
    result = await attempt(true);
  }
  touch(conn.id);
  if (result.response.ok) recovered();
  return result;
}

/** Passes an upstream response through, counting its size for the audit trail. */
export function passThrough(ex: Executed): Response {
  const body = ex.response.body && ex.auditId ? ex.response.body.pipeThrough(countingStream(ex.auditId)) : ex.response.body;
  return new Response(body, { status: ex.response.status, headers: responseHeaders(ex.response) });
}

export function responseHeaders(res: Response): Headers {
  const h = new Headers();
  for (const [k, v] of credentialSafeHeaders(res.headers)) {
    if (!RESPONSE_DROP.has(k.toLowerCase())) h.append(k, v);
  }
  return h;
}

const DISPLAY_LIMIT = 1024 * 1024;

function bodyForDisplay(body: Uint8Array | string | undefined, type: string) {
  if (body === undefined || body === null) return { body: '', bodyEncoding: 'utf8' as const, size: 0, truncated: false };
  const buf = typeof body === 'string' ? Buffer.from(body) : Buffer.from(body);
  const textual = typeof body === 'string' || !type || TEXTUAL.test(type);
  const shown = buf.subarray(0, DISPLAY_LIMIT);
  return { body: textual ? shown.toString('utf8') : shown.toString('base64'), bodyEncoding: textual ? ('utf8' as const) : ('base64' as const), size: buf.length, truncated: buf.length > DISPLAY_LIMIT };
}

const TEXTUAL = /^(text\/|application\/(json|.*\+json|xml|.*\+xml|javascript|x-www-form-urlencoded|graphql|yaml|x-yaml|x-ndjson))/i;

/** JSON envelope used by the web console and /api/call. */
export async function envelope(ex: Executed) {
  const res = ex.response;
  const buf = Buffer.from(await res.arrayBuffer());
  if (ex.auditId) setResponseSize(ex.auditId, buf.length);
  const type = res.headers.get('content-type') ?? '';
  const textual = !buf.length || TEXTUAL.test(type);
  const headers = credentialSafeHeaders(res.headers);
  return {
    status: res.status,
    statusText: res.statusText,
    // Masked: an API key may be in the query string.
    url: ex.sent.url,
    headers,
    durationMs: ex.durationMs,
    size: buf.length,
    bodyEncoding: textual ? 'utf8' : 'base64',
    body: textual ? buf.toString('utf8') : buf.toString('base64'),
    request: {
      method: ex.sent.method,
      url: ex.sent.url,
      headers: ex.sent.headers.map(([name, value, byHub]) => ({ name, value, byHub })),
      retried: ex.sent.retried,
      ...bodyForDisplay(ex.sent.body, ex.sent.headers.find(([k]) => k === 'content-type')?.[1] ?? ''),
    },
  };
}
