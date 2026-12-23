import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Env } from '../auth.ts';
import { record, callerFrom } from '../audit.ts';
import { one } from '../db.ts';
import { bindingStorageKey, localClients } from '../local-clients.ts';
import { localOperations } from '../plugins/sandbox/local.ts';
import { loadConnection } from '../connections.ts';
import { plugins } from '../plugins/manager.ts';
import { assertOriginActive } from '../request-origin.ts';
type LocalResult = {status:200|201;data:unknown} | {status:400|403|404|409|413|422;code:string;version?:number};

class AccessChanged extends Error {}
const unavailable = { status: 404, code: 'unavailable' } as const;
const invalid = { status: 400, code: 'invalid_input' } as const;
const limit = 256 * 1024;
type Reply = LocalResult | { status: 502 | 504; code: string };

export function localCatalog(serviceId: string) {
  const service = plugins.service(serviceId);
  return service && localOperations.get(service)?.map(({ id, summary, readOnly, inputSchema, outputSchema }) => ({
    operationId: id,
    summary,
    readOnly,
    inputSchema,
    outputSchema,
  }));
}

function current(c: Context<Env>, id: string) {
  const token = c.get('token');
  if (!token || (token.connectionIds && !token.connectionIds.includes(id))) return;
  return one(
    `SELECT c.id,c.name,c.service_id,c.binding_revision,t.token_hash FROM connections c
    JOIN users u ON u.id=c.user_id JOIN api_tokens t ON t.user_id=u.id
    WHERE c.id=? AND c.user_id=? AND t.id=? AND c.peer_id IS NULL AND u.disabled=0
    AND c.status='ok' AND c.binding_revision != '' AND (t.expires_at IS NULL OR t.expires_at>?)
    AND CASE WHEN t.role_id IS NULL THEN t.connection_ids IS NULL OR c.id IN (SELECT value FROM json_each(t.connection_ids))
      ELSE EXISTS(SELECT 1 FROM client_role_connections m JOIN client_roles r ON r.id=m.role_id WHERE r.user_id=t.user_id AND m.role_id=t.role_id AND m.connection_id=c.id) END`,
    id,
    c.get('user').id,
    token.id,
    Date.now(),
  );
}

export async function executeLocal(c: Context<Env>, id: string, operation: unknown, input: unknown, source: 'mcp' | 'call' = 'call'): Promise<Reply> {
  const row = current(c, id);
  if (!row) return unavailable;
  const registration = plugins.services.get(row.service_id);
  if (!registration) return unavailable;
  const op = localOperations.get(registration.service)?.find((x) => x.id === operation);
  if (!op) return unavailable;
  const started = Date.now(),
    user = c.get('user'),
    token = c.get('token')!;
  const storageKey = bindingStorageKey(registration.pluginId, row);
  const caller = () => localClients(user.id, id, storageKey, token.id)[0];
  const principal = caller();
  if (!principal) return unavailable;
  const { key: callerKey, roleKey: callerRoleKey } = principal;
  const cancel = new AbortController();
  const signal = AbortSignal.any([cancel.signal, c.req.raw.signal, AbortSignal.timeout(30000)]);
  let release: (() => void) | undefined;
  let status = 502;
  try {
    const lease = plugins.captureServiceContract(row.service_id, () => cancel.abort());
    release = lease.release;
    function checkAccess() {
      assertOriginActive();
      lease.check();
      const live = current(c, id);
      const client = caller();
      if (
        signal.aborted ||
        live?.token_hash !== row.token_hash ||
        live.binding_revision !== row.binding_revision ||
        plugins.services.get(row.service_id) !== registration ||
        client?.key !== callerKey ||
        client.roleKey !== callerRoleKey
      )
        throw new AccessChanged();
    }
    checkAccess();
    const { conn } = loadConnection(user.id, id);
    if (conn.id !== id || conn.bindingRevision !== row.binding_revision) throw new AccessChanged();
    if (Buffer.byteLength(JSON.stringify(input) ?? '') > limit || !op.input(input)) {
      status = 400;
      return invalid;
    }
    const interrupted = new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(Error()), { once: true }),
    );
    const value = await Promise.race([
      interrupted,
      op.run(input as Record<string, unknown>, { user:user.id, conn, storageKey, callerKey, callerRoleKey, checkAccess, signal }),
    ]);
    checkAccess();
    const raw = JSON.stringify(value);
    if (Buffer.byteLength(raw) > limit) throw Error();
    const result = JSON.parse(raw);
    if (result.status === 200 || result.status === 201) {
      if (!op.output(result.data)) throw Error();
      status = result.status;
      return { status: result.status, data: result.data };
    }
    if (
      ![400, 403, 404, 409, 413, 422].includes(result.status) ||
      typeof result.code !== 'string' ||
      !/^[a-z_]{1,64}$/.test(result.code)
    )
      throw Error();
    status = result.status;
    return {
      status: result.status,
      code: result.code,
      ...(Number.isSafeInteger(result.version) ? { version: result.version } : {}),
    };
  } catch (error) {
    if (error instanceof AccessChanged) {
      status = 404;
      return unavailable;
    }
    if (signal.aborted) {
      status = 504;
      return { status: 504, code: 'interrupted' };
    }
    return { status: 502, code: 'operation_failed' };
  } finally {
    cancel.abort();
    release?.();
    record({
      userId: user.id,
      connection: { id, name: row.name, serviceId: row.service_id },
      caller: callerFrom(c, source),
      method: 'LOCAL',
      url: '/local-operations/' + op.id,
      status,
      durationMs: Date.now() - started,
    });
  }
}

export const localRoutes = new Hono<Env>();
const path = '/connections/:id/local-operations';
localRoutes.get(path, (c) => {
  c.header('Cache-Control', 'no-store');
  const row = current(c, c.req.param('id'));
  const operations = row && localCatalog(row.service_id);
  return operations ? c.json({ operations }) : c.json(unavailable, 404);
});
localRoutes.post(path + '/:operation', bodyLimit({ maxSize: limit }), async (c) => {
  c.header('Cache-Control', 'no-store');
  if (!/^application\/json(?:;|$)/i.test(c.req.header('content-type') ?? '')) return c.json(invalid, 400);
  let input;
  try {
    input = await c.req.json();
  } catch {
    return c.json(invalid, 400);
  }
  const result = await executeLocal(c, c.req.param('id')!, c.req.param('operation'), input);
  return c.json('data' in result ? result.data : result, result.status);
});
