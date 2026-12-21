import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openPreviewStore, invalidatePreviews } from '../shared/activity-preview-store.ts';
import { provisionPreviews, retirePreviewStores } from '../updater/activity-previews.ts';
import { atomic, type Settings } from '../updater/engine.ts';
import { withPreviewIO } from '../shared/activity-preview-io.ts';
import { canonical, assertOwnedPreviewStore } from '../shared/activity-preview-store.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-store-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
test('first publication resumes a verified intent and preserves unrelated entries', () => {
  const root = path.join(tmp, 'interrupted-publication'), excluded = [path.join(tmp, 'data')];
  const identity = { version: 1, instance: 'fixture-instance', location: canonical(root), storeId: '11111111-1111-1111-1111-111111111111' };
  withPreviewIO(root, true, io => io.write('writing.tmp', 'store.tmp', JSON.stringify(identity)));
  fs.writeFileSync(path.join(root, 'sentinel'), 'unrelated');
  const generation = openPreviewStore(root, excluded, identity.instance);
  assert.deepEqual(assertOwnedPreviewStore(root, excluded, identity.instance), identity);
  assert.equal(openPreviewStore(root, excluded, identity.instance), generation);
  assert.equal(fs.existsSync(path.join(root, 'store.tmp')), false);
  assert.equal(fs.readFileSync(path.join(root, 'sentinel'), 'utf8'), 'unrelated');
  const foreign = path.join(tmp, 'foreign-intent');
  withPreviewIO(foreign, true, io => io.write('writing.tmp', 'store.tmp', JSON.stringify(identity)));
  assert.throws(() => openPreviewStore(foreign, excluded, identity.instance), /identity/);
  assert.equal(fs.existsSync(path.join(foreign, 'store.tmp')), true);
  assert.equal(fs.existsSync(path.join(foreign, 'store.json')), false);
  const unknown = path.join(tmp, 'unclaimed-partial');
  withPreviewIO(unknown, true, io => io.write('writing.tmp', 'store.tmp', ''));
  assert.throws(() => openPreviewStore(unknown, excluded, identity.instance));
  assert.deepEqual(fs.readdirSync(unknown), ['store.tmp']);
});
test('durable creation claim recovers empty and truncated first writes without adopting foreign files', async () => {
  for (const partial of [undefined, '', '{"version":1,']) {
    const stateDir = path.join(tmp, 'claim-state-' + (partial?.length ?? 'before-write')), dataDir = stateDir + '-data';
    fs.mkdirSync(stateDir); fs.mkdirSync(dataDir);
    const s: Settings = { instance: 'fixture', mode: 'runtime', stateDir, dataDir, initialRelease: path.join(tmp, 'release'), appUrl: 'http://localhost', env: {} };
    const excluded = [dataDir, stateDir, s.initialRelease!];
    const file = path.join(stateDir, 'activity-preview-control.json');
    await assert.rejects(provisionPreviews(s, excluded, (file, value: any) => {
      atomic(file, value);
      if (value.stores.some((v: any) => v.pending)) throw Error('Interrupted after durable claim');
    }), /durable claim/);
    const pending = JSON.parse(fs.readFileSync(file, 'utf8'));
    const binding = pending.stores[0], root = binding.location;
    assert.equal(binding.pending, true); assert.equal(binding.retired, true);
    if (partial !== undefined) withPreviewIO(root, false, io => io.write('writing.tmp', 'store.tmp', partial));
    fs.writeFileSync(path.join(root, 'sentinel'), 'unrelated');
    const env = await provisionPreviews(s, excluded, atomic);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(env.SWITCHBOARD_ACTIVITY_PREVIEW_STORE_ID, binding.storeId);
    assert.equal(env.SWITCHBOARD_ACTIVITY_PREVIEW_EPOCH, pending.epoch);
    assert.equal(saved.stores[0].pending, undefined); assert.equal(saved.stores[0].retired, false);
    assert.equal(fs.readFileSync(path.join(root, 'sentinel'), 'utf8'), 'unrelated');
    const retained = fs.readdirSync(root).filter(name => name.startsWith('unpublished-'));
    assert.equal(retained.length, partial === undefined ? 0 : 1);
    if (partial !== undefined) assert.equal(fs.readFileSync(path.join(root, retained[0]), 'utf8'), partial);
  }
});
test('unrecognized nonempty roots survive open and retirement without adoption', () => {
  const root = path.join(tmp, 'unrecognized'); fs.mkdirSync(root, { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'sentinel'), 'unrelated');
  assert.throws(() => openPreviewStore(root, [path.join(tmp, 'data')], 'instance'), /nonempty/);
  assert.throws(() => invalidatePreviews(root, [path.join(tmp, 'data')], 'instance'), /nonempty/);
  assert.equal(fs.readFileSync(path.join(root, 'sentinel'), 'utf8'), 'unrelated');
  assert.deepEqual(fs.readdirSync(root), ['sentinel']);
});
test('verified retirement removes only owned regular files and rejects relocation or another instance', () => {
  const root = path.join(tmp, 'owned'), excluded = [path.join(tmp, 'data')];
  openPreviewStore(root, excluded, 'instance');
  fs.writeFileSync(path.join(root, 'sentinel'), 'unrelated');
  fs.mkdirSync(path.join(root, 'unrelated-directory'));
  const name = 'preview-' + JSON.parse(fs.readFileSync(path.join(root, 'store.json'), 'utf8')).storeId + '-12345678-1234-1234-1234-123456789abc.enc';
  fs.writeFileSync(path.join(root, name), 'owned');
  assert.throws(() => invalidatePreviews(root, excluded, 'other-instance'), /identity/);
  assert.ok(fs.existsSync(path.join(root, name)));
  invalidatePreviews(root, excluded, 'instance');
  assert.ok(!fs.existsSync(path.join(root, name)));
  assert.equal(fs.readFileSync(path.join(root, 'sentinel'), 'utf8'), 'unrelated');
  assert.ok(fs.statSync(path.join(root, 'unrelated-directory')).isDirectory());
  const moved = root + '-moved'; fs.renameSync(root, moved);
  assert.throws(() => openPreviewStore(moved, excluded, 'instance'), /identity/);
  assert.equal(fs.readFileSync(path.join(moved, 'sentinel'), 'utf8'), 'unrelated');
});
test('independent restore fence advances even after current storage configuration is removed', async () => {
  const dataDir = path.join(tmp, 'history-data'), stateDir = path.join(tmp, 'history-state');
  fs.mkdirSync(dataDir); fs.mkdirSync(stateDir);
  const s: Settings = { instance: 'history', dataDir, stateDir, mode: 'checkout', initialRelease: '/synthetic/source', appUrl: 'http://127.0.0.1:8770', env: {} };
  const excluded = [dataDir, stateDir, '/synthetic/source'];
  const env = await provisionPreviews(s, excluded, atomic);
  const name = 'preview-' + env.SWITCHBOARD_ACTIVITY_PREVIEW_STORE_ID + '-12345678-1234-1234-1234-123456789abc.enc';
  fs.writeFileSync(path.join(env.SWITCHBOARD_ACTIVITY_PREVIEW_ROOT, name), 'owned');
  const before = JSON.parse(fs.readFileSync(path.join(stateDir, 'activity-preview-control.json'), 'utf8'));
  // Changed settings do not erase the durable store history.
  s.mode = 'runtime';
  await retirePreviewStores(s, excluded, atomic);
  const after = JSON.parse(fs.readFileSync(path.join(stateDir, 'activity-preview-control.json'), 'utf8'));
  assert.notEqual(after.epoch, before.epoch);
  assert.equal(after.instance, before.instance);
  assert.ok(!fs.existsSync(path.join(env.SWITCHBOARD_ACTIVITY_PREVIEW_ROOT, name)));
  fs.rmSync(env.SWITCHBOARD_ACTIVITY_PREVIEW_ROOT, { recursive: true, force: true });
});
