import { CONTRACT_PEER_SCHEMA } from './contracts/auth-revision.ts';
import { CONTRACT_PUSH_SCHEMA } from './contracts/push.ts';
import { CONTRACT_RUNTIME_SCHEMA } from './contracts/runtime.ts';
import { CONTRACT_RECEIPT_BINDINGS_SCHEMA, CONTRACT_SCHEMA } from './contracts/store.ts';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';

export let db: DatabaseSync;

export const pluginApprovalSchema = `CREATE TABLE IF NOT EXISTS plugin_approvals (
     plugin_id TEXT PRIMARY KEY,
     decision TEXT NOT NULL
   );`;

const migrations: string[] = [
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT,
    role TEXT NOT NULL DEFAULT 'user',
    disabled INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE invites (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE api_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    connection_ids TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    expires_at INTEGER
  );
  CREATE TABLE plugins (
    id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    source TEXT,
    settings_enc TEXT,
    installed_at INTEGER,
    updated_at INTEGER
  );
  CREATE TABLE connections (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    service_id TEXT NOT NULL,
    method_id TEXT NOT NULL,
    name TEXT NOT NULL,
    account_id TEXT,
    account_label TEXT,
    account_avatar TEXT,
    config_enc TEXT,
    credentials_enc TEXT,
    status TEXT NOT NULL DEFAULT 'ok',
    status_message TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_used_at INTEGER,
    UNIQUE (user_id, name)
  );
  CREATE TABLE connect_flows (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    service_id TEXT NOT NULL,
    method_id TEXT NOT NULL,
    connection_id TEXT,
    name TEXT,
    config_enc TEXT,
    pending_enc TEXT,
    kind TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE saved_calls (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    connection_id TEXT,
    name TEXT NOT NULL,
    method TEXT NOT NULL,
    url TEXT NOT NULL,
    path_params TEXT,
    query TEXT,
    headers TEXT,
    body TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE oauth_codes (
    code_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    token_name TEXT NOT NULL,
    connection_ids TEXT,
    expires_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    source TEXT NOT NULL,
    connection_id TEXT,
    connection_name TEXT,
    service_id TEXT,
    token_id TEXT,
    token_name TEXT,
    saved_call TEXT,
    method TEXT,
    url TEXT,
    host TEXT,
    status INTEGER,
    duration_ms INTEGER,
    request_size INTEGER,
    response_size INTEGER,
    response_type TEXT,
    retried INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    ip TEXT,
    user_agent TEXT,
    request_headers TEXT,
    request_body TEXT
  );
  CREATE INDEX audit_user_time ON audit_log (user_id, created_at DESC);
  CREATE INDEX audit_user_connection ON audit_log (user_id, connection_id, created_at DESC);
  CREATE INDEX audit_user_token ON audit_log (user_id, token_id, created_at DESC);
  `,
  `
  CREATE TABLE oauth_clients (
    client_id TEXT PRIMARY KEY,
    client_name TEXT NOT NULL,
    redirect_uris TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  ALTER TABLE api_tokens ADD COLUMN audience TEXT;
  ALTER TABLE api_tokens ADD COLUMN client_name TEXT;
  ALTER TABLE oauth_codes ADD COLUMN resource TEXT;
  ALTER TABLE oauth_codes ADD COLUMN client_name TEXT;
  `,
  // The hub-to-hub plugin and service were renamed with the app, from "hub" to "switchboard".
  `
  UPDATE connections SET service_id = 'switchboard' WHERE service_id = 'hub';
  UPDATE connect_flows SET service_id = 'switchboard' WHERE service_id = 'hub';
  UPDATE audit_log SET service_id = 'switchboard' WHERE service_id = 'hub';
  UPDATE plugins SET id = 'switchboard' WHERE id = 'hub' AND NOT EXISTS (SELECT 1 FROM plugins WHERE id = 'switchboard');
  `,
  // A redirect URI other than Switchboard's own, for providers where only e.g. localhost is registered.
  `
  ALTER TABLE connect_flows ADD COLUMN redirect_uri TEXT;
  ALTER TABLE connections ADD COLUMN redirect_uri TEXT;
  `,
  // Intermittently connected machines establish an outbound WebSocket to this instance.
  `
  CREATE TABLE satellites (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    disabled INTEGER NOT NULL DEFAULT 0,
    catalog_json TEXT,
    catalog_version TEXT,
    last_seen_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE satellite_users (
    satellite_id TEXT NOT NULL REFERENCES satellites(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (satellite_id, user_id)
  );
  `,
  `
  ALTER TABLE users ADD COLUMN satellite_shadow INTEGER NOT NULL DEFAULT 0;
  `,
  `
  ALTER TABLE connections ADD COLUMN satellite_id TEXT REFERENCES satellites(id) ON DELETE RESTRICT;
  ALTER TABLE connections ADD COLUMN remote_connection_id TEXT;
  ALTER TABLE connect_flows ADD COLUMN satellite_id TEXT REFERENCES satellites(id) ON DELETE CASCADE;
  ALTER TABLE connect_flows ADD COLUMN remote_flow_id TEXT;
  CREATE INDEX connections_satellite ON connections (satellite_id);
  `,
  // Preserve the transport even while the providing plugin is disabled.
  `ALTER TABLE connections ADD COLUMN kind TEXT NOT NULL DEFAULT 'http' CHECK (kind IN ('http', 'mcp'));`,
  `
  ALTER TABLE audit_log ADD COLUMN mcp_operation TEXT;
  ALTER TABLE audit_log ADD COLUMN mcp_target TEXT;
  ALTER TABLE audit_log ADD COLUMN mcp_outcome TEXT;
  `,
  `
  ALTER TABLE saved_calls ADD COLUMN kind TEXT NOT NULL DEFAULT 'http' CHECK (kind IN ('http', 'mcp'));
  ALTER TABLE saved_calls ADD COLUMN mcp_request TEXT;
  `,
  // Explicit outbound upstreams and owner-selected connection grants.
  `
  CREATE TABLE instance_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE upstreams (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, url TEXT NOT NULL,
    token_enc TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE connection_upstream_shares (
    upstream_id TEXT NOT NULL REFERENCES upstreams(id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    PRIMARY KEY (upstream_id, connection_id)
  );
  ALTER TABLE audit_log ADD COLUMN upstream_id TEXT;
  ALTER TABLE audit_log ADD COLUMN upstream_user_id TEXT;
  `,
  `ALTER TABLE satellites ADD COLUMN removed INTEGER NOT NULL DEFAULT 0;`,
  // Peer protocol 3 unifies both ends; historical migrations above remain immutable.
  `
  ALTER TABLE satellites RENAME TO peers;
  ALTER TABLE satellite_users RENAME TO peer_users;
  ALTER TABLE peer_users RENAME COLUMN satellite_id TO peer_id;
  ALTER TABLE users RENAME COLUMN satellite_shadow TO peer_shadow;
  ALTER TABLE connections RENAME COLUMN satellite_id TO peer_id;
  ALTER TABLE connect_flows RENAME COLUMN satellite_id TO peer_id;
  DROP INDEX connections_satellite;
  CREATE INDEX connections_peer ON connections(peer_id);
  ALTER TABLE peers ADD COLUMN direction TEXT NOT NULL DEFAULT 'incoming' CHECK(direction IN ('incoming', 'outgoing'));
  ALTER TABLE peers ADD COLUMN url TEXT;
  ALTER TABLE peers ADD COLUMN token_enc TEXT;
  ALTER TABLE peers ADD COLUMN remote_instance_id TEXT;
  INSERT INTO peers(id, name, owner_user_id, token_hash, disabled, direction, url, token_enc, created_at, updated_at)
    SELECT id, CASE WHEN EXISTS(SELECT 1 FROM peers p WHERE p.name = upstreams.name) THEN name || '-' || id ELSE name END,
      (SELECT id FROM users WHERE role = 'admin' AND disabled = 0 ORDER BY created_at, id LIMIT 1),
      'migrated-outgoing-' || id, 1 - enabled, 'outgoing', url, token_enc, created_at, updated_at FROM upstreams;
  INSERT INTO peer_users(peer_id, user_id, created_at)
    SELECT id, owner_user_id, created_at FROM peers WHERE direction = 'outgoing';
  CREATE TABLE connection_peer_shares (
    peer_id TEXT NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    PRIMARY KEY(peer_id, connection_id)
  );
  INSERT INTO connection_peer_shares SELECT upstream_id, connection_id FROM connection_upstream_shares;
  DROP TABLE connection_upstream_shares;
  DROP TABLE upstreams;
  ALTER TABLE audit_log RENAME COLUMN upstream_id TO peer_id;
  ALTER TABLE audit_log RENAME COLUMN upstream_user_id TO peer_user_id;
  UPDATE connections SET service_id = 'peer/' || substr(service_id, 5) WHERE service_id LIKE 'sat/%';
  UPDATE audit_log SET service_id = 'peer/' || substr(service_id, 5) WHERE service_id LIKE 'sat/%';
  UPDATE instance_settings SET key = 'peer-bootstrap' WHERE key = 'upstream-bootstrap';
  UPDATE plugins SET enabled = 0 WHERE id = 'switchboard';
  `,

  `
  CREATE TABLE saved_calls_ws (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    connection_id TEXT, name TEXT NOT NULL, method TEXT NOT NULL, url TEXT NOT NULL,
    path_params TEXT, query TEXT, headers TEXT, body TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    kind TEXT NOT NULL DEFAULT 'http' CHECK(kind IN ('http', 'mcp', 'websocket')), mcp_request TEXT, websocket_request TEXT
  );
  INSERT INTO saved_calls_ws SELECT id, user_id, connection_id, name, method, url, path_params, query, headers, body,
    created_at, updated_at, kind, mcp_request, NULL FROM saved_calls;
  DROP TABLE saved_calls;
  ALTER TABLE saved_calls_ws RENAME TO saved_calls;
  ALTER TABLE audit_log ADD COLUMN ws_operation TEXT;
  ALTER TABLE audit_log ADD COLUMN ws_target TEXT;
  ALTER TABLE audit_log ADD COLUMN ws_outcome TEXT;
  `,
  `
  CREATE TABLE credentials (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL, service_id TEXT NOT NULL, method_id TEXT NOT NULL,
    format TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('static','oauth')),
    context_enc TEXT NOT NULL, config_keys TEXT NOT NULL DEFAULT '[]', config_enc TEXT NOT NULL, credentials_enc TEXT NOT NULL,
    account_id TEXT, account_label TEXT, account_avatar TEXT,
    status TEXT NOT NULL DEFAULT 'ok', status_message TEXT,
    version INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    UNIQUE(user_id, name)
  );
  ALTER TABLE connections ADD COLUMN credential_id TEXT REFERENCES credentials(id) ON DELETE RESTRICT;
  ALTER TABLE connections ADD COLUMN credential_binding_enc TEXT;
  CREATE INDEX connections_credential ON connections(credential_id);
  `,
  `
  CREATE TABLE connection_credential_shares (
    connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    peer_id TEXT NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
    PRIMARY KEY(connection_id, peer_id)
  );
  `,
  CONTRACT_SCHEMA,
  CONTRACT_RUNTIME_SCHEMA,
  `CREATE TABLE IF NOT EXISTS contract_subscription_access(id TEXT PRIMARY KEY REFERENCES contract_subscriptions(id) ON DELETE CASCADE,principal TEXT NOT NULL);`,
  CONTRACT_PUSH_SCHEMA,
  CONTRACT_PEER_SCHEMA,
  `CREATE TABLE browser_profiles (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT, legacy_plugin TEXT, legacy_path TEXT, managed INTEGER NOT NULL DEFAULT 1,
    browser_path TEXT, browser_family TEXT,
    created_at INTEGER NOT NULL
  );
  ALTER TABLE connections ADD COLUMN browser_profile_id TEXT REFERENCES browser_profiles(id) ON DELETE RESTRICT;
  CREATE INDEX connections_browser_profile ON connections(browser_profile_id);`,
  `CREATE TABLE connection_attention (connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE, updated_at INTEGER NOT NULL);`,
  `ALTER TABLE invites ADD COLUMN purpose TEXT NOT NULL DEFAULT 'invite';
   CREATE TABLE account_security_events (
     id INTEGER PRIMARY KEY, user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
     event TEXT NOT NULL CHECK(event IN ('local-recovery-requested', 'local-recovery-completed')),
     created_at INTEGER NOT NULL
   );`,
  `CREATE TABLE metadata_certificates(id TEXT PRIMARY KEY, origin TEXT NOT NULL UNIQUE, pem TEXT NOT NULL, approved_by TEXT NOT NULL, created_at INTEGER NOT NULL);
   CREATE TABLE metadata_certificate_events(id INTEGER PRIMARY KEY, origin TEXT NOT NULL, fingerprint TEXT NOT NULL, event TEXT NOT NULL, user_id TEXT NOT NULL, created_at INTEGER NOT NULL);`,
  `ALTER TABLE audit_log ADD COLUMN output_state TEXT NOT NULL DEFAULT 'legacy';
   ALTER TABLE audit_log ADD COLUMN output_nonce TEXT;
   CREATE TABLE audit_outputs (
     audit_id INTEGER PRIMARY KEY REFERENCES audit_log(id) ON DELETE CASCADE,
     capture_id TEXT NOT NULL UNIQUE, generation TEXT NOT NULL, captured_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
   );
   CREATE INDEX audit_outputs_expiry ON audit_outputs(expires_at);
   CREATE TABLE audit_output_unlinks(capture_id TEXT PRIMARY KEY);
   CREATE TRIGGER audit_output_delete AFTER DELETE ON audit_outputs BEGIN
     INSERT OR IGNORE INTO audit_output_unlinks VALUES (OLD.capture_id);
   END;`,
  `CREATE TABLE mcp_tasks (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     principal TEXT NOT NULL,
     connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
     operation TEXT NOT NULL,
     status TEXT NOT NULL CHECK (status IN ('working', 'completed', 'failed', 'cancelled')),
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL,
     cancel_requested INTEGER NOT NULL DEFAULT 0,
     payload TEXT
   );
   CREATE INDEX mcp_tasks_expiry ON mcp_tasks(expires_at);`,
  `ALTER TABLE sessions ADD COLUMN origin_key TEXT;
   ALTER TABLE oauth_codes ADD COLUMN origin_key TEXT;
   ALTER TABLE connect_flows ADD COLUMN origin_key TEXT;
   ALTER TABLE api_tokens ADD COLUMN origin_key TEXT;`,
  `ALTER TABLE connect_flows ADD COLUMN redirect_override TEXT;
   UPDATE connect_flows SET redirect_override = redirect_uri WHERE origin_key IS NULL;`,
  `ALTER TABLE connections ADD COLUMN binding_revision TEXT NOT NULL DEFAULT '';
   ALTER TABLE connections ADD COLUMN policy_identity_enc TEXT;
   UPDATE connections SET binding_revision = lower(hex(randomblob(16)));
   CREATE TRIGGER connection_binding_revision AFTER INSERT ON connections
   BEGIN UPDATE connections SET binding_revision = lower(hex(randomblob(16))) WHERE id = NEW.id; END;
   CREATE TABLE connection_policies (
     connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
     key TEXT NOT NULL,
     binding_revision TEXT NOT NULL,
     value TEXT NOT NULL,
     PRIMARY KEY(connection_id, key)
   );`,
  `CREATE TABLE connection_policy_notices (
     plugin_id TEXT NOT NULL, version TEXT NOT NULL, service_id TEXT NOT NULL,
     legacy_enabled INTEGER NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY(plugin_id, version)
   );`,
  CONTRACT_RECEIPT_BINDINGS_SCHEMA,
  `CREATE TABLE contract_generations (
     generation INTEGER PRIMARY KEY,
     packages TEXT NOT NULL
   );
   CREATE TABLE active_contract_generation (
     singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
     generation INTEGER NOT NULL REFERENCES contract_generations(generation)
   );
   INSERT INTO contract_generations VALUES (0, '[]');
   INSERT INTO active_contract_generation VALUES (1, 0);`,
  `CREATE TABLE oauth_refresh_tokens (
     token_hash TEXT PRIMARY KEY,
     token_id TEXT NOT NULL REFERENCES api_tokens(id) ON DELETE CASCADE,
     client_id TEXT NOT NULL,
     resource TEXT NOT NULL,
     expires_at INTEGER NOT NULL,
     consumed INTEGER NOT NULL DEFAULT 0
   );
   CREATE INDEX oauth_refresh_token_grant ON oauth_refresh_tokens(token_id);`,
  `CREATE TABLE outbound_authorities (
     fingerprint TEXT PRIMARY KEY, pem TEXT NOT NULL, approved_by TEXT NOT NULL, created_at INTEGER NOT NULL
   );
   CREATE TABLE outbound_changes (
     revision INTEGER PRIMARY KEY, operation TEXT UNIQUE NOT NULL, action TEXT NOT NULL,
     actor TEXT NOT NULL, fingerprint TEXT NOT NULL, created_at INTEGER NOT NULL,
     activation TEXT NOT NULL DEFAULT 'pending', failed_at INTEGER, activated_at INTEGER
   );`,
  // Forget only the caller identities for connections removed from the scope.
  `CREATE TABLE local_caller_epochs (
     token_id TEXT NOT NULL REFERENCES api_tokens(id) ON DELETE CASCADE,
     connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
     epoch TEXT NOT NULL, PRIMARY KEY(token_id,connection_id)
   );
   CREATE TRIGGER local_caller_revocation AFTER UPDATE OF connection_ids ON api_tokens
   WHEN NEW.connection_ids IS NOT NULL BEGIN
     INSERT OR REPLACE INTO local_caller_epochs(token_id,connection_id,epoch)
     SELECT NEW.id,c.id,hex(randomblob(16)) FROM connections c
     WHERE c.user_id=NEW.user_id
       AND (OLD.connection_ids IS NULL OR c.id IN (SELECT value FROM json_each(OLD.connection_ids)))
       AND NOT EXISTS (SELECT 1 FROM json_each(NEW.connection_ids) WHERE value=c.id);
   END;`,
  // Keep the effective scope in api_tokens for all transports and the local caller revocation trigger.
  `CREATE TABLE client_roles (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     name TEXT NOT NULL COLLATE NOCASE,
     connection_ids TEXT NOT NULL CHECK (json_type(connection_ids) = 'array'),
     UNIQUE(user_id, name)
   );
   ALTER TABLE api_tokens ADD COLUMN role_id TEXT REFERENCES client_roles(id);
   ALTER TABLE oauth_codes ADD COLUMN role_id TEXT REFERENCES client_roles(id) ON DELETE CASCADE;
   CREATE INDEX token_role ON api_tokens(role_id);
   CREATE TRIGGER client_role_scope AFTER UPDATE OF connection_ids ON client_roles
   WHEN OLD.connection_ids != NEW.connection_ids BEGIN
     UPDATE api_tokens SET connection_ids = NEW.connection_ids
     WHERE role_id = NEW.id AND user_id = NEW.user_id;
   END;
   CREATE TRIGGER client_role_disconnect AFTER DELETE ON connections BEGIN
     UPDATE client_roles SET connection_ids = (
       SELECT json_group_array(value) FROM json_each(client_roles.connection_ids) WHERE value != OLD.id
     ) WHERE user_id = OLD.user_id AND OLD.id IN (SELECT value FROM json_each(client_roles.connection_ids));
   END;`,
  pluginApprovalSchema,
];

// Offline maintenance must never create a database or upgrade its schema.
export function openCurrentDb(readOnly: boolean) {
  const file = path.join(config.dataDir, 'switchboard.db');
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw Error('Invalid database');
  const existing = new DatabaseSync(file, { readOnly });
  try {
    existing.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON');
    if (existing.prepare('PRAGMA user_version').get()?.user_version !== migrations.length)
      throw Error('Start the matching server to upgrade the database first');
    db = existing;
  } catch (error) {
    existing.close();
    throw error;
  }
}

export function initDb() {
  // Data from before the rename to Switchboard is moved over once.
  const file = path.join(config.dataDir, 'switchboard.db');
  const legacy = path.join(config.dataDir, 'hub.db');
  if (!fs.existsSync(file) && fs.existsSync(legacy)) {
    for (const ext of ['', '-wal', '-shm']) if (fs.existsSync(legacy + ext)) fs.renameSync(legacy + ext, file + ext);
  }
  db = new DatabaseSync(file);
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  if (version > migrations.length) { db.close(); throw new Error('Database schema is newer than this server supports. Use its matching release or restore a matching backup.'); }
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  for (let i = version; i < migrations.length; i++) {
    db.exec('BEGIN');
    try {
      db.exec(migrations[i]);
      db.exec(`PRAGMA user_version = ${i + 1}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
}

export const now = () => Date.now();

export function one<T = any>(sql: string, ...params: any[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}
export function all<T = any>(sql: string, ...params: any[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}
export function run(sql: string, ...params: any[]) {
  return db.prepare(sql).run(...params);
}
