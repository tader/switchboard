import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import type { ServiceDefinition } from '../server/plugins/api.ts';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-ops-'));
process.env.SWITCHBOARD_DATA_DIR = dir;
process.env.SWITCHBOARD_PUBLIC_URL = 'http://localhost';
const { initDb, all } = await import('../server/db.ts');
const { initKey } = await import('../server/crypto.ts');
const { createUser, createToken, createSession, updateToken, deleteToken } = await import('../server/users.ts');
const { plugins } = await import('../server/plugins/manager.ts');
const { validateLocalOperations } = await import('../server/local-schema.ts');
const { startConnect } = await import('../server/connections.ts');
const { api } = await import('../server/routes/connections.ts');
const { mcp } = await import('../server/mcp.ts');
initKey();
initDb();
after(async () => {
  (await import('../server/db.ts')).db.close();
  await fs.rm(dir, { recursive: true, force: true });
});
const user = createUser('owner', 'user');
const closed = { type: 'object', additionalProperties: false } as const;
let pause = async () => {};
const service: ServiceDefinition = {
  id: 'records',
  name: 'Records',
  authMethods: [
    {
      id: 'direct',
      name: 'Direct',
      connect: () => ({ credentials: {} }),
      authorize() {
        throw Error();
      },
    },
  ],
  localOperations: [
    {
      id: 'read',
      summary: 'Read a record',
      readOnly: true,
      inputSchema: { ...closed, properties: { note: { type: 'string' } } },
      outputSchema: { ...closed, properties: { value: { type: 'string' } }, required: ['value'] },
      async run(input, ctx) {
        await pause();
        ctx.checkAccess();
        return { status: 200, data: { value: ctx.storageKey + ctx.callerKey } };
      },
    },
  ],
  views: [
    {
      id: 'access',
      title: 'Access',
      version: 1,
      querySchema: { ...closed, properties: {} },
      commands: {},
      async render(_, ctx) {
        return { kind: 'text', text: ctx.binding.storageKey + ctx.clients!()[0].key };
      },
    },
  ],
};
validateLocalOperations(service);
plugins.services.set(service.id, { service, pluginId: 'sample' });
const app = new Hono().route('/api', api).route('/mcp', mcp);
async function connect(name: string) {
  const res = await startConnect(user, { name, service: service.id });
  assert.equal(res.status, 'connected');
  return res.connection.id;
}
const a = await connect('first'),
  b = await connect('second');
const { secret, token } = createToken(user.id, 'client', [a]);
function post(route: string, body: unknown, auth: Record<string, string> = { authorization: 'Bearer ' + secret }) {
  return app.request(route, {
    method: 'POST',
    headers: { ...auth, origin: 'http://localhost', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}
const route = (id: string) => '/api/connections/' + id + '/local-operations/read';
const call = () => post(route(a), { note: 'synthetic-private-value' });
test('catalog, owner view and both transports agree on binding and scoped principal', async () => {
  const cookie = { cookie: 'switchboard_session=' + createSession(user.id) };
  const view: any = await (
    await post('/api/connections/' + a + '/views/access/render', { version: 1, query: {} }, cookie)
  ).json();
  assert.equal((await post(route(a), {}, cookie)).status, 404);
  assert.equal((await post(route(b), {})).status, 404);
  assert.equal((await post(route(a), { callerKey: 'spoof' })).status, 400);
  const result = await call();
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await result.json(), { value: view.screen.text });
  for (const name of ['search_operations', 'get_operation', 'call_operation']) {
    const response: any = await (
      await post('/mcp', {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: { connection: a, operationId: 'read', body: {} } },
      })
    ).json();
    const data = response.result.structuredContent;
    if (name === 'call_operation') assert.equal(data.value, view.screen.text);
    else assert.equal((data.operations?.[0] ?? data).operationId, 'read');
  }
  const audit = all("SELECT * FROM audit_log WHERE method='LOCAL'");
  assert(audit.length >= 2);
  assert(!JSON.stringify(audit).includes('synthetic-private-value'));
  updateToken(user.id, token.id, { connectionIds: [a, b] });
  assert.deepEqual(await (await call()).json(), { value: view.screen.text });
  updateToken(user.id, token.id, { connectionIds: [b] });
  assert.equal((await call()).status, 404);
  updateToken(user.id, token.id, { connectionIds: [a, b] });
  assert.notDeepEqual(await (await call()).json(), { value: view.screen.text });
  pause = async () => deleteToken(user.id, token.id);
  assert.equal((await call()).status, 404);
});

test('role changes reset local caller identity only for removed connections', async () => {
  const { saveClientRole } = await import('../server/client-roles.ts');
  pause = async () => {};
  const role = saveClientRole(user.id, { name: 'Records', connectionIds: [a, b] });
  const client = createToken(user.id, 'reader', [], null, { roleId: role.id });
  const read = (id: string) => post(route(id), {}, { authorization: 'Bearer ' + client.secret });
  const before = await Promise.all([a, b].map(async id => {
    const response = await read(id);
    assert.equal(response.status, 200);
    return response.json();
  }));
  saveClientRole(user.id, { name: role.name, connectionIds: [b] }, role.id);
  assert.equal((await read(a)).status, 404);
  saveClientRole(user.id, role, role.id);
  assert.notDeepEqual(await (await read(a)).json(), before[0]);
  assert.deepEqual(await (await read(b)).json(), before[1]);
  deleteToken(user.id, client.token.id);
});

test('rejects duplicate IDs, upstream declarations, undeclared output and oversize inputs', async () => {
  const op = service.localOperations![0];
  assert.throws(() => validateLocalOperations({ ...service, localOperations: [op, op] }));
  assert.throws(() => validateLocalOperations({ ...service, baseUrl: 'https://example.invalid' }));
  assert.throws(() =>
    validateLocalOperations({ ...service, localOperations: [{ ...op, inputSchema: { type: 'object' } }] }),
  );
  const auth = { authorization: 'Bearer ' + createToken(user.id, 'second', [a]).secret };
  const catalog = await app.request('/api/connections/' + a + '/local-operations', { headers: auth });
  const data: any = await catalog.json();
  assert.equal(data.operations[0].operationId, 'read');
  assert.equal((await post(route(a), { note: 'a'.repeat(270000) }, auth)).status, 413);
  const original = op.run;
  try {
    op.run = () => ({ status: 200, data: { value: 'valid', unexpected: 'hidden-value' } });
    const rejected = await post(route(a), {}, auth);
    assert.equal(rejected.status, 502);
    assert(!JSON.stringify(await rejected.json()).includes('hidden-value'));
  } finally {
    op.run = original;
  }
});
