import assert from 'node:assert/strict';
import { disabledReason } from '../../server/launcher-policy.ts';
import { initDb, one } from '../../server/db.ts';
import { refreshTrust, listTrust } from '../../server/outbound-store.ts';
import { outbound } from '../../server/routes/outbound.ts';
import { publicOAuthFetch } from '../../server/public-network.ts';
import { metadataAuthorities } from '../../server/metadata-trust.ts';

initDb();
outbound.onError((e: any, c) => c.json({ error: e.message }, e.status ?? 500));
const origin = process.env.FIXTURE_ORIGIN!;
const baseline = process.env.FIXTURE_BASELINE!;
const rollback = process.env.SWITCHBOARD_OUTBOUND_CA === 'disabled';
if (rollback) {
  assert.match(disabledReason!, /disabled by the administrator/);
  const state = listTrust();
  assert.equal(state.entries.length, 1);
  assert.equal(state.effective, null);
  assert.equal(state.inspectionEnabled, false);
  assert.equal(one('SELECT count(*) n FROM outbound_changes').n, 1);
  for (const path of ['/review', '/confirm', '/retry', '/']) {
    const response = await outbound.request(path, {
      method: path === '/' ? 'DELETE' : 'POST',
      headers: { cookie: 'switchboard_session=' + process.env.FIXTURE_SESSION, 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(response.status, 403);
  }
  assert.equal(one('SELECT count(*) n FROM metadata_certificates').n, 1);
  const response = await publicOAuthFetch(new URL(origin), undefined, AbortSignal.timeout(3000), {
    ca: metadataAuthorities(origin),
    allowPrivate: true,
  });
  assert.equal(await response.text(), 'ok');
} else {
  assert.equal(listTrust().change.activation, 'failed');
  const recovered = await refreshTrust();
  assert.equal(recovered.effective, 2);
  assert.equal(recovered.entries.length, 0);
  assert.equal(one("SELECT count(*) n FROM outbound_changes WHERE action='remove'").n, 1);
}
await assert.rejects(fetch(origin), (error: any) => error.cause?.code === 'SELF_SIGNED_CERT_IN_CHAIN');
assert.equal(await (await fetch(baseline)).text(), 'baseline');
if (!rollback) {
  const pinned = (url: string) =>
    publicOAuthFetch(new URL(url), undefined, AbortSignal.timeout(3000), {
      ca: metadataAuthorities(url),
      allowPrivate: true,
    });
  await assert.rejects(pinned(origin), { code: 'SELF_SIGNED_CERT_IN_CHAIN' });
  assert.equal(await (await pinned(baseline)).text(), 'baseline');
}
