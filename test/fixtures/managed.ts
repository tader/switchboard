import http from 'node:http';
import tls from 'node:tls';
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { certificates } from './ca.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-'));
Object.assign(process.env, {
  SWITCHBOARD_DATA_DIR: dir,
  SWITCHBOARD_BUILTIN_PLUGINS_DIR: dir + '/builtin',
  SWITCHBOARD_WATCH_PLUGINS: 'false',
});
const { issue, root, issuer, other, leaf } = certificates(dir);
let hits = 0;
const servers: https.Server[] = [];
async function origin(pair: typeof leaf, ca = issuer) {
  const server = https.createServer({ key: pair.key, cert: pair.cert + ca.cert + root.cert }, (_, res) => {
    hits++;
    res.end('verified');
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'https://localhost:' + (server.address() as { port: number }).port;
}
const independent = issue('independent');
const trusted = await origin(issue('baseline', 'independent', false), independent);
tls.setDefaultCACertificates([...tls.getCACertificates('default'), independent.cert]);
const url = await origin(leaf);
const renewed = await origin(issue('renewed', 'issuer', false));
const sibling = await origin(issue('sibling', 'other', false), other);
const wrong = await origin(issue('wrong', 'issuer', false, 'DNS:wrong.invalid'));
const launcher = process.env.FIXTURE_LAUNCHER;
if (launcher) {
  for (const key of Object.keys(process.env))
    if (/^(http|https|no|all)_proxy$/i.test(key)) delete process.env[key];
  http.setGlobalProxyFromEnv(
    launcher === 'http'
      ? { HTTP_PROXY: process.env.FIXTURE_PROXY }
      : { HTTPS_PROXY: process.env.FIXTURE_PROXY, NO_PROXY: '*.localhost' },
  );
  // The recorder distinguishes the native request (hostname) from pinned CONNECT (IP).
  await assert.rejects(new Promise((resolve, reject) => https.get(url, resolve).on('error', reject)));
}
const { activate, retire, inspectionEnabled } = await import('../../server/outbound-transport.ts');
try {
  const { initDb, run } = await import('../../server/db.ts');
  const { initKey, encrypt } = await import('../../server/crypto.ts');
  const { plugins } = await import('../../server/plugins/manager.ts');
  const { execute } = await import('../../server/proxy.ts');
  const { createUser } = await import('../../server/users.ts');
  const { publicOAuthFetch } = await import('../../server/public-network.ts');
  initKey();
  initDb();
  const user = createUser('tester', 'admin');
  const folder = dir + '/builtin/fixture';
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(folder + '/plugin.json', JSON.stringify({ name: 'Fixture', id: 'fixture', version: '1.0.0' }));
  fs.writeFileSync(
    folder + '/index.mjs',
    `export default function(){
   globalThis.fixtureCall=async url=>(await fetch(url)).text();
   return {services:[{id:'fixture',name:'Fixture',baseUrl:'${url}',authMethods:[{id:'test',connect(){},authorize(){}}]}]};
 }`,
  );
  run(
    "INSERT INTO connections(id,user_id,service_id,method_id,name,credentials_enc,created_at,updated_at) VALUES('fixture',?,'fixture','test','Fixture',?,1,1)",
    user.id,
    encrypt({}),
  );
  const proxy = async () => (await execute(user, 'fixture', { method: 'GET', url })).response.text();
  const pinned = async () =>
    (
      await publicOAuthFetch(new URL(url), undefined, AbortSignal.timeout(3000), { ca: [], allowPrivate: true })
    ).text();
  await assert.rejects(fetch(url));
  activate([], () => {});
  await plugins.start();
  const plugin = () => (globalThis as any).fixtureCall(url);
  for (const call of [proxy, plugin, pinned]) await assert.rejects(call());
  assert.equal(hits, 0);
  await retire();
  activate([issuer.cert], () => {});
  if (process.env.FAIL_PROXY) {
    for (const call of [proxy, plugin, pinned]) await assert.rejects(call());
    assert.equal(hits, 0);
  } else {
    for (const call of [proxy, plugin, pinned]) assert.equal(await call(), 'verified');
    assert.equal(await (await fetch(renewed)).text(), 'verified');
    await assert.rejects(fetch(wrong), (e: any) => e.cause?.code === 'ERR_TLS_CERT_ALTNAME_INVALID');
    await assert.rejects(fetch(sibling));
    assert.equal(hits, 4);
    await retire();
    assert.throws(() =>
      activate([], () => {
        throw Error('activation failed');
      }),
    );
    for (const call of [proxy, plugin, pinned]) await assert.rejects(call());
    activate([], () => {});
    for (const call of [proxy, plugin, pinned]) await assert.rejects(call());
    assert.equal(hits, 4);
    assert.equal(await (await fetch(trusted)).text(), 'verified');
    assert.equal(
      await (
        await publicOAuthFetch(new URL(url), undefined, AbortSignal.timeout(3000), {
          allowPrivate: true,
          ca: [issuer.cert],
        })
      ).text(),
      'verified',
    );
    await assert.rejects(plugin());
  }
  if (process.env.https_proxy || launcher) {
    assert.equal(inspectionEnabled, false);
    const { inspect } = await import('../../server/ca-review.ts');
    await assert.rejects(inspect('https://fixture.example', 'tester', AbortSignal.timeout(100)), {
      status: 403,
      code: 'inspection_disabled',
    });
  }
} finally {
  await retire();
  for (const server of servers) server.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
