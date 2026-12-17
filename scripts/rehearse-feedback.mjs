// Run from the repository root after building web. Intercept every request.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const browser = await chromium.launch({ executablePath: process.env.SWITCHBOARD_CHROME });
const origin = 'http://localhost:8771';
try {
  for (const width of [320, 1080]) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, colorScheme: width === 320 ? 'dark' : 'light' });
    page.setDefaultTimeout(4500);
    const errors = [],
      submitted = [],
      reviews = [];
    let upload = true,
      deny = false;
    page.on('pageerror', e => errors.push(e.message));
    const service = {
      id: 'sample',
      name: 'Sample',
      kind: 'http',
      guides: [],
      methods: [{ id: 'oauth', name: 'Sign in', fields: [] }],
    };
    const connection = {
      id: 'a',
      name: 'Example',
      methodId: 'oauth',
      serviceId: 'sample',
      serviceName: service.name,
      status: 'error',
      statusMessage: 'DO_NOT_SEND',
      config: {},
      kind: 'http',
    };
    const target = { id: 'plugin:sample', name: 'Sample', repo: 'example/sample', version: '1.2.3', services: ['sample'] };
    const account = { id: 'local', name: 'Personal', binding: 'current' };
    const options = {
      connections: [account],
      targets: [{ id: 'core', name: 'Switchboard', repo: 'tader/switchboard', services: [] }, target],
    };
    await page.route('**/*', async r => {
      const req = r.request(),
        url = new URL(req.url()),
        path = url.pathname;
      assert.equal(url.origin, origin);
      if (path.startsWith('/assets/')) return r.fulfill({ path: 'web/dist' + path });
      if (!path.startsWith('/api/')) return r.fulfill({ path: 'web/dist/index.html' });
      if (path === '/api/feedback/review') {
        reviews.push(req.postDataJSON());
        if (deny) return r.fulfill({ status: 400, json: { error: 'Check Issues access.' } });
        return r.fulfill({ json: { ticket: 'single-use', private: true, login: 'example', upload } });
      }
      if (path === '/api/feedback/submit') {
        submitted.push(req.postDataJSON());
        return r.fulfill({ json: { url: 'https://github.com/example/sample/issues/7', labeled: true } });
      }
      return r.fulfill({
        json:
          {
            '/api/me': { id: 'u', username: 'Example', role: 'admin' },
            '/api/info': { publicUrl: origin, callbackUrl: origin + '/oauth/callback' },
            '/api/connections': [connection],
            '/api/services': [service],
            '/api/feedback/options': options,
          }[path] ?? [],
      });
    });
    const button = name => page.getByRole('button', { name, exact: true });
    const dialog = page.getByRole('dialog');
    const checkWidth = async () => {
      assert.ok(
        await dialog.evaluate(el =>
          [el, ...el.querySelectorAll('div,fieldset,pre')].every(x => x.scrollWidth <= x.clientWidth + 1),
        ),
      );
    };
    const snapshot = async stage => {
      if (process.env.SWITCHBOARD_REHEARSAL_DIR)
        await page.screenshot({ path: process.env.SWITCHBOARD_REHEARSAL_DIR + '/report-' + width + '-' + stage + '.png' });
    };
    await page.goto(origin + '/connections?secret=DO_NOT_SEND');
    await button('Report bug').first().click();
    await page.getByText('github.com/example/sample').waitFor();
    const context = dialog.getByLabel('Diagnostics and page context');
    const text = await context.inputValue();
    assert.match(text, /Page: Connections/);
    assert.match(text, /Plugin version: 1.2.3/);
    assert.match(text, /operation/);
    assert.doesNotMatch(text, /DO_NOT_SEND/);
    await checkWidth();
    await snapshot('edit');
    await dialog.getByLabel('Title').fill('Example');
    await dialog.getByLabel(/What were you/).fill('Steps to reproduce');
    await context.fill('Only this context');
    const png = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 160;
      canvas.height = 70;
      const c = canvas.getContext('2d');
      c.fillStyle = 'red';
      c.fillRect(0, 0, 160, 70);
      return canvas.toDataURL().split(',')[1];
    });
    await dialog
      .locator('input[type=file]')
      .setInputFiles({ name: 'DO_NOT_SEND.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
    const img = dialog.getByAltText('Screenshot to redact');
    await img.scrollIntoViewIfNeeded();
    const rect = await img.boundingBox();
    await page.mouse.move(rect.x + 15, rect.y + 10);
    await page.mouse.down();
    await page.mouse.move(rect.x + 55, rect.y + 55);
    await page.mouse.up();
    await button('Undo').waitFor();
    assert.equal(reviews.length, 0);
    await button('Review issue').click();
    await button('Create issue').waitFor();
    assert.deepEqual(reviews[0], { target: target.id, repo: target.repo, connection: account.id, binding: account.binding });
    assert.equal(submitted.length, 0);
    assert.ok(await button('Create issue').isDisabled());
    await checkWidth();
    await snapshot('review');
    await dialog.getByRole('checkbox').check();
    await button('Edit').click();
    await button('Review issue').click();
    assert.ok(await button('Create issue').isDisabled());
    await dialog.getByRole('checkbox').check();
    await button('Create issue').click();
    await button('Done').click();
    assert.equal(submitted.length, 1);
    const issue = submitted[0];
    assert.equal(issue.consent, true);
    assert.equal(issue.kind, 'bug');
    assert.equal(issue.body, 'Steps to reproduce\n\nOnly this context');
    assert.doesNotMatch(JSON.stringify(issue), /DO_NOT_SEND/);
    assert.deepEqual(
      await page.evaluate(async data => {
        const img = new Image();
        img.src = 'data:image/png;base64,' + data;
        await img.decode();
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.drawImage(img, 0, 0);
        return [30, 90].map(x => [...ctx.getImageData(x, 30, 1, 1).data]);
      }, issue.image),
      [
        [0, 0, 0, 255],
        [255, 0, 0, 255],
      ],
    );
    options.connections.push({
      ...account,
      id: 'second',
      name: 'Work',
      peer: 'Example peer',
      binding: 'shared',
      imageLimit: 2000000,
    });
    await button('Give feedback').click();
    await page.getByText('github.com/tader/switchboard').waitFor();
    await dialog.getByLabel('Title').fill('A request');
    await dialog.getByLabel(/Describe your idea/).fill('Please add this.');
    assert.ok(await button('Review issue').isDisabled());
    await dialog.getByLabel('GitHub connection').selectOption({ label: 'Work · via Example peer' });
    await dialog.getByText(/repository name through Example peer/).waitFor();
    await button('Review issue').click();
    await dialog.getByText(/issue through Example peer/).waitFor();
    await checkWidth();
    await snapshot('peer-review');
    assert.equal(reviews.at(-1).binding, 'shared');
    assert.ok(await button('Create issue').isDisabled());
    await dialog.getByRole('checkbox').check();
    await button('Create issue').click();
    await button('Done').click();
    assert.equal(submitted[1].kind, 'feedback');
    assert.equal(submitted[1].connection, 'second');
    assert.doesNotMatch(JSON.stringify(submitted[1]), /Example peer/);
    assert.match(submitted[1].body, /Page: Connections/);
    // Use a synthetic video track to exercise one-frame capture without accessing a display.
    await page.evaluate(() => {
      navigator.mediaDevices.getDisplayMedia = async settings => {
        if (settings.audio || !document.querySelector('dialog[data-capturing]')) throw Error();
        const canvas = document.createElement('canvas');
        canvas.getContext('2d').fillRect(0, 0, 50, 50);
        const stream = canvas.captureStream(10);
        window.captureTrack = stream.getVideoTracks()[0];
        return stream;
      };
    });
    await button('Give feedback').click();
    await dialog.getByLabel('Title').fill('Review again');
    await dialog.getByLabel(/Describe your idea/).fill('Keep my draft.');
    await dialog.getByLabel('GitHub connection').selectOption('local');
    await button('Capture screen').click();
    await dialog.getByAltText('Screenshot to redact').waitFor();
    assert.equal(await page.evaluate(() => window.captureTrack.readyState), 'ended');
    upload = false;
    await button('Review issue').click();
    await dialog.getByText(/Uploading requires write access/).waitFor();
    await dialog.getByRole('checkbox').check();
    assert.ok(await button('Create issue').isDisabled());
    await button('Edit').click();
    await button('Remove').click();
    deny = true;
    await button('Review issue').click();
    await dialog.getByText('Check Issues access.').waitFor();
    await dialog.getByRole('button', { name: 'Report bug' }).click();
    const nested = page.locator('dialog').last();
    await nested.getByLabel('Diagnostics and page context').waitFor();
    assert.doesNotMatch(await nested.getByLabel('Diagnostics and page context').inputValue(), /Keep my draft/);
    await nested.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(await dialog.getByLabel(/Describe your idea/).inputValue(), 'Keep my draft.');
    await button('Cancel').click();
    options.connections = [{ ...account, peer: 'Legacy peer', binding: '' }];
    await button('Give feedback').click();
    await dialog.getByText(/Update Switchboard on Legacy peer/).waitFor();
    await dialog.getByLabel('Title').fill('Review offline');
    await dialog.getByLabel(/Describe your idea/).fill('Keep this draft.');
    assert.ok(await button('Review issue').isDisabled());
    await button('Review for manual submission').click();
    assert.ok(await button('Open GitHub').isDisabled());
    await button('Edit').click();
    await button('Cancel').click();
    options.connections = [];
    await button('Give feedback').click();
    await dialog.getByLabel('Title').fill('Manual');
    await dialog.getByLabel(/Describe your idea/).fill('Another idea');
    await button('Review').click();
    assert.ok(await button('Open GitHub').isDisabled());
    await dialog.getByRole('checkbox').check();
    assert.equal(
      await dialog.getByRole('link', { name: 'Open GitHub' }).getAttribute('href'),
      'https://github.com/tader/switchboard/issues/new',
    );
    assert.equal(submitted.length, 2);
    assert.deepEqual(errors, []);
    await page.close();
    console.log(width, 'feedback OK');
  }
} finally {
  await browser.close();
}
