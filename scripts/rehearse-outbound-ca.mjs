// Run after building web. Use the real administrator endpoints with a disposable DB and a loopback TLS peer.
import assert from 'node:assert/strict';
import { Resolver } from 'node:dns/promises';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { chromium } from 'playwright-core';
import { certificates } from '../test/fixtures/ca.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-browser-'));
if (process.platform === 'win32') process.env.PATH += ';C:\\Program Files\\Git\\usr\\bin';
const app = new Hono();
const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
const peer = tls.createServer();
let browser, database;
try {
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  Object.assign(process.env, { SWITCHBOARD_DATA_DIR: dir, SWITCHBOARD_PUBLIC_URL: base });
  const { root, issuer, issue } = certificates(dir);
  const leaf = issue('service', 'issuer', false, 'DNS:service.example');
  peer.setSecureContext({ key: leaf.key, cert: leaf.cert + issuer.cert + root.cert });
  peer.listen(0, '127.0.0.1');
  await once(peer, 'listening');
  // Model a public DNS answer while keeping the entire handshake inside the test process.
  Resolver.prototype.resolve4 = async () => ['8.8.8.8'];
  Resolver.prototype.resolve6 = async () => [];
  const original = tls.connect;
  tls.connect = (opts, ...rest) => {
    if (opts.host !== '8.8.8.8') return original(opts, ...rest);
    const socket = original({ ...opts, host: '127.0.0.1', port: peer.address().port });
    Object.defineProperty(socket, 'remoteAddress', { get: () => opts.host });
    return socket;
  };
  database = await import('../server/db.ts');
  database.initDb();
  const { createUser, createSession } = await import('../server/users.ts');
  const owner = createUser('tester', 'admin');
  const token = createSession(owner.id);
  const { refreshTrust, listTrust } = await import('../server/outbound-store.ts');
  await refreshTrust();
  const { outbound } = await import('../server/routes/outbound.ts');
  app.onError((e, c) => c.json({ error: e.message }, e.status ?? 500));
  app.route('/api/admin/certificates/outbound', outbound);
  app.get('/api/me', (c) => c.json(owner));
  app.get('/api/info', (c) => c.json({ publicUrl: base, callbackUrl: base + '/oauth/callback' }));
  app.get('/api/*', (c) => c.json([]));
  app.use('/*', serveStatic({ root: './web/dist' }));
  app.get('*', serveStatic({ path: './web/dist/index.html' }));
  browser = await chromium.launch(
    process.env.SWITCHBOARD_CHROME ? { executablePath: process.env.SWITCHBOARD_CHROME } : { channel: 'msedge' },
  );
  const page = await browser.newPage({ viewport: { width: 1100, height: 850 } });
  page.setDefaultTimeout(10000);
  await page.context().addCookies([{ url: base, name: 'switchboard_session', value: token }]);
  await page.route(
    '**/api/admin/certificates/outbound',
    (r) => r.fulfill({ status: 503, json: { error: 'List unavailable' } }),
    { times: 1 },
  );
  await page.goto(base + '/admin/certificates');
  const button = (name) => page.getByRole('button', { name, exact: true });
  const press = async (name) => {
    await button(name).click({ trial: true });
    await button(name).focus();
    await page.keyboard.press('Enter');
  };
  const focused = (text) => page.waitForFunction((t) => document.activeElement?.innerText.trim() === t, text);
  const alert = page.getByRole('alert');
  let requests = 0;
  page.on('request', request => { if (request.url().startsWith(base + '/api/')) requests++; });
  async function checkReport() {
    // Intercept writes so CI never touches the host clipboard.
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async text => { window.copied = text; } },
      });
    });
    const before = requests;
    await press('Copy error report');
    await page.getByText('Error report copied.', { exact: true }).waitFor();
    const text = await page.evaluate(() => window.copied);
    assert.equal(JSON.parse(text).component, 'Certificates');
    assert.doesNotMatch(text, /PRIVATE KEY|List unavailable|service\.example|invalid|Managed HTTPS|BEGIN CERTIFICATE/i);
    await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw Error('denied'); }; });
    await press('Copy error report');
    const manual = page.getByLabel('Error report', { exact: true });
    await manual.waitFor();
    await page.keyboard.press('Tab');
    assert.equal(await manual.inputValue(), text);
    assert.ok(await manual.evaluate(e => document.activeElement === e && !e.selectionStart && e.selectionEnd === e.value.length));
    assert.equal(requests, before);
  }
  await alert.filter({ hasText: 'List unavailable' }).waitFor();
  await checkReport();
  await press('Reload');
  await focused('Trust a CA');
  const check = page.getByRole('checkbox');
  for (const mode of ['paste', 'url']) {
    const narrow = mode === 'url';
    if (narrow) {
      await page.setViewportSize({ width: 320, height: 710 });
      await page.evaluate(() => document.documentElement.classList.add('dark'));
    }
    await press('Trust a CA');
    if (narrow) {
      await page.getByRole('tab', { name: 'Inspect URL' }).click();
      await page.locator('input[type=url]').fill('https://service.example');
      await press('Inspect chain');
      await focused('Certificate inspection results');
      await check.check();
      await page.getByRole('radio').last().check();
      await page.getByText('Yes, root').waitFor();
    } else {
      const input = page.locator('textarea:not([readonly])');
      await input.fill(root.key);
      assert.ok(await button('Review certificate').isDisabled());
      assert.equal(await input.getAttribute('aria-describedby'), await alert.getAttribute('id'));
      await checkReport();
      await input.fill('invalid');
      await press('Review certificate');
      await page.locator('textarea[aria-invalid=true]:focus').waitFor();
      assert.equal(await input.getAttribute('aria-describedby'), await alert.getAttribute('id'));
      await checkReport();
      await input.fill(issuer.cert);
      await press('Review certificate');
      await focused('Certificate summary');
      await check.check();
      await input.fill(root.cert);
      await press('Review certificate');
      await focused('Certificate summary');
    }
    await page.waitForFunction(() => document.querySelector('input[type=checkbox]')?.disabled === false);
    assert.ok(!(await check.isChecked()) && (await button('Trust this CA').isDisabled()));
    await check.focus();
    await page.keyboard.press('Space');
    await press('Trust this CA');
    await page.getByText('Outbound CA trusted.').waitFor();
    assert.equal(listTrust().entries.length, 1);
    await press('Remove trust');
    await focused('Cancel');
    if (narrow)
      database.db.exec(
        "CREATE TRIGGER fail BEFORE UPDATE ON outbound_changes WHEN NEW.activation='active' BEGIN SELECT RAISE(FAIL,'fixture'); END",
      );
    await page.locator('dialog').getByRole('button', { name: 'Remove trust' }).click();
    if (narrow) {
      await focused('Retry activation');
      assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
      await checkReport();
      await press('Retry activation');
      await alert.filter({ hasText: 'Managed HTTPS remains paused.' }).waitFor();
      await focused('Retry activation');
      database.db.exec('DROP TRIGGER fail');
      await checkReport();
      await press('Retry activation');
      await page.getByText('Managed HTTPS is active.').waitFor();
    } else await page.getByText('Outbound CA removed.').waitFor();
    await focused('Trust a CA');
    assert.equal(listTrust().entries.length, 0);
    assert.equal(listTrust().paused, false);
    console.log(mode, 'approval and removal passed');
  }
} finally {
  await browser?.close();
  server.close();
  peer.close();
  database?.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
