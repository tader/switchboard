/** Rehearse lifecycle and profile reuse with an installed Chrome/Edge, no account. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CDP, findBrowser } from '../server/authentication-browser.ts';

const executable = await findBrowser(process.env.SWITCHBOARD_TEST_BROWSER);
const headless = !process.argv.includes('--visible');
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'swb-browser-rehearsal-'));
process.env.SWITCHBOARD_DATA_DIR = dir;
process.env.SWITCHBOARD_PUBLIC_URL = 'http://localhost';
const { initDb, run } = await import('../server/db.ts');
const { initKey } = await import('../server/crypto.ts');
const { createUser } = await import('../server/users.ts');
const core = await import('../server/browser-profiles.ts');
initKey(); initDb();
const user = createUser('fixture-owner', 'admin');
console.log(JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version, headless }));
try {
  for (const legacy of [false, true]) {
    const id = legacy ? 'legacy' : 'managed', flow = `flow-${id}`;
    run('INSERT INTO browser_profiles(id,user_id,browser_path,managed,legacy_plugin,legacy_path,created_at) VALUES(?,?,?,?,?,?,?)', id, user.id, executable, Number(!legacy), legacy ? 'fixture' : null, legacy ? 'synthetic-profile' : null, Date.now());
    const profile = path.join(dir, ...(legacy ? ['plugin-data', 'fixture', 'synthetic-profile'] : ['browser-profiles', id]));
    const lease = await core.reserveBrowserProfile(user.id, 'fixture', flow, id);
    try {
      const product = await lease.run({ headless }, async browser => {
        const page = await browser.page('about:blank');
        assert.equal((await page.call('Network.setCookie', { name: 'fixture', value: 'synthetic-session', url: 'https://fixture.invalid', expires: Date.now() / 1000 + 3600 })).success, true);
        return (await browser.call('Browser.getVersion')).product;
      });
      console.log(`${id}: completed result survives cleanup (${product})`);
      await assert.rejects(lease.run({ headless }, async browser => {
        void browser.call('Browser.close').catch(() => {});
        return new Promise(() => {});
      }), { code: 'browser_closed' });
      const cookies = await lease.run({ headless }, async browser => (await (await browser.page('about:blank')).call('Network.getCookies', { urls: ['https://fixture.invalid'] })).cookies);
      assert.ok(cookies.some((cookie: any) => cookie.name === 'fixture' && cookie.value === 'synthetic-session'));
      console.log(`${id}: genuine closure, retry and persisted synthetic cookie passed`);
      const owner = new CDP(executable, profile, { headless });
      try {
        await owner.ready();
        await assert.rejects(lease.run({ headless }, async () => 'must not start'), { code: 'browser_start_failed' });
        assert.ok((await owner.call('Browser.getVersion')).product);
        console.log(`${id}: busy profile fails startup without closing original browser`);
      } finally { await owner.close(); }
      run('UPDATE browser_profiles SET browser_path = ? WHERE id = ?', process.execPath, id);
      await assert.rejects(lease.run({ headless }, async () => 'must not start'), { code: 'browser_start_failed' });
      run('UPDATE browser_profiles SET browser_path = ? WHERE id = ?', executable, id);
      assert.equal(await lease.run({ headless }, async () => 'retry'), 'retry');
      console.log(`${id}: early launch failure and retry passed`);
    } finally { await core.releaseBrowserFlow(flow); }
  }
} finally {
  await core.stopBrowserProfiles();
  await fs.rm(dir, { recursive: true, force: true });
}
