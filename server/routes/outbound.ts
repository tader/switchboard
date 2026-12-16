import { randomUUID, type X509Certificate } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { type Env, requireAdmin, requireUser } from '../auth.ts';
import { sha256 } from '../crypto.ts';
import { badRequest, forbidden, HttpError } from '../http.ts';
import { inspect, describe, parseCA } from '../ca-review.ts';
import { disabledReason } from '../launcher-policy.ts';
import { mutate, listTrust, retryActivation } from '../outbound-store.ts';

type Review = {
  id: string;
  expires: number;
  choices: Map<string, X509Certificate>;
  selected?: string;
  token?: string;
};
const reviews = new Map<string, Review>();
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const expired = () => badRequest('Review expired or changed. Review the certificate again.');
function flow(c: Context<Env>, id: string) {
  if (typeof id !== 'string' || !uuid.test(id)) throw badRequest('Invalid review flow.');
  return sha256(c.get('sessionToken')!) + id;
}
function select(review: Review, fingerprint: string) {
  if (!review.choices.has(fingerprint)) throw expired();
  review.selected = fingerprint;
  review.token = randomUUID();
  return { review: review.id, token: review.token, fingerprint };
}

export const outbound = new Hono<Env>();
outbound.use(
  '*',
  requireUser,
  requireAdmin,
  async (c, next) => {
    if (!c.get('sessionToken') || c.req.header('authorization'))
      throw forbidden('Use an administrator browser session.');
    if (disabledReason && c.req.method !== 'GET') throw forbidden(disabledReason);
    c.header('Cache-Control', 'no-store');
    await next();
  },
  bodyLimit({ maxSize: 100 * 1024, onError: (c) => c.json({ error: 'Certificate input too large.' }, 413) }),
);
outbound.get('/', (c) => c.json(listTrust()));
outbound.post('/retry', async (c) => {
  const state = await retryActivation();
  return c.json(
    { ...state, error: state.paused ? 'Managed HTTPS remains paused.' : undefined },
    state.paused ? 503 : 200,
  );
});

outbound.post('/review', async (c) => {
  const body = await input(c);
  const key = flow(c, body?.flow);
  reviews.delete(key);
  for (const [id, r] of reviews) if (r.expires <= Date.now()) reviews.delete(id);
  if (reviews.size >= 100) throw new HttpError(429, 'Too many reviews. Try again later.');
  const { url, pem } = body;
  if (!((typeof pem === 'string' && url === undefined) || (typeof url === 'string' && pem === undefined)))
    throw badRequest('Provide one certificate or one HTTPS URL.');
  const review: Review = { id: randomUUID(), expires: Date.now() + 300000, choices: new Map() };
  reviews.set(key, review);
  try {
    const candidates =
      pem !== undefined
        ? [{ x: parseCA(pem), reason: undefined }]
        : await inspect(url, c.get('user').id, c.req.raw.signal);
    if (reviews.get(key) !== review) throw expired();
    const entries = candidates.map(({ x, reason }) => {
      if (!reason) review.choices.set(x.fingerprint256, x);
      return { ...describe(x), reason };
    });
    const first = entries.find((x) => !x.reason);
    return c.json({ entries, review: review.id, ...(first ? select(review, first.fingerprint) : {}) });
  } catch (e) {
    if (reviews.get(key) === review) reviews.delete(key);
    throw e;
  }
});
outbound.post('/select', async (c) => {
  const b = await input(c);
  const key = flow(c, b?.flow),
    r = reviews.get(key);
  if (!r || r.id !== b.review || r.expires <= Date.now()) throw expired();
  if (b.cancel === true) {
    reviews.delete(key);
    return c.json({ ok: true });
  }
  return c.json(select(r, b.fingerprint));
});

async function change(c: Context<Env>, action: 'approve' | 'remove') {
  const b = await input(c);
  if (
    typeof b?.operation !== 'string' ||
    !uuid.test(b.operation) ||
    typeof b.fingerprint !== 'string' ||
    !/^([A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(b.fingerprint)
  )
    throw badRequest('Invalid certificate operation.');
  const result = await mutate(
    { actor: c.get('user').id, action, operation: b.operation, fingerprint: b.fingerprint },
    action === 'approve'
      ? () => {
          const key = flow(c, b.flow),
            r = reviews.get(key);
          if (
            !r ||
            r.id !== b.review ||
            r.token !== b.token ||
            r.selected !== b.fingerprint ||
            r.expires <= Date.now() ||
            b.acknowledged !== true
          )
            throw expired();
          reviews.delete(key);
          return parseCA(r.choices.get(b.fingerprint)!.toString()).toString();
        }
      : undefined,
  );
  const failed = result.activation !== 'active';
  return c.json(
    {
      ...result,
      committed: true,
      error: failed ? 'Change saved. Managed HTTPS is paused. Retry activation.' : undefined,
    },
    failed ? 503 : 200,
  );
}
outbound.post('/confirm', (c) => change(c, 'approve'));
outbound.delete('/', (c) => change(c, 'remove'));

async function input(c: Context<Env>) {
  try {
    return await c.req.json();
  } catch {
    throw badRequest('Invalid certificate input.');
  }
}
