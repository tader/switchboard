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
  for (const mode of ['off', 'env', 'flag', 'bypass', 'all', 'unavailable', 'untrusted']) {
    recorded.length = 0;
    const env = {
      ...process.env,
      SWITCHBOARD_CA_INSPECTION: mode === 'all' || mode === 'flag' ? 'disabled' : 'auto',
      https_proxy: mode === 'unavailable' ? 'http://127.0.0.1:1' : mode === 'untrusted' ? untrusted : route,
      HTTPS_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: '*',
      no_proxy: mode === 'bypass' ? 'localhost' : mode === 'all' ? '*' : '',
      NODE_USE_ENV_PROXY: mode === 'env' ? '1' : '0',
      FAIL_PROXY: ['untrusted', 'unavailable'].includes(mode) ? '1' : '',
    };
    await promisify(execFile)(
      process.execPath,
      [...(['off', 'env'].includes(mode) ? [] : ['--use-env-proxy']), 'test/fixtures/managed.ts'],
      { env, timeout: 15000 },
    );
    if (['env', 'flag'].includes(mode)) {
      assert.ok(recorded.filter((x) => x.startsWith('127.0.0.1:')).length >= 4, mode + ' ' + recorded);
      assert.ok(recorded.filter((x) => x.startsWith('localhost:')).length >= 6);
    } else assert.deepEqual(recorded, [], mode);
  }
});
