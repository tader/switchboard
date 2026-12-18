import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import setup from './support/view-service.ts';
import type { ViewScreen } from '../server/plugins/api.ts';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'swb-views-'));
process.env.SWITCHBOARD_DATA_DIR = dir;
process.env.SWITCHBOARD_PUBLIC_URL = 'http://localhost';
const database = await import('../server/db.ts');
const { initKey } = await import('../server/crypto.ts');
const { createUser, createToken, createSession, deleteSession } = await import('../server/users.ts');
const { plugins } = await import('../server/plugins/manager.ts');
const { validateViews, parseScreen } = await import('../server/view-schema.ts');
const { startConnect } = await import('../server/connections.ts');
const { api } = await import('../server/routes/connections.ts');
const { HttpError } = await import('../server/http.ts');
const { requestOrigin } = await import('../server/request-origin.ts');
const { setConnectionPolicy, invalidateConnectionPolicies } = await import('../server/connection-policies.ts');
initKey();
database.initDb();
after(async () => {
  database.db.close();
  await fs.rm(dir, { recursive: true, force: true });
});
const user = createUser('owner', 'user'),
  admin = createUser('other', 'admin');
const session = createSession(user.id);
const services = setup({ capabilities: { connectionViews: 1 } }).services!;
const [docs, review] = services;
const editor = docs.views![0];
review.connectionPolicies = [{ key: 'allow', label: 'Allow decisions' }];
review.views![0].commands.approve.policy = 'allow';
for (const service of services) {
  validateViews(service);
  plugins.services.set(service.id, { service, pluginId: 'sample' });
}
const app = new Hono();
app.onError((e, c) => c.json({ error: e.message }, e instanceof HttpError ? (e.status as any) : 500));
app.route('/api', api);
async function connect(name: string, service = docs.id) {
  const result = await startConnect(user, { name, service });
  assert.equal(result.status, 'connected');
  return result.connection;
}
const a = await connect('first'),
  b = await connect('second');
const cookie = (token: string) => ({ cookie: 'switchboard_session=' + token });
const headers = cookie(session);
function request(route: string, data?: unknown, auth: Record<string, string> = headers) {
  return app.request('/api/connections' + route, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { origin: 'http://localhost', 'content-type': 'application/json', ...auth },
    body: data === undefined ? undefined : typeof data === 'string' ? data : JSON.stringify(data),
  });
}
const root = (id: string) => '/' + id + '/views/templates';
const render = { version: 1, query: {} };
async function open(id: string) {
  const response = await request(root(id) + '/render', render);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return response.json() as Promise<any>;
}
const save = (stamp: string, body = 'private-draft') => ({
  version: 1,
  stamp,
  intentId: crypto.randomUUID(),
  input: { body, selected: 'one', revision: '0' },
});

test('views only appear and run for the owning local browser session', async () => {
  const route = root(a.id) + '/render';
  const list = (await (await request('')).json()) as any[];
  assert.deepEqual(list[0].views, [{ id: 'templates', title: 'Templates', version: 1 }]);
  for (const scope of [null, [a.id]]) {
    const token = createToken(user.id, 'fixture', scope).secret;
    const auth = { authorization: 'Bearer ' + token };
    assert.ok(!((await (await request('', undefined, auth)).json()) as any[])[0].views);
    assert.equal((await request(route, render, auth)).status, 403);
  }
  assert.equal((await request(route, render, cookie(createSession(admin.id)))).status, 404);
  assert.equal((await request(route, render, {})).status, 401);
  assert.equal((await request(route, render, { ...headers, origin: 'https://example.invalid' })).status, 403);
  assert.equal((await request(root(a.name) + '/render', render)).status, 404);
  await requestOrigin.run(
    { url: 'https://example.invalid', generation: 'test', mode: 'instant', signal: new AbortController().signal },
    async () => {
      const auth = {
        cookie: '__Host-switchboard_session=' + createSession(user.id),
        origin: 'https://example.invalid',
      };
      assert.equal((await request(route, render, auth)).status, 403);
      assert.ok(!((await (await request('', undefined, auth)).json()) as any[])[0].views);
    },
  );
});

test('isolation, validation, optimistic concurrency and metadata-only activity', async () => {
  const { stamp } = await open(a.id);
  const write = root(a.id) + '/commands/save';
  assert.equal((await request(root(b.id) + '/commands/save', save(stamp))).status, 409);
  assert.equal((await request(write, save(stamp), cookie(createSession(user.id)))).status, 409);
  assert.equal((await request(write, { ...save(stamp), input: { user: 'spoof' } })).status, 400);
  assert.equal((await request(write, save(stamp, ''))).status, 422);
  assert.equal((await request(write, save(stamp))).status, 200);
  const conflict = await request(write, save(stamp, 'different'));
  assert.equal(conflict.status, 409);
  assert.equal(((await conflict.json()) as any).latest.values.body, 'private-draft');
  assert.equal((await open(a.id)).screen.detail.fields[0].value, 'private-draft');
  assert.notEqual((await open(b.id)).screen.detail.fields[0].value, 'private-draft');
  const logs = database.all("SELECT * FROM audit_log WHERE method='VIEW'");
  assert(logs.some(r => r.status === 200 && r.url === '/views/templates/commands/save'));
  assert(!JSON.stringify(logs).includes('private-draft'));
  assert(logs.every(r => !r.request_body && !r.request_headers));
});

test('stale registration and binding cannot receive commands', async () => {
  const c = await connect('third');
  const path = root(c.id) + '/commands/save';
  let page = await open(c.id);
  plugins.services.set(docs.id, { service: docs, pluginId: 'sample' });
  assert.equal((await request(path, save(page.stamp))).status, 409);
  page = await open(c.id);
  invalidateConnectionPolicies(c.id);
  assert.equal((await request(path, save(page.stamp))).status, 409);
});

test('review command confirmation and live policy revocation', async () => {
  const r = await connect('review', review.id);
  const path = '/' + r.id + '/views/review';
  const page = (await (await request(path + '/render', render)).json()) as any;
  assert(page.commands.approve.disabled);
  assert.equal(page.commands.approve.confirm.accept, 'Approve');
  const approve = () => request(path + '/commands/approve', { ...save(page.stamp), input: {} });
  assert.equal((await approve()).status, 403);
  const grant = (value: boolean) => setConnectionPolicy(r.id, 'allow', value, r.bindingRevision);
  grant(true);
  const cmd = review.views![0].commands.approve,
    run = cmd.run;
  cmd.run = async (input, ctx) => {
    await Promise.resolve();
    grant(false);
    return run(input, ctx);
  };
  assert.equal((await approve()).status, 403);
  cmd.run = run;
  grant(true);
  assert.equal((await approve()).status, 200);
  assert.equal(((await (await request(path + '/render', render)).json()) as any).screen.text, 'Approved');
});

test('invalid inputs and unsupported screens fail closed', async () => {
  assert.throws(() => validateViews({ ...docs, views: [editor, editor] }));
  assert.throws(() => validateViews({ ...docs, views: [{ ...editor, methods: ['missing'] }] }));
  assert.throws(() =>
    validateViews({
      ...docs,
      views: [{ ...editor, querySchema: { ...editor.querySchema, additionalProperties: true as never } }],
    }),
  );
  const parse = (s: unknown) => parseScreen(editor, s, {});
  assert.throws(() => parse({ kind: 'text', text: 'ok', html: 'extra' }));
  assert.throws(() => parse({ kind: 'submit', command: 'missing', label: 'Save', args: {} }));
  assert.throws(() => parse({ kind: 'collection', rows: Array(101).fill({ id: 'r', title: 'T', query: {} }) }));
  let deep: ViewScreen = { kind: 'text', text: 'end' };
  for (let i = 0; i < 8; i++) deep = { kind: 'stack', children: [deep] };
  assert.throws(() => parse(deep));
  const route = root(a.id) + '/render';
  assert.equal((await request(route, '{"version":1,"version":1,"query":{}}')).status, 400);
  assert.equal((await request(route, { ...render, query: { selected: 'invalid' } })).status, 409);
  assert.equal((await request(route, { ...render, extra: 'x'.repeat(1024 * 1024) })).status, 413);
  const original = editor.render;
  try {
    editor.render = async () => {
      throw Error('sensitive failure');
    };
    const response = await request(route, render);
    assert.equal(response.status, 502);
    assert(!(await response.text()).includes('sensitive failure'));
    const disposable = createSession(user.id);
    editor.render = async () => {
      deleteSession(disposable);
      return { kind: 'text', text: 'hidden' };
    };
    assert.equal((await request(route, render, cookie(disposable))).status, 401);
  } finally {
    editor.render = original;
  }
});

test('view requests use the bound host, block render writes, never replay commands or log nested payloads', async () => {
  const { createServer } = await import('node:http');
  const calls: string[] = [];
  const upstream = createServer((req, res) => {
    calls.push(req.method!);
    res.writeHead(401);
    res.end();
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  assert(address && typeof address !== 'string');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  const original = editor.render,
    run = editor.commands.save.run;
  try {
    docs.baseUrl = baseUrl;
    editor.render = async (_q, ctx) => {
      await assert.rejects(ctx.request({ method: 'POST', url: '/private' }));
      await assert.rejects(ctx.request({ method: 'GET', url: 'https://example.invalid/blocked' }));
      return { kind: 'text', text: 'Ready' };
    };
    editor.commands.save.run = async (_input, ctx) => {
      const response = await ctx.request({ method: 'POST', url: '/nested-private', body: 'nested-payload' });
      assert.equal(response.status, 401);
      return { kind: 'uncertain' };
    };
    const page = await open(a.id);
    const response = await request(root(a.id) + '/commands/save', save(page.stamp));
    assert.equal(response.status, 502);
    assert.deepEqual(calls, ['POST']);
    assert(!JSON.stringify(database.all('SELECT * FROM audit_log')).includes('nested-'));
  } finally {
    editor.render = original;
    editor.commands.save.run = run;
    delete docs.baseUrl;
    upstream.close();
  }
});

test('service lifecycle cancels a pending render and releases its lease', async () => {
  const original = editor.render;
  let wake!: () => void;
  const ready = new Promise<void>(resolve => {
    wake = resolve;
  });
  try {
    editor.render = (_q, ctx) =>
      new Promise((_resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true });
        wake();
      });
    const result = request(root(a.id) + '/render', render);
    await ready;
    await plugins.fenceLifecycle(['sample'], async () => {});
    assert.equal((await result).status, 504);
  } finally {
    editor.render = original;
  }
});

test('matrix fields share choices and toolbar actions must match the view', () => {
  const options = [
    { label: 'Off', value: '0' },
    { label: 'On', value: '1' },
  ];
  const field = { type: 'select', key: 'one', label: 'First', options, value: '0' };
  const form = {
    kind: 'form',
    key: 'settings',
    matrix: { subject: 'Target', status: 'Current' },
    title: 'Settings',
    fields: [field, { ...field, key: 'two', label: 'Second' }],
    actions: [],
  };
  const toolbar = { kind: 'toolbar', title: 'Settings', actions: [{ kind: 'navigate', label: 'Home', query: {} }] };
  assert.doesNotThrow(() => parseScreen(editor, { kind: 'stack', children: [toolbar, form] }, {}));
  assert.throws(() =>
    parseScreen(editor, { ...form, fields: [field, { ...field, key: 'two', options: [options[0]] }] }, {}),
  );
  assert.throws(() =>
    parseScreen(editor, { ...form, fields: [{ type: 'text', key: 'bad', label: 'Bad', value: '' }] }, {}),
  );
  assert.throws(() =>
    parseScreen(
      editor,
      { ...toolbar, actions: [{ kind: 'submit', label: 'Start', command: 'unknown', args: {} }] },
      {},
    ),
  );
});

test('toolbar selectors validate the active option and every navigation query', () => {
  const selector = { label: 'Filter', selected: 1, options: [{ label: 'Open', query: {} }, { label: 'All', query: {} }] };
  const parse = (input: unknown) => parseScreen(editor, { kind: 'toolbar', actions: [], selector: input }, {});
  assert.doesNotThrow(() => parse(selector));
  assert.throws(() => parse({ ...selector, selected: 2 }));
  assert.throws(() => parse({ ...selector, options: [selector.options[0], selector.options[0]] }));
  assert.throws(() => parse({ ...selector, options: [...selector.options, { label: 'Bad', query: { unknown: 'x' } }] }));
});

test('owner file commands require an explicit upload and keep contents outside activity logs', async () => {
  const { stamp } = await open(a.id);
  const post = (cmd: string, data: object, auth = headers) => request(root(a.id) + '/commands/' + cmd, data, auth);
  const envelope = { ...save(stamp), input: {} };
  const base64 = Buffer.from('private-upload-content'.repeat(50000)).toString('base64');
  const input = { ...envelope, file: base64 };
  let calls = 0;
  editor.commands.transfer = {
    upload: true,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run(_, ctx) {
      calls++;
      assert.equal(Buffer.from(ctx.file!).toString('base64'), base64);
      return { kind: 'download', filename: 'export.json', base64 };
    },
  };
  try {
    validateViews(docs);
    const action = { kind: 'submit', label: 'Transfer', command: 'transfer', args: {} };
    assert.equal(parseScreen(editor, action, {}).commands.transfer.upload, true);
    assert.equal((await post('transfer', envelope)).status, 400);
    assert.equal((await post('transfer', { ...input, file: '!' })).status, 400);
    assert.equal((await post('save', { ...save(stamp), file: 'AA==' })).status, 400);
    assert.equal((await post('transfer', input, cookie(createSession(admin.id)))).status, 404);
    assert.equal(
      (
        await request(root(a.id) + '/commands/transfer', input, {
          authorization: 'Bearer ' + createToken(user.id, 'sample', [a.id]).secret,
        })
      ).status,
      403,
    );
    assert.equal(calls, 0);
    const response = await post('transfer', input);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { kind: 'download', filename: 'export.json', base64 });
    assert.equal(calls, 1);
    const logs = database.all("SELECT * FROM audit_log WHERE method='VIEW'");
    assert.ok(logs.every(r => !r.request_body && !r.request_headers));
    assert.ok(!JSON.stringify(logs).includes(base64.slice(0, 32)));
    editor.commands.transfer.run = async () => ({ kind: 'download', filename: '../unsafe.html', base64 });
    assert.equal((await post('transfer', input)).status, 502);
    editor.commands.transfer.run = async () => ({ kind: 'review', next: { bad: true } });
    assert.equal((await post('transfer', input)).status, 502);
    editor.commands.transfer.run = async () => ({ kind: 'review', next: {} });
    assert.deepEqual(await (await post('transfer', input)).json(), { kind: 'review', next: {} });
  } finally {
    delete editor.commands.transfer;
  }
});
