import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Agent, setGlobalDispatcher, getGlobalDispatcher } from 'undici';

const dir = process.env.FIXTURE_DIR!;
const url = process.env.FIXTURE_URL!;
const mode = process.env.FIXTURE_POLICY;
if (mode === 'crl') {
  https.globalAgent = new https.Agent({
    crl: [fs.readFileSync(dir + '/revoked.pem'), fs.readFileSync(dir + '/root-crl.pem')],
  });
} else {
  const Source: typeof Agent =
    mode === 'external' ? (await import(pathToFileURL(dir + '/undici/index.js').href)).default.Agent : Agent;
  if (mode === 'external') assert.notEqual(Source, Agent);
  setGlobalDispatcher(new Source({ connect: { checkServerIdentity: () => new Error('launcher denied') } }));
}
const original = getGlobalDispatcher();
const originalHttp = http.globalAgent;
const originalHttps = https.globalAgent;
const { installTransport, inspectionEnabled, activate } = await import('../../server/outbound-transport.ts');
installTransport();
assert.equal(getGlobalDispatcher(), original);
assert.equal(http.globalAgent, originalHttp);
assert.equal(https.globalAgent, originalHttps);
assert.equal(inspectionEnabled, false);
assert.throws(() => activate([], () => {}));
const { publicOAuthFetch } = await import('../../server/public-network.ts');
await assert.rejects(
  publicOAuthFetch(new URL(url), undefined, AbortSignal.timeout(3000), { ca: [], allowPrivate: true }),
  { status: 503 },
);
if (mode === 'crl') {
  await assert.rejects(new Promise((resolve, reject) => https.get(url, resolve).on('error', reject)), {
    code: 'CERT_REVOKED',
  });
} else {
  await assert.rejects(fetch(url), (e: any) => e.cause?.message === 'launcher denied');
}
await original.destroy();
