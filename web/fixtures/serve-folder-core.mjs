// Run from the repository with Node 24 after building web/: node web/fixtures/serve-folder-core.mjs
// Pass --paged-access-changes to seed an older pending disconnect behind one full page.
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const index = await readFile(new URL('../dist/index.html', import.meta.url), 'utf8');
const data = await mkdtemp(join(tmpdir(), 'switchboard-folder-ui-'));
try {
  const origin = 'http://127.0.0.1:5189';
  process.env.SWITCHBOARD_DATA_DIR = data;
  process.env.SWITCHBOARD_PUBLIC_URL = origin;
  const database = await import('../../server/db.ts');
  const { initKey } = await import('../../server/crypto.ts');
  const { createUser, setPassword } = await import('../../server/users.ts');
  const { plugins } = await import('../../server/plugins/manager.ts');
  const { account } = await import('../../server/routes/account.ts');
  const { api } = await import('../../server/routes/connections.ts');
  const { HttpError } = await import('../../server/http.ts');
  const { startFolderSettingsCleanup } = await import('../../server/connection-folder-settings.ts');
  const { recordFolderAccessChange } = await import('../../server/folder-access-changes.ts');
  initKey();
  database.initDb();

  const owner = createUser('fixture-owner', 'user');
  setPassword(owner.id, 'fixture-password');
  if (process.argv.includes('--paged-access-changes')) {
    const earlier = recordFolderAccessChange(owner.id, 'fixture-removed', 'Earlier removed folder', 'disconnect', 'fixture-earlier');
    database.run('UPDATE folder_access_changes SET created_at = ? WHERE id = ?', 1, earlier.id);
    for (let index = 1; index <= 200; index++) {
      recordFolderAccessChange(owner.id, `fixture-newer-${index}`, `Newer folder ${index}`, 'reduce', 'fixture-newer');
    }
  }
  const location = 'fixture-root';
  const leaf = 'fixture-leaf';
  const path = '/Storage/Confidential-project-source';
  plugins.services.set('fixture-folder', { pluginId: 'fixture', service: {
    id: 'fixture-folder', name: 'Local folders', authMethods: [{
      id: 'folder', name: 'Folder',
      connect() { throw new Error('Folder methods use the settings route'); },
      authorize() {},
      folderSettings: {
        async open({ currentBinding }) { return { location, ...(currentBinding ? { path } : {}) }; },
        async browse(input) {
          if (input.location === location) return {
            name: 'Storage', children: [{ name: 'Project files', location: leaf, selectable: true }],
          };
          return { name: 'Project files', path, parent: location, selection: leaf, children: [] };
        },
        async prepare({ selection, currentBinding }) {
          if (selection !== leaf && currentBinding?.path !== path) throw new Error('Unavailable');
          return { binding: { path }, assertCurrent() {}, release() {} };
        },
      },
    }],
  } });

  const app = new Hono();
  app.onError((error, c) => c.json({ error: error instanceof HttpError ? error.message : 'Fixture error' },
    error instanceof HttpError ? error.status : 500));
  app.route('/api', account);
  app.route('/api', api);
  app.get('/api/browser-profiles', c => c.json([]));
  app.all('/api/*', c => c.json({ error: 'Not found' }, 404));
  app.use('/assets/*', serveStatic({ root: './web/dist' }));
  app.get('*', c => c.html(index));
  const stopCleanup = startFolderSettingsCleanup();
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 5189 });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', () => {
      console.log(`Open ${origin}/connections and sign in as fixture-owner / fixture-password.`);
    });
    const close = () => {
      server.close(resolve);
      server.closeAllConnections();
    };
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
  }).finally(() => { stopCleanup(); database.db.close(); });
} finally {
  await rm(data, { force: true, recursive: true });
}
