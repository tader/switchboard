import { decrypt, encrypt, sha256 } from '../crypto.ts';
import type { PluginManifest } from './api.ts';
import type { GithubSource } from './manager.ts';

// Reserved by the host. Never expose this namespace through manifest fields.
export const recoveryKey = 'sbOAuth_recovery';
type Package = { manifest: PluginManifest; source?: GithubSource };

function sameSource(before: Package, after: Package) {
  return before.source && after.source && before.source.repo.toLowerCase() === after.source.repo.toLowerCase()
    && before.source.path === after.source.path;
}

function fields(p: Package) {
  return new Map((p.manifest.settings ?? []).map(f => [f.key, f.type ?? 'text']));
}

export function upgradeNotice(before: Package | undefined, after: Package) {
  if (!before || after.manifest.kind === 'contract') return;
  if (!sameSource(before, after))
    return 'The plugin source changes. Existing settings will be kept separately. Check the new source before signing in again.';
  if (!before.manifest.permissions && after.manifest.permissions)
    return 'This update switches to isolated access. Existing connections may stop working. Back up the instance first. You may need to migrate data, configure the application again or sign in again.';
  const next = fields(after);
  if ([...fields(before)].some(([key, type]) => next.get(key) !== type) ||
      JSON.stringify(before.manifest.permissions) !== JSON.stringify(after.manifest.permissions))
    return 'Settings or permissions change. Existing sign-ins may need to be renewed. Back up the instance before continuing.';
}

// Only carry compatible legacy fields forward. Host fields already bind their
// names to their source and exact rule. Keep retired values outside both APIs.
export function protectSettings(before: Package, after: Package, encrypted: string | null, connections: string[] = []) {
  if (!upgradeNotice(before, after)) return encrypted;
  const stored = decrypt(encrypted) ?? {};
  const old = fields(before);
  const next = fields(after);
  const safe: Record<string, unknown> = Object.create(null);
  const retired: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(stored)) {
    if (key === recoveryKey) continue;
    const compatible = sameSource(before, after) && (
      (before.manifest.permissions && after.manifest.permissions && key.startsWith('sbOAuth_')) ||
      (old.has(key) && old.get(key) === next.get(key) && !!before.manifest.permissions === !!after.manifest.permissions)
    );
    (compatible ? safe : retired)[key] = value;
  }
  if (!Object.keys(retired).length && !connections.length) return encrypted;
  const history = stored[recoveryKey] ?? [];
  if (!Array.isArray(history) || history.length >= 16) throw Error('Review archived plugin settings before another migration.');
  safe[recoveryKey] = [...history, { source: before.source, version: before.manifest.version, values: retired, connections, destination: after.source }];
  return encrypt(safe);
}

export function connectionStamp(row: Record<string, unknown>) {
  return sha256(JSON.stringify([row.id, row.user_id, row.service_id, row.method_id, row.account_id,
    row.binding_revision, row.config_enc, row.credentials_enc, ...(row.credential_id ? [row.credential_id,row.credential_binding_enc] : []), ...(row.browser_profile_id ? [row.browser_profile_id] : [])]));
}
