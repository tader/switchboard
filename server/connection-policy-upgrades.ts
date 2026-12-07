import { gte, lt, valid } from 'semver';
import { decrypt } from './crypto.ts';
import { one, run } from './db.ts';
import { notFound } from './http.ts';
import type { PluginManifest } from './plugins/api.ts';

export function connectionPolicyAdvisory(previousVersion: string | null, manifest: PluginManifest): string | undefined {
  const upgrade = manifest.connectionPolicyUpgrade;
  if (!upgrade || !previousVersion || !valid(manifest.version) || !gte(manifest.version, upgrade.version) || (valid(previousVersion) && !lt(previousVersion, upgrade.version))) return undefined;
  return `This update turns off confirmed ${manifest.name} business writes on every existing connection, including connections covered by the previous plugin-wide setting. After the update, a Switchboard administrator must enable writes on each connection that needs them. Each write still requires confirmation.`;
}

/** Record once, including disabled/missing legacy settings. Repeat loads and notice
 * acknowledgments never create, reset or revoke a connection grant. */
export function captureConnectionPolicyNotice(manifest: PluginManifest) {
  const upgrade = manifest.connectionPolicyUpgrade;
  if (!upgrade || !valid(manifest.version) || !gte(manifest.version, upgrade.version) || one('SELECT 1 FROM connection_policy_notices WHERE plugin_id = ? AND version = ?', manifest.id, upgrade.version)) return;
  let enabled = false;
  try { enabled = decrypt(one('SELECT settings_enc FROM plugins WHERE id = ?', manifest.id)?.settings_enc)?.[upgrade.legacySetting] === true; } catch {}
  run('INSERT OR IGNORE INTO connection_policy_notices(plugin_id,version,service_id,legacy_enabled) VALUES(?,?,?,?)', manifest.id, upgrade.version, upgrade.serviceId, enabled ? 1 : 0);
}

export function connectionPolicyNotice(manifest: PluginManifest) {
  const upgrade = manifest.connectionPolicyUpgrade;
  if (!upgrade || !valid(manifest.version) || !gte(manifest.version, upgrade.version)) return null;
  const row = one('SELECT * FROM connection_policy_notices WHERE plugin_id = ? AND version = ? AND legacy_enabled = 1 AND acknowledged = 0', manifest.id, upgrade.version);
  return row ? { version: row.version as string, serviceId: row.service_id as string } : null;
}

export function acknowledgeConnectionPolicyNotice(manifest: PluginManifest, version: unknown) {
  if (typeof version !== 'string' || version !== manifest.connectionPolicyUpgrade?.version) throw notFound('Upgrade notice not found');
  run('UPDATE connection_policy_notices SET acknowledged = 1 WHERE plugin_id = ? AND version = ?', manifest.id, version);
}
