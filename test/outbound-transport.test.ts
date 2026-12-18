import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import { certificates } from './fixtures/ca.ts';

test('managed HTTPS follows startup proxy policy before and after CA rotation', async (t) => {
  const dir = fs.mkdtempSync(os.tmpdir() + '/routing-');
  const recorded: string[] = [];
  const proxy = http.createServer();
  const secure = https.createServer(certificates(dir).leaf);
  t.after(() => {
    proxy.close();
    secure.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const server of [proxy, secure]) {
    server.on('connect', (req, client) => {
      recorded.push(req.url!);
      const upstream = net.connect(Number(req.url!.split(':')[1]), '127.0.0.1', () => {
        client.write('HTTP/1.1 200 OK\r\n\r\n');
        client.pipe(upstream).pipe(client);
      });
      client.on('error', () => upstream.destroy());
      upstream.on('error', () => client.destroy());
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }
  const route = 'http://127.0.0.1:' + (proxy.address() as net.AddressInfo).port;
  const untrusted = 'https://127.0.0.1:' + (secure.address() as net.AddressInfo).port;
  for (const mode of ['off', 'env', 'flag', 'bypass', 'all', 'http', 'mixed', 'unavailable', 'untrusted']) {
    recorded.length = 0;
    const env = {
      ...process.env,
      FIXTURE_LAUNCHER: ['http', 'mixed'].includes(mode) ? mode : '',
      FIXTURE_PROXY: route,
      SWITCHBOARD_CA_INSPECTION: mode === 'all' || mode === 'flag' ? 'disabled' : 'auto',
      https_proxy: mode === 'unavailable' ? 'http://127.0.0.1:1' : mode === 'untrusted' ? untrusted : route,
      HTTPS_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: 'unused.invalid',
      no_proxy: mode === 'bypass' ? 'localhost' : mode === 'all' ? '*' : '',
      NODE_USE_ENV_PROXY: mode === 'env' ? '1' : '0',
      FAIL_PROXY: ['untrusted', 'unavailable'].includes(mode) ? '1' : '',
    };
    await promisify(execFile)(
      process.execPath,
      [...(['off', 'env', 'http', 'mixed'].includes(mode) ? [] : ['--use-env-proxy']), 'test/fixtures/managed.ts'],
      { env, timeout: 15000 },
    );
    if (['env', 'flag'].includes(mode)) {
      assert.ok(recorded.filter((x) => x.startsWith('127.0.0.1:')).length >= 4, mode + ' ' + recorded);
      assert.ok(recorded.filter((x) => x.startsWith('localhost:')).length >= 6);
    } else if (mode === 'http') {
      // Fetch falls back to HTTP_PROXY. Native HTTPS has no proxy in this configuration.
      assert.ok(recorded.length >= 6);
      assert.ok(recorded.every((x) => x.startsWith('localhost:')));
    } else if (mode === 'mixed') {
      // *.localhost bypasses the apex for fetch alone.
      assert.ok(recorded[0].startsWith('localhost:'));
      assert.ok(recorded.length >= 5);
      assert.ok(recorded.slice(1).every((x) => x.startsWith('127.0.0.1:')));
    } else assert.deepEqual(recorded, [], mode);
  }
});

test('keep the launcher dispatcher and its stricter TLS policy', async (t) => {
  const dir = fs.mkdtempSync(os.tmpdir() + '/launcher-');
  const { issuer, leaf } = certificates(dir);
  let hits = 0;
  const server = https.createServer({ key: leaf.key, cert: leaf.cert + issuer.cert }, (_, res) => {
    hits++;
    res.end('ok');
  });
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'https://localhost:' + (server.address() as net.AddressInfo).port;
  fs.cpSync('node_modules/undici', dir + '/undici', { recursive: true });
  fs.writeFileSync(dir + '/index.txt', '');
  fs.writeFileSync(dir + '/root-index.txt', '');
  fs.writeFileSync(
    dir + '/ca.cnf',
    `[ca]
default_ca = issuer
[issuer]
database = index.txt
certificate = issuer.pem
private_key = issuer.key
default_md = sha256
default_crl_days = 1
[root]
database = root-index.txt
certificate = root.pem
private_key = root.key
default_md = sha256
default_crl_days = 1
`,
  );
  for (const args of [
    ['-name', 'root', '-gencrl', '-out', 'root-crl.pem'],
    ['-revoke', 'leaf.pem'],
    ['-gencrl', '-out', 'revoked.pem'],
  ]) {
    await promisify(execFile)('openssl', ['ca', '-config', 'ca.cnf', ...args], { cwd: dir });
  }
  for (const mode of ['local', 'external', 'crl']) {
    await promisify(execFile)(process.execPath, ['test/fixtures/launcher.ts'], {
      env: {
        ...process.env,
        NODE_EXTRA_CA_CERTS: dir + '/root.pem',
        FIXTURE_URL: url,
        FIXTURE_DIR: dir,
        FIXTURE_POLICY: mode,
      },
      timeout: 10000,
    });
  }
  assert.equal(hits, 0);
});

test('pinned OAuth requests send the HTTPS authority in Host', async (t) => {
  const { activate, pinnedGeneration, retire } = await import('../server/outbound-transport.ts');
  const { publicOAuthFetch } = await import('../server/public-network.ts');
  const dir = fs.mkdtempSync(os.tmpdir() + '/oauth-host-');
  const { issuer, leaf } = certificates(dir);
  const server = https.createServer(leaf, (req, res) => res.end(req.headers.host));
  t.after(async () => {
    await retire();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as net.AddressInfo).port;
  activate([issuer.cert], () => {});
  const transport = pinnedGeneration()!;
  const connect = transport.connect.bind(transport);
  // Route both authorities to the same TLS fixture without binding privileged ports.
  t.mock.method(transport, 'connect', (host: string, _port: number, _ip: string, signal: AbortSignal) =>
    connect(host, port, '127.0.0.1', signal, [issuer.cert], true),
  );
  for (const authority of ['localhost', 'localhost:8443']) {
    const response = await publicOAuthFetch(
      new URL('https://' + authority + '/client.json'), undefined, AbortSignal.timeout(3000),
      { allowPrivate: true, ca: [issuer.cert] },
    );
    assert.equal(await response.text(), authority);
  }
});
