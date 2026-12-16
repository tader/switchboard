import { randomUUID } from 'node:crypto';
import { getCallSites } from 'node:util';
import type { Context } from 'hono';
import type { Env } from './auth.ts';
import { config } from './config.ts';
import { sha256 } from './crypto.ts';
import { one } from './db.ts';
import { originKey } from './request-origin.ts';
import { sessionUser } from './users.ts';
import { modules, project } from '../shared/reports.ts';

type Web = Context<Env>;
const locations = new Map(modules.map((name) => [new URL('./' + name + '.ts', import.meta.url).href, name]));
// Use runtime call sites at known catches. Never parse a plugin's stack string.
function frames() {
  return getCallSites(12).flatMap((f) => {
    const module = locations.get(f.scriptName);
    return module ? [{ module, line: f.lineNumber, column: f.columnNumber }] : [];
  });
}
const plugins = new WeakMap<Error, { code: string; frames: ReturnType<typeof frames> }>();
export function pluginFailure(error: Error, code: unknown) {
  plugins.set(error, {
    code: code === 'access_denied' || code === 'authorization_declined' ? 'AUTHORIZATION_DECLINED' : 'PLUGIN_ERROR',
    frames: frames(),
  });
  return error;
}

function viewer(c: Web, callback = false) {
  const token = c.get('sessionToken');
  if (!token || c.get('token')) return;
  const site = c.req.header('sec-fetch-site'),
    origin = c.req.header('origin');
  const matches = origin === new URL(config.publicUrl).origin;
  if (!callback && ((origin && !matches) || (site ? site !== 'same-origin' : !matches))) return;
  const user = sessionUser(token);
  if (!user || user.id !== c.get('user')?.id || user.role !== c.get('user').role) return;
  return { owner: user.id, session: sha256(token), origin: originKey() };
}

function owns(owner: string, id?: string) {
  return !id || !!one('SELECT 1 FROM connections WHERE id=? AND user_id=? AND peer_id IS NULL', id, owner);
}

function issue(c: Web, code: string, error?: Error, source = 'server') {
  const plugin = error && plugins.get(error);
  const causes = [{ code, source }];
  if (plugin) causes.push({ code: plugin.code, source: 'plugin' });
  const correlationId = randomUUID();
  c.header('Cache-Control', 'no-store');
  console.info('Web failure', { correlationId, auditId: c.get('auditId') });
  return project({ correlationId, causes, frames: plugin?.frames ?? frames(), partial: plugin?.code !== 'AUTHORIZATION_DECLINED' });
}

export function outcome(c: Web, id: string, code: 'HTTP_ERROR' | 'TOOL_ERROR') {
  const v = viewer(c);
  if (v && owns(v.owner, id)) return issue(c, code, undefined, 'upstream');
}

export function updateFailure(c: Web) {
  if (viewer(c) && c.get('user').role === 'admin') return issue(c, 'UPDATE_FAILED');
}

export function apiFailure(c: Web, error: Error, status: number) {
  if ([401, 403, 404, 410, 499].includes(status)) return;
  const v = viewer(c);
  if (!v) return;
  // Opt in only after route authorization. Other routes keep local recovery.
  const path = c.req.path;
  const id = c.get('diagnosticConnection');
  if (id && !owns(v.owner, id)) return;
  if (
    !id &&
    !c.get('verifiedFlow') &&
    !/^\/api\/(services|connections|tokens|credentials|peers|audit(\/histogram)?|admin\/(plugins|users|peers|updates|certificates|activity-retention)(\/.*)?)$/.test(
      path,
    )
  )
    return;
  if (path.startsWith('/api/admin/') && c.get('user').role !== 'admin') return;
  return issue(c, c.get('verifiedFlow') ? 'SIGN_IN_INCOMPLETE' : 'REQUEST_FAILED', error);
}

type Scope = NonNullable<ReturnType<typeof viewer>>;
type Attempt = Scope & { expires: number; connection?: string };
type Recovery = Attempt & { independent: boolean; diagnostic: ReturnType<typeof project> };
const attempts = new Map<string, Attempt>();
const returns = new Map<string, Recovery>();
function put<T extends Attempt>(map: Map<string, T>, key: string, item: T) {
  if (map.size >= 1024) map.delete(map.keys().next().value!);
  map.set(key, item);
}
setInterval(() => {
  for (const map of [attempts, returns]) for (const [key, value] of map) if (value.expires <= Date.now()) map.delete(key);
}, 30_000).unref();

export function remember(c: Web, flow: string) {
  const v = viewer(c);
  const row = one('SELECT connection_id,expires_at FROM connect_flows WHERE id=?', flow);
  if (v && row) put(attempts, sha256(flow), { ...v, expires: row.expires_at, connection: row.connection_id ?? undefined });
}
function matches(c: Web, entry?: Attempt, callback = false) {
  const v = viewer(c, callback);
  return (
    !!entry &&
    !!v &&
    entry.session === v.session &&
    entry.owner === v.owner &&
    entry.origin === v.origin &&
    entry.expires > Date.now() &&
    owns(v.owner, entry.connection)
  );
}
export function boundAttempt(flow: string) {
  return attempts.has(sha256(flow));
}
export function verifyAttempt(c: Web, flow: string, callback = false) {
  const entry = attempts.get(sha256(flow));
  if (!entry || !matches(c, entry, callback)) return false;
  const row = one(
    'SELECT 1 FROM connect_flows WHERE id=? AND user_id=? AND expires_at>? AND COALESCE(origin_key, ?) = ?',
    flow,
    entry.owner,
    Date.now(),
    'local',
    entry.origin,
  );
  if (!row) return false;
  c.set('verifiedFlow', true);
  c.set('diagnosticConnection', entry.connection);
  return true;
}
export function invalidateAttempt(flow: string) {
  attempts.delete(sha256(flow));
}
export function finishAttempt(c: Web, flow: string, independent: boolean, error: unknown) {
  const key = sha256(flow);
  const entry = attempts.get(key);
  if (!entry || !verifyAttempt(c, flow, true)) return;
  attempts.delete(key);
  if (!(error instanceof Error)) return;
  const handle = randomUUID();
  put(returns, sha256(handle), { ...entry, independent, expires: Date.now() + 300_000, diagnostic: issue(c, 'SIGN_IN_INCOMPLETE', error) });
  return handle;
}
export function redeem(c: Web, handle: unknown) {
  if (typeof handle !== 'string' || handle.length !== 36) return null;
  const key = sha256(handle);
  const entry = returns.get(key);
  if (!entry || !matches(c, entry)) return null;
  returns.delete(key);
  const { connection, independent, diagnostic } = entry;
  return { connection, independent, diagnostic };
}
