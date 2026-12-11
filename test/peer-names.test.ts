import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-peer-names-'));
process.env.SWITCHBOARD_DATA_DIR = dataDir;
const database = await import('../server/db.ts');
const { initDb, run, one, all } = database;
const { syncPeerConnections } = await import('../server/peers.ts');
initDb();
after(() => { database.db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

function user(id: string) {
  run('INSERT INTO users (id, username, created_at) VALUES (?, ?, 1)', id, id);
}

function local(userId: string, name: string) {
  run(`INSERT INTO connections (id, user_id, service_id, method_id, name, created_at, updated_at)
    VALUES (?, ?, 'http', 'token', ?, 1, 1)`, `${userId}-${name}`, userId, name);
}

function peer(userId: string, id: string, name: string) {
  run(`INSERT INTO peers (id, name, owner_user_id, token_hash, created_at, updated_at)
    VALUES (?, ?, ?, ?, 1, 1)`, id, name, userId, `${id}-hash`);
  run('INSERT INTO peer_users (peer_id, user_id, created_at) VALUES (?, ?, 1)', id, userId);
}

function catalogue(peerId: string, entries: { id: string; name: string; status?: string }[]) {
  run('UPDATE peers SET catalog_json = ? WHERE id = ?', JSON.stringify({ connections: entries.map(c => ({
    serviceId: 'http', serviceName: 'HTTP', kind: 'http', status: 'ok', hasOpenapi: false, route: ['remote-instance'], ...c,
  })) }), peerId);
}

test('colliding imports use peer names and retain their rows across catalogue changes and restarts', () => {
  user('reader');
  local('reader', 'svc');
  peer('reader', 'peer-a', 'Peer A');
  peer('reader', 'peer-b', 'Peer B');
  catalogue('peer-a', [{ id: 'remote-a', name: 'svc' }]);
  catalogue('peer-b', [{ id: 'remote-b', name: 'svc' }]);
  syncPeerConnections('reader');
  const imported = () => all('SELECT * FROM connections WHERE user_id = ? AND peer_id IS NOT NULL ORDER BY peer_id, remote_connection_id', 'reader');
  const initial = imported();
  assert.deepEqual(initial.map(c => c.name), ['svc-Peer-A', 'svc-Peer-B']);
  const handle = initial[0];
  run(`INSERT INTO saved_calls (id, user_id, connection_id, name, method, url, created_at, updated_at)
    VALUES ('saved', 'reader', ?, 'saved', 'GET', '/', 1, 1)`, handle.id);

  // Freeing the base name, remote/peer renames and reordering must not rename an import.
  run('DELETE FROM connections WHERE user_id = ? AND peer_id IS NULL', 'reader');
  run('UPDATE peers SET name = ? WHERE id = ?', 'Renamed peer', 'peer-a');
  catalogue('peer-a', [{ id: 'new-remote', name: 'svc' }, { id: 'remote-a', name: 'remote-renamed', status: 'error' }]);
  for (let i = 0; i < 3; i++) syncPeerConnections('reader');
  assert.equal(one('SELECT COUNT(*) AS n FROM connections WHERE user_id = ?', 'reader').n, 3);
  assert.equal(one('SELECT name FROM connections WHERE remote_connection_id = ?', 'new-remote').name, 'svc');
  assert.equal(one('SELECT status FROM connections WHERE id = ?', handle.id).status, 'error');

  // Temporarily missing catalogues and disabled peers retain handles for reconnection.
  catalogue('peer-a', []);
  run('UPDATE peers SET disabled = 1 WHERE id = ?', 'peer-b');
  syncPeerConnections('reader');
  database.db.close(); initDb();
  catalogue('peer-a', [{ id: 'remote-a', name: 'another-name' }]);
  run('UPDATE peers SET disabled = 0 WHERE id = ?', 'peer-b');
  syncPeerConnections('reader');
  for (const original of initial) {
    const current = one('SELECT * FROM connections WHERE id = ?', original.id);
    assert.equal(current.name, original.name);
    assert.equal(current.created_at, original.created_at);
  }
  assert.equal(one('SELECT connection_id FROM saved_calls WHERE id = ?', 'saved').connection_id, handle.id);

  run('UPDATE connections SET name = ? WHERE id = ?', 'chosen-local', handle.id);
  syncPeerConnections('reader');
  assert.equal(one('SELECT name FROM connections WHERE id = ?', handle.id).name, 'chosen-local');
});

test('import naming normalizes labels, bounds lengths and uses counters only after peer collisions', () => {
  user('names');
  peer('names', 'peer-names', ' /Peer A');
  local('names', 'svc');
  local('names', 'svc-Peer-A');
  local('names', 'svc-Peer-A-2');
  const long = 'x'.repeat(100);
  local('names', long);
  catalogue('peer-names', [
    { id: 'counter', name: 'svc' }, { id: 'normalized', name: ' /new label' },
    { id: 'empty', name: '///' }, { id: 'long', name: long }, { id: 'long-counter', name: long },
  ]);
  syncPeerConnections('names');
  const rows = all('SELECT * FROM connections WHERE user_id = ? AND peer_id IS NOT NULL', 'names');
  assert.equal(rows.find(c => c.remote_connection_id === 'counter').name, 'svc-Peer-A-3');
  assert.equal(rows.find(c => c.remote_connection_id === 'normalized').name, 'new-label');
  assert.equal(rows.find(c => c.remote_connection_id === 'empty').name, 'shared');
  assert.equal(rows.find(c => c.remote_connection_id === 'long').name, `${'x'.repeat(93)}-Peer-A`);
  assert.equal(rows.find(c => c.remote_connection_id === 'long-counter').name, `${'x'.repeat(93)}-Peer-2`);
  for (const row of rows) assert.match(row.name, /^[a-zA-Z0-9][a-zA-Z0-9._@+-]{0,99}$/);
  // Names belong to a user; another user's imports need no suffix.
  user('other-reader');
  run('INSERT INTO peer_users (peer_id, user_id, created_at) VALUES (?, ?, 1)', 'peer-names', 'other-reader');
  syncPeerConnections('other-reader');
  assert.equal(one('SELECT name FROM connections WHERE user_id = ? AND remote_connection_id = ?', 'other-reader', 'counter').name, 'svc');
});
