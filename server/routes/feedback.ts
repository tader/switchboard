import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { valid } from 'semver';
import { z } from 'zod';
import { requireUser, type Env } from '../auth.ts';
import { sessionUser } from '../users.ts';
import { plugins } from '../plugins/manager.ts';
import { listConnections, toView } from '../connections.ts';
import { one } from '../db.ts';
import { randomToken, sha256 } from '../crypto.ts';
import { PEER_MAX_MESSAGE } from '../peer-protocol.ts';
import { boundRequest, execute } from '../proxy.ts';
import { isGithubConnection, parseRepo } from '../plugins/github-access.ts';

interface Destination {
  id: string;
  name: string;
  repo: string;
  services: string[];
  builtins?: string[];
  version?: string;
  commit?: string;
}
function destinations(admin: boolean) {
  const builtins: string[] = [];
  const result: Destination[] = [{ id: 'core', name: 'Switchboard', repo: 'tader/switchboard', builtins, services: [] }];
  for (const p of plugins.plugins.values()) {
    const services = p.services.map(s => s.id);
    if (p.origin === 'builtin') {
      builtins.push('plugin:' + p.id);
      result[0].services.push(...services);
      continue;
    }
    if (!admin && !services.length) continue;
    let repo = '';
    try {
      if (p.source?.type === 'github' && parseRepo(p.source.repo).repo === p.source.repo) repo = p.source.repo;
    } catch {
      /* Leave unknown sources unavailable. Never fall back to core. */
    }
    const commit = p.source?.commit;
    result.push({
      id: 'plugin:' + p.id,
      name: p.manifest.name,
      repo,
      services,
      version: valid(p.manifest.version) ?? undefined,
      commit: commit && /^[a-f0-9]{40}$/.test(commit) ? commit.slice(0, 12) : undefined,
    });
  }
  return result;
}
const selection = z.strictObject({
  target: z.string().max(100),
  repo: z.string().max(256),
  connection: z.string().max(128),
  binding: z.string().max(256),
});
const submission = selection.extend({
  consent: z.literal(true),
  ticket: z.string().max(128),
  kind: z.enum(['bug', 'feedback']),
  title: z
    .string()
    .max(200)
    .refine(v => !!v.trim() && !/[\r\n]/.test(v)),
  body: z
    .string()
    .max(60000)
    .refine(v => !!v.trim()),
  image: z
    .string()
    .max(6 * 1024 * 1024)
    .optional(),
});
// Bind a single-use review to both the local selection and GitHub's identity and visibility.
// Keep no issue text, attachment or credentials while the user is reviewing.
const reviews = new Map<string, { expires: number; selectionHash: string; scope: string }>();
function selectionHash(c: Context<Env>, { target, repo, connection, binding }: z.infer<typeof selection>) {
  return sha256(JSON.stringify([c.get('sessionToken'), target, repo, connection, binding]));
}
// The peer frame also carries routing, headers and the authenticated caller.
const peerImageLimit = PEER_MAX_MESSAGE - 16 * 1024;
const unavailable = 'The destination or account changed. Check access again before sending.';
const denied =
  'Check that this account can see the repository and create issues. For a fine-grained token, grant Issues read and write for this repository. Check organization approval or SSO, then reconnect or select another account.';
class ReportError extends Error {}
function fail(message: string): never {
  throw new ReportError(message);
}
function client(c: Context<Env>, selected: z.infer<typeof selection>) {
  const user = c.get('user'),
    session = c.get('sessionToken')!;
  const { target, repo, connection, binding } = selected;
  const check = () => {
    const current = sessionUser(session);
    if (
      current?.id !== user.id ||
      !repo ||
      !destinations(current.role === 'admin').some(d => d.id === target && d.repo === repo)
    )
      fail(unavailable);
    const row = one('SELECT * FROM connections WHERE id=? AND user_id=?', connection, user.id);
    if (!row) fail(unavailable);
    if (!row.peer_id) {
      if (
        !binding ||
        row.binding_revision !== binding ||
        row.service_id !== 'github' ||
        row.kind !== 'http' ||
        row.status !== 'ok'
      )
        fail(unavailable);
      return;
    }
    const view = toView(row);
    if (!isGithubConnection(view) || view.status !== 'ok') fail(unavailable);
    if (!view.bindingRevision)
      fail('Update Switchboard on the sharing peer or choose another account. You can also submit manually.');
    if (!binding || view.bindingRevision !== binding) fail(unavailable);
    return view.peer;
  };
  const peer = check();
  const reconnect = peer
    ? 'Ask the owner to reconnect GitHub on the sharing peer or choose another account.'
    : 'Reconnect your GitHub account and check its permissions.';
  const accessDenied = peer
    ? 'Ask the connection owner to check repository access, Issues read and write permission and organization approval. Or choose another account.'
    : denied;
  const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(45000)]);
  const request = async (url: string, body?: string | Buffer) => {
    const headers: [string, string][] = [
      ['accept', 'application/vnd.github+json'],
      ['user-agent', 'Switchboard'],
    ];
    if (body) headers.push(['content-type', typeof body === 'string' ? 'application/json' : 'application/octet-stream']);
    const input = { url, method: body ? 'POST' : 'GET', headers, body };
    if (peer) {
      try {
        return (await execute(user, connection, input, signal, undefined, check, binding)).response;
      } catch (error) {
        if (body || error instanceof ReportError) throw error;
        fail('Could not verify the shared account. Check that the peer is online and still shares this connection.');
      }
    }
    return boundRequest(user, connection, input, signal, check, !body);
  };
  async function inspect() {
    const res = await request('https://api.github.com/repos/' + repo);
    if (!res.ok) {
      await res.body?.cancel();
      if (res.status === 401) fail(reconnect);
      if (res.status === 429 || res.headers.get('x-ratelimit-remaining') === '0')
        fail('GitHub is rate limiting this account. Wait or choose another account.');
      fail(accessDenied);
    }
    const data = (await res.json()) as {
      id: number;
      private: boolean;
      full_name: string;
      has_issues: boolean;
      archived?: boolean;
      disabled?: boolean;
      permissions?: { push?: boolean };
      visibility?: string;
    };
    if (
      !Number.isSafeInteger(data.id) ||
      data.id < 1 ||
      data.full_name?.toLowerCase() !== repo.toLowerCase() ||
      typeof data.private !== 'boolean'
    )
      fail(unavailable);
    if (!data.has_issues || data.archived || data.disabled)
      fail('This repository is archived or has issues disabled. Contact its maintainer.');
    const viewer = await request('https://api.github.com/user');
    if (!viewer.ok) fail(accessDenied);
    const { login, id } = (await viewer.json()) as { login: string; id: number };
    if (!Number.isSafeInteger(id) || typeof login !== 'string') fail(accessDenied);
    const info = { login, private: data.private, upload: data.permissions?.push === true };
    const scope = sha256(JSON.stringify([data.id, id, info, data.visibility]));
    return { scope, info, id: data.id };
  }
  return { inspect, request, peer, reconnect, accessDenied };
}

export const feedback = new Hono<Env>();
feedback.use(
  '*',
  async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  },
  requireUser,
  async (c, next) => {
    if (!c.get('sessionToken') || c.get('token'))
      return c.json({ error: 'Sign in to Switchboard to use a GitHub connection.' }, 403);
    await next();
  },
);
feedback.get('/options', c => {
  const user = c.get('user');
  const connections = listConnections(user.id)
    .filter(v => isGithubConnection(v) && v.status === 'ok' && (v.bindingRevision || v.peer))
    .map(v => ({
      id: v.id,
      name: v.name,
      account: v.account?.label,
      binding: v.bindingRevision ?? '',
      peer: v.peer?.name,
      imageLimit: v.peer ? peerImageLimit : undefined,
    }));
  return c.json({ connections, targets: destinations(user.role === 'admin') });
});
async function json(c: Context<Env>) {
  if (!c.req.header('content-type')?.startsWith('application/json')) return null;
  return c.req.json().catch(() => null);
}
feedback.post('/review', bodyLimit({ maxSize: 4096 }), async c => {
  const parsed = selection.safeParse(await json(c));
  if (!parsed.success) return c.json({ error: unavailable }, 400);
  try {
    const { scope, info } = await client(c, parsed.data).inspect();
    for (const [key, r] of reviews) if (r.expires <= Date.now()) reviews.delete(key);
    if (reviews.size >= 2048) return c.json({ error: 'Too many open reviews. Try again later.' }, 429);
    const ticket = randomToken();
    reviews.set(ticket, { scope, selectionHash: selectionHash(c, parsed.data), expires: Date.now() + 600000 });
    return c.json({ ...info, ticket });
  } catch (e) {
    return c.json(
      {
        error: e instanceof ReportError ? e.message : 'Could not check GitHub access. Reconnect this account or try again.',
      },
      400,
    );
  }
});
feedback.post('/submit', bodyLimit({ maxSize: 7 * 1024 * 1024 }), async c => {
  const parsed = submission.safeParse(await json(c));
  if (!parsed.success)
    return c.json({ error: 'Review the title, description, attachment and consent before submitting.' }, 400);
  const data = parsed.data;
  const proof = reviews.get(data.ticket);
  if (!proof || proof.expires <= Date.now() || proof.selectionHash !== selectionHash(c, data))
    return c.json({ error: 'This review expired or was already used. Check GitHub before trying again.' }, 409);
  reviews.delete(data.ticket);
  let stage: 'check' | 'upload' | 'issue' = 'check';
  let uploaded = false;
  try {
    const { inspect, request, peer, reconnect, accessDenied } = client(c, data);
    if (peer && data.image && data.image.length > peerImageLimit)
      fail('This image is too large for a shared connection. Use a smaller screenshot or submit manually.');
    const { scope, info, id } = await inspect();
    if (proof.scope !== scope) fail(unavailable);
    let body = data.body;
    if (data.image !== undefined) {
      if (!info.upload)
        fail('Uploading screenshots needs repository write access. Remove the image or choose another account.');
      const bytes = Buffer.from(data.image, 'base64');
      if (bytes.toString('base64') !== data.image || !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
        fail('Invalid PNG screenshot.');
      stage = 'upload';
      const upload = await request(
        'https://uploads.github.com/user-attachments/assets?name=screenshot.png&content_type=image%2Fpng&repository_id=' +
          id,
        bytes,
      );
      if (!upload.ok)
        fail(
          'GitHub refused the screenshot. Remove it and paste the redacted image in GitHub, or choose an account with write access.',
        );
      uploaded = true;
      const asset = ((await upload.json()) as { url?: string }).url;
      if (typeof asset !== 'string' || !/^https:\/\/github\.com\/user-attachments\/assets\/[a-f0-9-]{36}$/i.test(asset))
        fail('Unexpected attachment address. No issue was created.');
      body += '\n\n![Screenshot](' + asset + ')';
    }
    stage = 'issue';
    const response = await request(
      'https://api.github.com/repos/' + data.repo + '/issues',
      JSON.stringify({ title: data.title, body, labels: [data.kind] }),
    );
    if (response.status === 401) fail(reconnect);
    if (response.status === 429 || (response.headers.get('x-ratelimit-remaining') === '0' && !response.ok))
      fail('GitHub is rate limiting this account. Try again later.');
    if ([403, 404, 410].includes(response.status)) fail(accessDenied);
    if (response.status === 422) fail('GitHub rejected the issue. Check the title, body and repository permissions.');
    if (response.status !== 201) throw Error();
    const issue = (await response.json()) as { number: number; labels?: { name: string }[] };
    if (!Number.isSafeInteger(issue.number) || issue.number < 1) throw Error();
    return c.json({
      url: 'https://github.com/' + data.repo + '/issues/' + issue.number,
      labeled: Array.isArray(issue.labels) && issue.labels.some(l => l?.name === data.kind),
    });
  } catch (e) {
    const message =
      e instanceof ReportError
        ? e.message
        : stage === 'issue'
          ? 'GitHub may have received the issue. Check the repository before trying again.'
          : stage === 'upload'
            ? 'The upload could not be confirmed. No issue was created.'
            : 'Could not verify access. Try reconnecting the account.';
    return c.json({ error: message + (uploaded ? ' The screenshot was already uploaded to GitHub.' : '') }, 400);
  }
});
