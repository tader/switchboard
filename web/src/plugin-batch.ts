import type { PluginInfo } from './api.js';

export type BatchAction = 'Reload' | 'Enable' | 'Disable' | 'Uninstall';

export function batchTargets(selected: PluginInfo[]) {
  return {
    Update: selected.filter(p => p.source),
    Reload: selected,
    Enable: selected.filter(p => !p.enabled),
    Disable: selected.filter(p => p.enabled),
    Uninstall: selected.filter(p => p.origin === 'installed'),
  };
}

// Dependents must be removed or disabled before their contract packages.
// The reverse order lets dependencies start before the plugins using them.
function dependentsFirst(targets: PluginInfo[]) {
  const remaining = new Map(targets.map(p => [p.id, p]));
  const ordered: PluginInfo[] = [];
  function visit(id: string) {
    const plugin = remaining.get(id);
    if (!plugin) return;
    remaining.delete(id);
    plugin.dependents.forEach(visit);
    ordered.push(plugin);
  }
  targets.forEach(p => visit(p.id));
  return ordered;
}

export async function runPluginBatch(
  action: BatchAction, targets: PluginInfo[],
  request: (path: string, options: { method?: string; body?: unknown }) => Promise<any>,
) {
  const failures = new Map<string, string>();
  function checkStatus(p: PluginInfo) {
    if (p.status === 'error' || p.status === 'blocked') failures.set(p.id, p.error || p.status);
  }
  if (action === 'Reload') {
    const results: PluginInfo[] = await request('/admin/plugins/reload', { body: { ids: targets.map(p => p.id) } });
    results.forEach(checkStatus);
    return failures;
  }

  const ordered = dependentsFirst(targets);
  if (action === 'Enable') ordered.reverse();
  for (const p of ordered) {
    const path = `/admin/plugins/${encodeURIComponent(p.id)}`;
    try {
      if (action === 'Uninstall') await request(path, { method: 'DELETE' });
      else checkStatus(await request(path, { method: 'PATCH', body: { enabled: action === 'Enable' } }));
    } catch (e) {
      failures.set(p.id, e instanceof Error ? e.message : String(e));
    }
  }
  return failures;
}
