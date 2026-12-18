import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PluginInfo } from '../web/src/api.ts';
import { batchTargets, runPluginBatch } from '../web/src/plugin-batch.ts';

function plugin(id: string, changes: Partial<PluginInfo> = {}): PluginInfo {
  return {
    id, name: id, version: '1.0.0', enabled: true, status: 'active', origin: 'installed',
    dependents: [], dependencies: [], services: [], overridesBuiltin: false, hasSettings: false,
    ...changes,
  };
}

test('mixed selections only offer applicable plugin changes', () => {
  const builtIn = plugin('base', { origin: 'builtin' });
  const local = plugin('local', { enabled: false, status: 'disabled' });
  const remote = plugin('remote', {
    source: { type: 'github', repo: 'owner/example', path: '', commit: 'abc', channel: 'release', ref: 'v1' },
  });
  const targets = batchTargets([builtIn, local, remote]);
  assert.deepEqual(targets.Update, [remote]);
  assert.deepEqual(targets.Enable, [local]);
  assert.deepEqual(targets.Disable, [builtIn, remote]);
  assert.deepEqual(targets.Uninstall, [local, remote]);
  assert.deepEqual(targets.Reload, [builtIn, local, remote]);
});

const base = plugin('base', { dependents: ['middle'] });
const middle = plugin('middle', { dependents: ['app'] });
const app = plugin('app');

test('reload submits one request and reports activation errors', async () => {
  const failures = await runPluginBatch('Reload', [base, app], async (path, options) => {
    assert.equal(path, '/admin/plugins/reload');
    assert.deepEqual(options.body, { ids: ['base', 'app'] });
    return [base, { ...app, status: 'blocked', error: 'Missing dependency' }];
  });
  assert.deepEqual([...failures], [['app', 'Missing dependency']]);
});

test('batch toggles respect dependency order', async () => {
  for (const action of ['Enable', 'Disable'] as const) {
    const calls: string[] = [];
    await runPluginBatch(action, [middle, base, app], async (path, options) => {
      calls.push(path);
      assert.deepEqual(options, { method: 'PATCH', body: { enabled: action === 'Enable' } });
      return plugin(path);
    });
    const expected = [base, middle, app].map(p => '/admin/plugins/' + p.id);
    assert.deepEqual(calls, action === 'Enable' ? expected : expected.reverse());
  }
});

test('uninstall continues after individual failures and lists the failed plugins', async () => {
  const calls: string[] = [];
  const failures = await runPluginBatch('Uninstall', [base, app, middle], async (path, options) => {
    assert.equal(options.method, 'DELETE');
    calls.push(path);
    if (path.endsWith('/middle')) throw new Error('Still in use');
  });
  assert.deepEqual(calls, ['/admin/plugins/app', '/admin/plugins/middle', '/admin/plugins/base']);
  assert.deepEqual([...failures], [['middle', 'Still in use']]);
});
