import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import type { ServiceDefinition } from '../server/plugins/api.ts';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'swb-feedback-'));
process.env.SWITCHBOARD_DATA_DIR = dir;
process.env.SWITCHBOARD_PUBLIC_URL = 'http://localhost';
const database = await import('../server/db.ts');
const { initKey } = await import('../server/crypto.ts');
const { createUser, createToken, createSession } = await import('../server/users.ts');
const { plugins } = await import('../server/plugins/manager.ts');
const { startConnect } = await import('../server/connections.ts');
const { feedback } = await import('../server/routes/feedback.ts');
const { HttpError } = await import('../server/http.ts');
initKey();
database.initDb();
const originalFetch = globalThis.fetch;
after(async () => {
  globalThis.fetch = originalFetch;
  database.db.close();
  await fs.rm(dir, { recursive: true, force: true });
});
const user = createUser('owner', 'user'),
  other = createUser('other', 'admin');
const service: ServiceDefinition = {
  id: 'github',
  name: 'Example',
  baseUrl: 'https://api.github.com',
  allowedHosts: ['api.github.com', 'uploads.github.com'],
  authMethods: [
    {
      id: 'local',
      name: 'Local',
      connect: () => ({ credentials: { synthetic: true } }),
      authorize(req) {
        req.headers.set('authorization', 'Bearer synthetic');
      },
    },
  ],
};
plugins.services.set(service.id, { service, pluginId: 'sample' });
const repo = 'example/sample';
plugins.plugins.set('sample', {
  id: 'sample',
  dir: '',
  enabled: true,
  status: 'active',
  logs: [],
  overridesBuiltin: false,
  manifest: { id: 'sample', name: 'Sample', version: '1.2.3' },
  origin: 'installed',
  services: [service],
  source: { type: 'github', repo, path: '', commit: 'abc' },
});
for (const owner of [user, other]) {
  const created = await startConnect(owner, { service: service.id, name: 'Test' });
  assert.equal(created.status, 'connected');
}
const app = new Hono();
app.onError((e, c) => c.json({ error: e.message }, e instanceof HttpError ? (e.status as any) : 500));
app.route('/api/feedback', feedback);
const cookie = (id: string) => ({ cookie: 'switchboard_session=' + createSession(id) });
const headers = cookie(user.id);
function request(route: string, data?: unknown, auth: Record<string, string> = headers) {
  return app.request('/api/feedback/' + route, {
    method: data ? 'POST' : 'GET',
    headers: { origin: 'http://localhost', 'content-type': 'application/json', ...auth },
    body: JSON.stringify(data),
  });
}
const options = (await (await request('options')).json()) as any;
const account = options.connections[0];
const selection = { target: 'plugin:sample', repo, connection: account.id, binding: account.binding };
const draft = { ...selection, title: '[Feedback] Allow edits', body: 'Reviewed text', kind: 'feedback', consent: true };
const asset = 'https://github.com/user-attachments/assets/00000000-0000-0000-0000-000000000000';
const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
let writes: { url: string; body: unknown }[], reads: string[], status: number, push: boolean, privateRepo: boolean;
beforeEach(() => {
  writes = [];
  reads = [];
  status = 201;
  push = true;
  privateRepo = false;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer synthetic');
    assert.equal(init?.redirect, 'manual');
    if (init?.method === 'POST') {
      writes.push({ url, body: init.body });
      if (url.startsWith('https://uploads.github.com/')) return Response.json({ url: asset }, { status: 201 });
      return Response.json({ number: 7, labels: [{ name: 'feedback' }], message: 'DO_NOT_ECHO' }, { status });
    }
    reads.push(url);
    if (url === 'https://api.github.com/user') return Response.json({ id: 42, login: 'example' });
    assert.equal(url, 'https://api.github.com/repos/' + repo);
    return Response.json({ id: 5, private: privateRepo, full_name: repo, has_issues: true, permissions: { push } });
  };
});
async function review() {
  const response = await request('review', selection);
  const info = (await response.json()) as any;
  assert.equal(response.status, 200, JSON.stringify(info));
  assert.equal(info.login, 'example');
  return info.ticket;
}
test('only the signed-in owner can review the recorded source and local connection', async () => {
  assert.equal(options.connections.length, 1);
  assert.equal(options.targets[0].repo, 'tader/switchboard');
  assert.equal(options.targets[1].repo, repo);
  assert.deepEqual(options.targets[1].services, ['github']);
  assert.equal(
    (await request('options', undefined, { authorization: 'Bearer ' + createToken(user.id, 'fixture', null).secret }))
      .status,
    403,
  );
  assert.equal((await request('review', selection, cookie(other.id))).status, 400);
  assert.equal((await request('review', selection, { ...headers, origin: 'https://example.invalid' })).status, 403);
  for (const extra of [{ binding: 'stale' }, { target: 'core' }, { repo: 'example/other' }, { body: 'unreviewed' }]) {
    assert.equal((await request('review', { ...selection, ...extra })).status, 400);
  }
  assert.deepEqual(reads, []);
  assert.deepEqual(writes, []);
});
test('review is read only, approval is explicit and one use, and only reviewed content is sent', async () => {
  const ticket = await review();
  assert.equal(reads.length, 2);
  const data = { ...draft, ticket, image };
  assert.equal((await request('submit', { ...data, consent: false })).status, 400);
  assert.deepEqual(writes, []);
  const result = await request('submit', data);
  assert.deepEqual(await result.json(), { url: 'https://github.com/' + repo + '/issues/7', labeled: true });
  assert.equal((await request('submit', data)).status, 409);
  assert.deepEqual(writes, [
    {
      url: 'https://uploads.github.com/user-attachments/assets?name=screenshot.png&content_type=image%2Fpng&repository_id=5',
      body: Buffer.from(image, 'base64'),
    },
    {
      url: 'https://api.github.com/repos/' + repo + '/issues',
      body: JSON.stringify({
        title: draft.title,
        body: draft.body + '\n\n![Screenshot](' + asset + ')',
        labels: ['feedback'],
      }),
    },
  ]);
});
test('changes in session, visibility or upload access cannot bypass review', async () => {
  let ticket = await review();
  assert.equal((await request('submit', { ...draft, ticket }, cookie(user.id))).status, 409);
  assert.equal(reads.length, 2);
  ticket = await review();
  privateRepo = true;
  assert.equal((await request('submit', { ...draft, ticket })).status, 400);
  push = false;
  assert.equal((await request('submit', { ...draft, ticket: await review(), image })).status, 400);
  assert.deepEqual(writes, []);
});
test('failed writes are never replayed and upstream details remain private', async () => {
  for (status of [401, 403, 500]) {
    const result = await request('submit', { ...draft, ticket: await review() });
    assert.equal(result.status, 400);
    const text = await result.text();
    assert.doesNotMatch(text, /DO_NOT_ECHO/);
    assert.match(text, status === 401 ? /Reconnect/ : status === 403 ? /Issues read and write/ : /before trying again/);
  }
  assert.equal(writes.length, 3);
});
test('a silently dropped bug label is reported', async () => {
  const result = await request('submit', { ...draft, kind: 'bug', title: '[Bug] Example', ticket: await review() });
  assert.equal(((await result.json()) as any).labeled, false);
  assert.deepEqual(JSON.parse(String(writes[0].body)).labels, ['bug']);
});
test('a changed or unrecorded plugin source cannot redirect a reviewed issue', async () => {
  const ticket = await review();
  const plugin = plugins.plugins.get('sample')!;
  const source = plugin.source!;
  try {
    plugin.source = { ...source, repo: 'example/replacement' };
    assert.equal((await request('submit', { ...draft, ticket })).status, 400);
    plugin.source = undefined;
    const current = (await (await request('options')).json()) as typeof options;
    assert.equal(current.targets.find((t: { id: string }) => t.id === selection.target).repo, '');
    assert.equal((await request('review', selection)).status, 400);
    assert.equal(reads.length, 2);
    assert.deepEqual(writes, []);
  } finally {
    plugin.source = source;
  }
});

test('attachment errors stop issue publication and the response cannot inject Markdown', async () => {
  const ticket = await review();
  const mock = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith('https://uploads.github.com/'))
      return Response.json({ url: asset + ') [injected](https://example.invalid' }, { status: 201 });
    return mock(input, init);
  };
  const result = await request('submit', { ...draft, ticket, image });
  assert.equal(result.status, 400);
  const text = await result.text();
  assert.match(text, /already uploaded/);
  assert.doesNotMatch(text, /injected/);
  assert.deepEqual(writes, []);
});
