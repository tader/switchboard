import net from 'node:net';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import https from 'node:https';
import tls from 'node:tls';
import { once } from 'node:events';
import { certificates } from './fixtures/ca.ts';
import { observe, parseCA, checkedAddress } from '../server/ca-review.ts';

test('only peer-supplied signing CAs qualify, including when a root is locally known', async (t) => {
  const dir = fs.mkdtempSync(os.tmpdir() + '/review-');
  const { root, issuer, leaf, other } = certificates(dir);
  const defaults = tls.getCACertificates('default');
  tls.setDefaultCACertificates([...defaults, root.cert]);
  let hits = 0;
  const server = https.createServer({ key: leaf.key, cert: leaf.cert + issuer.cert + other.cert }, () => hits++);
  t.after(() => {
    server.close();
    tls.setDefaultCACertificates(defaults);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const inspect = () =>
    observe('localhost', '127.0.0.1', (server.address() as { port: number }).port, AbortSignal.timeout(3000));
  const eligible = async () => (await inspect()).filter((r) => !r.reason).map((r) => r.x.subject);
  assert.deepEqual(await eligible(), ['CN=issuer']);
  server.setSecureContext({ key: leaf.key, cert: leaf.cert + issuer.cert + root.cert });
  assert.deepEqual(await eligible(), ['CN=issuer', 'CN=root']);
  server.setSecureContext(leaf);
  assert.deepEqual(await eligible(), []);
  assert.equal(hits, 0);
  for (const input of [
    leaf.cert,
    root.key,
    root.cert + root.cert,
    root.cert + leaf.key,
    'junk',

  ])
    assert.throws(() => parseCA(input));
  assert.equal(parseCA(issuer.cert).subject, 'CN=issuer');
  const afterExpiry = Date.now() + 101 * 86400000;
  t.mock.method(Date, 'now', () => afterExpiry);
  assert.throws(() => parseCA(issuer.cert));
});
test('refuse entire mixed address sets', () => {
  for (const a of [
    '::ffff:127.0.0.1',
    '10.1.1.1',
    '169.254.169.254',
    '2001:db8::1',
    '::1',
    '100.64.0.1',
    '192.0.2.1',
    'fe80::1',
  ])
    assert.throws(() => checkedAddress(['8.8.8.8', a]));
});

test('inspection releases a stalled handshake on timeout', async (t) => {
  const server = net.createServer((socket) => socket.resume());
  t.after(() => { server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const connection = once(server, 'connection');
  const probe = observe('localhost', '127.0.0.1', (server.address() as net.AddressInfo).port, AbortSignal.timeout(200));
  const [peer] = await connection;
  const closed = once(peer, 'close');
  await assert.rejects(probe, { name: 'AbortError' });
  await closed;
});
