import { bindViewOwner } from '../plugins/sandbox/views.ts';
import { localOperations } from '../plugins/sandbox/local.ts';
import { bindingStorageKey, isolatedDirectory, localClientRoles, localClients } from '../local-clients.ts';
import { Hono, type Context } from 'hono';
import type { Env } from '../auth.ts';
import { sessionUser } from '../users.ts';
import { requestOrigin } from '../request-origin.ts';
import { plugins } from '../plugins/manager.ts';
import type { ViewContext } from '../plugins/api.ts';
import { one } from '../db.ts';
import { decrypt, encrypt, randomToken, sha256 } from '../crypto.ts';
import { type ConnectionView, loadConnection } from '../connections.ts';
import { effectiveConnectionPolicies } from '../connection-policies.ts';
import { record } from '../audit.ts';
import { boundRequest } from '../proxy.ts';
import {
  commandBody,
  matches,
  parseOutcome,
  parseScreen,
  renderBody,
  viewLimit,
  encodedLimit,
} from '../view-schema.ts';

const registrations = new WeakMap<object, string>();
function generation(registration: object) {
  if (!registrations.has(registration)) registrations.set(registration, randomToken());
  return registrations.get(registration)!;
}
function eligible(c: Context<Env>) {
  return !!c.get('sessionToken') && !c.get('token') && !requestOrigin.getStore();
}
export function withViews(c: Context<Env>, connection: ConnectionView) {
  if (!eligible(c) || connection.peer || connection.status !== 'ok' || !connection.bindingRevision) return connection;
  const views = plugins
    .service(connection.serviceId)
    ?.views?.filter(v => v.version === 1 && (!v.methods || v.methods.includes(connection.methodId)))
    .map(({ id, title, version }) => ({ id, title, version }));
  return views?.length ? { ...connection, views } : connection;
}
class ViewError extends Error {
  status: 400 | 401 | 403 | 404 | 409 | 413 | 504;
  constructor(status: ViewError['status'], code: string) {
    super(code);
    this.status = status;
  }
}
function stale(): never {
  throw new ViewError(409, 'view_stale');
}

async function body(c: Context<Env>, upload: boolean) {
  const stream = c.req.raw.body;
  if (!stream || !/^application\/json(?:;|$)/i.test(c.req.header('content-type') ?? ''))
    throw new ViewError(400, 'view_input');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const part of stream) {
    size += part.length;
    if (size > viewLimit + (upload ? encodedLimit : 0)) throw new ViewError(413, 'view_size');
    chunks.push(part);
  }
  try {
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    const parsed = JSON.parse(raw);
    // Both envelopes have exactly two object levels. Count member separators outside strings
    // so even duplicate keys with different escape spellings are rejected.
    let quoted = false,
      members = 0;
    for (let i = 0; i < raw.length; i++) {
      if (quoted && raw[i] === '\\') i++;
      else if (raw[i] === '"') quoted = !quoted;
      else if (!quoted && raw[i] === ':') members++;
    }
    const inner = parsed.input ?? parsed.query;
    if (members !== Object.keys(parsed).length + Object.keys(inner).length) throw Error();
    if (size > viewLimit + (typeof parsed.file === 'string' ? parsed.file.length : 0)) throw Error();
    return parsed;
  } catch {
    throw new ViewError(400, 'view_input');
  }
}

async function dispatch(c: Context<Env>, commandId?: string) {
  const session = c.get('sessionToken'),
    user = c.get('user');
  if (!session || !eligible(c)) return c.json({ error: 'Session required' }, 403);
  const id = c.req.param('id')!,
    viewId = c.req.param('viewId')!;
  const started = Date.now();
  let status = 500;
  let audit: { id: string; name: string; serviceId: string } | undefined;
  let release: (() => void) | undefined;
  const cancel = new AbortController();
  const signal = AbortSignal.any([cancel.signal, c.req.raw.signal, AbortSignal.timeout(30000)]);
  try {
    const local = () => one('SELECT * FROM connections WHERE id = ? AND user_id = ? AND peer_id IS NULL', id, user.id);
    const row = local();
    if (!row) throw new ViewError(404, 'view_missing');
    const registration = plugins.services.get(row.service_id);
    const service = plugins.service(row.service_id);
    const view = service?.views?.find(
      v => v.version === 1 && v.id === viewId && (!v.methods || v.methods.includes(row.method_id)),
    );
    const command = commandId && view && Object.hasOwn(view.commands, commandId) ? view.commands[commandId] : undefined;
    if (!view || !registration || !row.binding_revision || (commandId && !command))
      throw new ViewError(404, 'view_missing');
    const data = await body(c, !!command?.upload);
    audit = { id, name: row.name, serviceId: row.service_id };
    const identity = bindingStorageKey(registration.pluginId, row);
    const scope = sha256(
      JSON.stringify([sha256(session), identity, row.method_id, generation(registration), viewId, 1]),
    );
    const render = command ? undefined : renderBody.safeParse(data).data;
    const submit = command ? commandBody.safeParse(data).data : undefined;
    if ((!render && !submit) || !!command?.upload !== (submit?.file !== undefined))
      throw new ViewError(400, 'view_input');
    if (data.stamp !== undefined) {
      let proof;
      try {
        proof = decrypt(data.stamp);
      } catch {
        stale();
      }
      if (proof?.scope !== scope) stale();
      if (!(proof.expires > Date.now())) throw new ViewError(409, 'view_expired');
    } else if (!render || Object.keys(render.query).length) stale();
    if (!matches(command?.inputSchema ?? view.querySchema, submit?.input ?? render!.query))
      throw new ViewError(400, 'view_input');

    // Lifecycle fences synchronously cancel producers before checking active leases.
    const lease = plugins.captureServiceContract(row.service_id, () => {
      cancel.abort();
      release?.();
      release = undefined;
    });
    release = lease.release;
    function checkAccess() {
      if (signal.aborted) throw new ViewError(504, 'view_interrupted');
      if (sessionUser(session!)?.id !== user.id) throw new ViewError(401, 'view_session');
      const current = local();
      if (
        !current ||
        current.binding_revision !== row.binding_revision ||
        current.service_id !== row.service_id ||
        current.method_id !== row.method_id ||
        current.status !== 'ok' ||
        plugins.services.get(row.service_id) !== registration
      )
        stale();
      try {
        lease.check();
        const { conn } = loadConnection(user.id, id);
        if (conn.id !== id || conn.bindingRevision !== row.binding_revision) stale();
      } catch {
        stale();
      }
      if (command?.policy && effectiveConnectionPolicies(current)[command.policy] !== true)
        throw new ViewError(403, 'view_denied');
    }
    checkAccess();
    const ctx: ViewContext = {
      ...(service && (service.localOperations || localOperations.has(service))
        ? {
            clientRoles: () => {
              checkAccess();
              return localClientRoles(user.id, id, identity);
            },
            clients: () => {
              checkAccess();
              return localClients(user.id, id, identity);
            },
          }
        : {}),
      binding: Object.freeze({ id, serviceId: row.service_id, methodId: row.method_id, storageKey: identity }),
      signal,
      checkAccess,
      request: input => boundRequest(user, id, input, signal, checkAccess, !command),
    };
    bindViewOwner(ctx, () => {
      const { conn } = loadConnection(user.id, id);
      return { user: user.id, config: conn.config, session: conn.credentials?.session };
    });
    const interrupted = new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(new ViewError(504, 'view_interrupted')), { once: true }),
    );
    const value = await Promise.race([
      interrupted,
      command
        ? command.run(submit!.input, {
            ...ctx,
            intentId: submit!.intentId,
            ...(submit!.file !== undefined ? { file: Buffer.from(submit!.file, 'base64') } : {}),
          })
        : view.render(render!.query, ctx),
    ]);
    checkAccess();
    if (command) {
      const result = parseOutcome(view, value);
      const code = { review: 200, download: 200, saved: 200, invalid: 422, conflict: 409, uncertain: 502 } as const;
      status = code[result.kind];
      return c.json(result, code[result.kind]);
    }
    const labels = new Map<string,string>();
    if (service && localOperations.has(service)) isolatedDirectory(user.id,id,identity,labels);
    const result = {
      ...parseScreen(view, value, effectiveConnectionPolicies(row),labels),
      stamp: encrypt({ scope, expires: Date.now() + 3600000 }),
    };
    if (Buffer.byteLength(JSON.stringify(result)) > viewLimit) throw Error();
    status = 200;
    return c.json(result);
  } catch (e) {
    if (e instanceof ViewError) {
      status = e.status;
      return c.json({ code: e.message, error: 'Connection view request failed' }, e.status);
    }
    status = 502;
    return c.json(commandId ? { kind: 'uncertain' } : { error: 'Unable to load this view' }, 502);
  } finally {
    cancel.abort();
    release?.();
    if (audit)
      record({
        userId: user.id,
        connection: audit,
        caller: { source: 'plugin', ip: null, userAgent: null, tokenId: null, tokenName: null },
        method: 'VIEW',
        url: '/views/' + viewId + (commandId ? '/commands/' + commandId : '/render'),
        status,
        durationMs: Date.now() - started,
      });
  }
}
export const views = new Hono<Env>();
views.post('/connections/:id/views/:viewId/render', c => dispatch(c));
views.post('/connections/:id/views/:viewId/commands/:commandId', c => dispatch(c, c.req.param('commandId')));
