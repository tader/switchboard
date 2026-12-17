// Run from the repository root after building web. Every request is intercepted.
const { chromium } = await import(process.env.SWITCHBOARD_PLAYWRIGHT_MODULE ?? 'playwright-core');
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const fixtures = JSON.parse(readFileSync('test/fixtures/reports-v1.json'));
const browser = await chromium.launch({ executablePath: process.env.SWITCHBOARD_CHROME });
const origin = 'http://localhost:8771';

try {
  for (const width of [320, 390, 1024]) {
    const ctx = await browser.newContext({
      permissions: ['clipboard-read', 'clipboard-write'],
      viewport: { width, height: 760 },
      colorScheme: width === 320 ? 'dark' : 'light',
    });
    const p = await ctx.newPage();
    p.setDefaultTimeout(5000);
    p.on('pageerror', (e) => console.log('page error', e.message));
    let mode,
      calls = 0,
      redeems = 0,
      attempt = 0;
    const service = {
      id: 'fake',
      name: 'Example',
      kind: 'http',
      guides: [],
      methods: [{ id: 'oauth', name: 'Sign in', fields: [], redirect: true }],
    };
    const conn = {
      id: 'c',
      name: 'Example account',
      methodId: 'oauth',
      serviceId: 'fake',
      serviceName: service.name,
      status: 'ok',
      config: {},
      baseUrl: 'https://example.invalid',
    };
    const failures = (fields) => ['Alpha', 'Beta'].map(name => ({ ...fields, id: name.toLowerCase(), name, status: 'error' }));
    await p.route('**/*', async (r) => {
      const url = new URL(r.request().url()),
        path = url.pathname;
      assert.equal(url.origin, origin);
      if (path.startsWith('/assets/'))
        return mode === 'boundary' && path.includes('Docs-') ? r.abort() : r.fulfill({ path: 'web/dist' + path });
      if (!path.startsWith('/api/')) return r.fulfill({ path: 'web/dist/index.html' });
      calls++;
      if (path === '/api/connect/recovery') redeems++;
      if (path === '/api/admin/peers' && r.request().method() === 'POST') return r.abort();
      if (path === '/api/admin/plugins/check-updates') {
        if (mode === 'pluginUpdate') return r.fulfill({ json: [{ id: 'plugin', error: 'CANARY', diagnostic: fixtures.gateway }] });
        if (mode === 'revoked') return r.fulfill({ status: 403, json: { error: 'Forbidden', diagnostic: fixtures.gateway } });
        if (mode === 'expired') return r.fulfill({ status: 401, json: { error: 'Sign in' } });
        return r.fulfill({ status: 500, json: { error: 'CANARY', diagnostic: fixtures[attempt++ ? 'independent' : 'reconnect'] } });
      }
      if (path === '/api/admin/certificates/outbound' && mode === 'ca')
        return r.fulfill({ status: 500, json: { error: 'CANARY', diagnostic: fixtures.gateway } });
      if (path === '/api/admin/plugins' && mode === 'offline') return r.abort();
      if (path === '/api/me' && ['login', 'signedOut'].includes(mode)) return r.fulfill({ status: 401, json: { error: 'Sign in' } });
      const json = {
        '/api/me': { id: 'u', username: mode === 'root' ? {} : 'Example', role: 'admin' },
        '/api/info': { publicUrl: origin, callbackUrl: origin + '/oauth/callback' },
        '/api/credentials': mode === 'credentialRow' ? failures({ kind: 'oauth', connections: [], updatedAt: 1 }) : [],
        '/api/admin/plugins': mode === 'pluginRow' ? failures({ enabled: true, services: [], version: '1' }) : [],
        '/api/peers': mode === 'peerRow' ? [{ id: 'peer', name: 'Remote', state: 'online', sharedConnections: 0, receivedConnections: 1 }] : [],
        '/api/connections': mode === 'compact' || mode === 'compactPeers' ? failures({
          ...conn, kind: 'http', statusMessage: 'CANARY',
          peer: mode === 'compactPeers' ? { id: 'peer', name: 'Remote', online: true } : undefined,
        }) : [
          {
            ...conn,
            kind: mode === 'tool' ? 'mcp' : 'http',
            hasWebSocket: mode === 'socket',
            status: ['row', 'peerRow'].includes(mode) ? 'error' : 'ok',
            peer: mode === 'peerRow' ? { id: 'peer', name: 'Remote', online: true } : undefined,
            statusMessage: 'CANARY',
          },
        ],
        '/api/services': [service],
        '/api/connect/recovery':
          mode === 'unmatched' ? null : { independent: mode === 'independent', connection: 'c', diagnostic: fixtures[mode] },
        '/api/admin/activity-retention': { hours: 4, capture: { available: true } },
        '/api/admin/updates': { build: { mode: 'runtime', version: '1' }, job: { state: 'failed', error: 'CANARY' } },
        '/api/call': {
          status: 502,
          statusText: 'Bad gateway',
          headers: [],
          body: 'CANARY',
          request: { headers: [], method: 'GET', url: 'CANARY' },
          diagnostic: fixtures.gateway,
        },
        '/api/connections/c/mcp/tools/list': { tools: [{ name: 'exampleTool' }] },
        '/api/connections/c/mcp/tools/call': { isError: true, content: [], diagnostic: fixtures.gateway },
        '/api/connections/c/websocket/operations': { proxy: true, operations: [] },
        '/api/connections/c/websocket/subscriptions': { subscriptions: [] },
      }[path];
      return r.fulfill({ json: json === undefined ? [] : json });
    });
    const button = p.getByRole('button', { name: 'Copy error report', exact: true });
    async function checkTable(test) {
      const table = p.getByRole('table').filter({ has: button });
      await p.evaluate(() => document.fonts.ready);
      const issues = await table.evaluate(table => {
        const headers = [...table.tHead.rows[0].cells].filter(cell => cell.clientWidth);
        const issues = [];
        for (const cell of headers) {
          const label = cell.querySelector('button') ?? cell;
          if (label.getBoundingClientRect().right > cell.getBoundingClientRect().right + 1) issues.push(cell.textContent);
        }
        const reports = table.querySelectorAll('td[colspan]');
        if (reports.length !== 2) issues.push('missing reports');
        for (const cell of reports) {
          if (cell.colSpan !== headers.length) issues.push('span ' + cell.colSpan + '/' + headers.length);
        }
        for (const name of ['Alpha', 'Beta']) {
          const label = [...table.querySelectorAll('button, a')].find(el => el.textContent === name);
          if (!label?.clientWidth || label.scrollWidth > label.clientWidth + 1) issues.push(name);
        }
        return issues;
      });
      assert.deepEqual(issues, [], test + ' at ' + p.viewportSize().width + ': ' + issues.join(', '));
    }
    async function check(test, path, prepare) {
      mode = test;
      // The reconnect dialog loads browser profiles after mount. Finish that request
      // before measuring whether copying the diagnostic causes network activity.
      const profiles = test === 'reconnect' ? p.waitForResponse(origin + '/api/browser-profiles') : undefined;
      await p.goto(origin + path);
      await profiles;
      if (prepare) await prepare();
      if (path.includes('error=')) await p.getByText('Checking how to retry', { exact: false }).waitFor({ state: 'hidden' });
      await button.first().waitFor();
      assert.equal(await p.getByRole('button', { name: 'Report bug', exact: true }).count(), await button.count());
      const b = button.first();
      const grid = ['credentialRow', 'pluginRow', 'compact', 'compactPeers'].includes(test);
      if (grid) {
        await checkTable(test);
        if (process.env.SWITCHBOARD_QA_ARTIFACTS)
          await p.getByRole('table').filter({ has: button }).screenshot({ path: process.env.SWITCHBOARD_QA_ARTIFACTS + '/' + test + width + '-before.png' });
      }
      await b.focus();
      const before = calls;
      await b.press('Enter');
      await p.getByText('Error report copied.', { exact: true }).first().waitFor();
      const text = await p.evaluate(() => navigator.clipboard.readText());
      if (test === 'ca') {
        assert.equal(JSON.parse(text).component, 'Certificates');
        assert.equal(JSON.parse(text).correlationId, fixtures.gateway.correlationId);
      }
      if (test === 'pluginUpdate') assert.equal(JSON.parse(text).correlationId, fixtures.gateway.correlationId);
      if (test === 'signedOut') assert.deepEqual(JSON.parse(text), fixtures.unmatched);
      if (test === 'root') assert.deepEqual(JSON.parse(text), fixtures.boundary);
      if (test === 'socket') assert.equal(JSON.parse(text).component, 'WebSocketConsole');
      if (fixtures[test]) assert.equal(text, JSON.stringify(fixtures[test], null, 2));
      assert.doesNotMatch(text, /CANARY|exampleTool/);
      if (test === 'tool') assert.equal(JSON.parse(text).context, 'partial');
      await p.evaluate(
        (m) =>
          Object.defineProperty(navigator, 'clipboard', {
            value: m === 'reconnect' ? undefined : { writeText: () => Promise.reject(Error('denied')) },
            configurable: true,
          }),
        test,
      );
      await b.press('Space');
      const manual = p.getByLabel('Error report', { exact: true }).first();
      await manual.waitFor();
      assert.equal(await manual.inputValue(), text);
      await p.keyboard.press('Tab');
      assert.ok(await manual.evaluate((e) => document.activeElement === e && e.selectionEnd === e.value.length));
      assert.equal(calls, before);
      assert.ok(await manual.evaluate((e) => e.getBoundingClientRect().right <= innerWidth + 1), test + ' overflow');
      if (await b.evaluate(e => !!e.closest('table'))) {
        assert.ok(await manual.evaluate(e => e.clientWidth >= 190 && e.selectionStart === 0 && e.scrollWidth <= e.clientWidth + 1), test);
        assert.ok(await b.evaluate(e => e.clientWidth >= 120 && e.clientHeight <= 50), test);
      }
      if (grid) {
        await checkTable(test);
        if (width === 320) {
          for (const size of [390, 640, 768, 1024, 320]) {
            await p.setViewportSize({ width: size, height: 760 });
            await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
            await checkTable(test);
            assert.equal(await manual.inputValue(), text);
          }
        }
      }
      if (process.env.SWITCHBOARD_QA_ARTIFACTS && (grid || ['reconnect', 'inline'].includes(test)))
        await (grid ? p.getByRole('table').filter({ has: button }) : p).screenshot({ path: process.env.SWITCHBOARD_QA_ARTIFACTS + '/' + test + width + '.png' });
      console.log(width, test, 'OK');
    }
    await check('reconnect', '/connections?error=CANARY#recovery=CANARY');
    assert.equal(p.url(), origin + '/connections');
    assert.equal(redeems, 1);
    await p.keyboard.press('Escape');
    await p.locator('dialog').waitFor({ state: 'hidden' });
    const headingFocused = () => p.waitForFunction(() => document.activeElement === document.querySelector('main h1'));
    await headingFocused();
    await check('independent', '/connections?error=CANARY#recovery=CANARY');
    const dismiss = p.getByRole('button', { name: 'Dismiss' });
    await dismiss.click();
    await headingFocused();
    await check('unmatched', '/connections?error=CANARY#recovery=CANARY');
    const beforeLogin = redeems;
    await check('signedOut', '/connections?error=CANARY#recovery=CANARY');
    assert.equal(p.url(), origin + '/connections');
    assert.equal(redeems, beforeLogin);
    await p.evaluate(() => {
      history.pushState(null, '', '/credentials');
      dispatchEvent(new PopStateEvent('popstate'));
    });
    await button.waitFor({ state: 'hidden' });
    await p.goBack();
    await p.waitForURL(origin + '/connections');
    assert.equal(await button.count(), 0);
    await check('offline', '/admin/plugins');
    await check('inline', '/admin/activity-retention', async () => {
      await p.locator('#output-hours').fill('-1');
      await p.getByText('Save changes').click();
    });
    await check('row', '/connections');
    await check('compact', '/connections', async () => {
      await p.getByText('Compact', { exact: true }).click();
    });
    await check('compactPeers', '/connections', () => p.getByText('Compact', { exact: true }).click());
    await check('credentialRow', '/credentials');
    await check('pluginRow', '/admin/plugins');
    await check('pluginUpdate', '/admin/plugins', () => p.getByText('Check for updates', { exact: true }).click());
    await check('peerRow', '/peers?peers-navigation.peer=peer&peers-navigation.detail=received');
    await check('ca', '/admin/certificates');
    await check('amber', '/admin/updates');
    await check('boundary', '/docs');
    await check('root', '/connections');
    await check('gateway', '/console', async () => {
      await p.getByLabel('URL', { exact: true }).fill('/example');
      await p.getByRole('button', { name: 'Send', exact: true }).click();
    });
    await check('tool', '/console', async () => {
      await p.getByPlaceholder('Select an item').fill('exampleTool');
      await p.getByRole('button', { name: 'Call tool' }).click();
    });
    await check('toast', '/peers', async () => {
      await p.getByRole('button', { name: 'Add peer' }).click();
      await p.getByPlaceholder('Home PC').fill('CANARY');
      await p.getByRole('button', { name: 'Save', exact: true }).click();
    });
    await ctx.routeWebSocket('**/websocket/proxy', (ws) => ws.close({ code: 1011, reason: 'CANARY' }));
    await check('socket', '/console?transport=websocket&wsMode=proxy', async () => {
      await p.getByRole('button', { name: 'Connect', exact: true }).click();
    });
    await check('login', '/connections', async () => {
      await p.getByRole('button', { name: 'Sign in', exact: true }).click();
    });
    mode = 'queue';
    await p.goto(origin + '/admin/plugins');
    const trigger = p.getByText('Check for updates', { exact: true });
    await trigger.click();
    await button.waitFor();
    await dismiss.click();
    await p.waitForFunction(() => document.activeElement?.textContent.trim() === 'Check for updates');
    attempt = 0;
    await trigger.click();
    await button.waitFor();
    await trigger.click();
    await p.getByText('1 more error').waitFor();
    await button.click();
    await p.getByText('Error report copied.').waitFor();
    assert.equal(JSON.parse(await p.evaluate(() => navigator.clipboard.readText())).correlationId, fixtures.reconnect.correlationId);
    await p.getByRole('button', { name: 'Dismiss' }).click();
    await p.waitForFunction(() => document.activeElement?.textContent === 'Copy error report');
    await button.click();
    await p.getByText('Error report copied.').waitFor();
    assert.equal(JSON.parse(await p.evaluate(() => navigator.clipboard.readText())).correlationId, fixtures.independent.correlationId);
    mode = 'revoked';
    await trigger.click();
    await p.getByText('Forbidden', { exact: true }).waitFor();
    await button.click();
    await p.getByText('Error report copied.').waitFor();
    assert.equal(JSON.parse(await p.evaluate(() => navigator.clipboard.readText())).context, 'partial');
    mode = 'expired';
    await trigger.click();
    await p.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
    assert.equal(await button.count(), 0);
    await check('independent', '/connections?error=CANARY#recovery=CANARY');
    if (width < 768) await p.getByRole('button', { name: 'Open menu' }).click();
    await p.getByRole('button', { name: /Example Administrator/ }).press('Enter');
    await p.getByRole('menuitem', { name: 'Sign out' }).press('Enter');
    await p.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
    assert.equal(await button.count(), 0);
    console.log(width, 'queue, revocation, session expiry and logout OK');
    await ctx.close();
  }
} finally {
  await browser.close();
}
