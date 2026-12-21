import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertOwnedPreviewStore, canonical, invalidatePreviews, openPreviewStore } from '../shared/activity-preview-store.ts';
import type { Settings } from './engine.ts';

type Save = (file: string, value: unknown) => void;
interface StoreBinding { kind: 'checkout'; location: string; storeId: string; retired?: boolean; pending?: boolean }
interface PreviewControl { instance: string; epoch: string; stores: StoreBinding[] }
export function localPreviewRoot(stateDir: string) { return canonical(stateDir) + '.activity-previews'; }
function controlFile(s: Settings) { return path.join(s.stateDir, 'activity-preview-control.json'); }
function control(s: Settings, save: Save): PreviewControl {
  const file = controlFile(s);
  if (fs.existsSync(file)) {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!/^[a-f0-9-]{36}$/.test(value.instance) || !/^[a-f0-9-]{36}$/.test(value.epoch) || !Array.isArray(value.stores)) throw Error('Invalid preview controller identity');
    return value;
  }
  const value = { instance: randomUUID(), epoch: randomUUID(), stores: [] };
  save(file, value); return value;
}
export class PreviewStoreSwitchError extends Error {}
async function retireBinding(binding: StoreBinding, state: PreviewControl, excluded: string[]) {
  if (binding.kind !== 'checkout') throw Error('Invalid preview store binding');
  if (assertOwnedPreviewStore(binding.location, excluded, state.instance).storeId !== binding.storeId) throw Error('Bound preview store changed');
  invalidatePreviews(binding.location, excluded, state.instance);
}
export async function provisionPreviews(s: Settings, excluded: string[], save: Save): Promise<Record<string, string>> {
  const state = control(s, save);
  const root = s.mode === 'runtime' ? localPreviewRoot(s.stateDir) : s.stateDir + '.activity-previews';
  if (s.mode === 'runtime' && canonical(root) !== root) throw Error('Runtime preview root must be a canonical sibling directory');
  if (s.mode === 'runtime' && state.stores.some(v => !v.retired && (v.kind !== 'checkout' || v.location !== root))) {
    throw new PreviewStoreSwitchError('Previous preview storage must be retired before activating a different store.');
  }
  const old = state.stores.find(v => v.kind === 'checkout' && v.location === canonical(root));
  if (old && !old.pending && assertOwnedPreviewStore(root, excluded, state.instance).storeId !== old.storeId) throw Error('Bound preview store changed');
  openPreviewStore(root, excluded, state.instance, {
    storeId: old?.storeId,
    claim: identity => {
      state.stores.push({ kind: 'checkout', location: canonical(root), storeId: identity.storeId, pending: true, retired: true });
      save(controlFile(s), state);
    },
  });
  const binding: StoreBinding = { kind: 'checkout', location: canonical(root), storeId: assertOwnedPreviewStore(root, excluded, state.instance).storeId };
  const existing = state.stores.find(v => v.kind === binding.kind && v.location === binding.location);
  if (existing) { existing.retired = false; delete existing.pending; }
  else state.stores.push({ ...binding, retired: false });
  save(controlFile(s), state); // Bind the active store before enabling any writer.
  return {
    SWITCHBOARD_ACTIVITY_PREVIEW_ROOT: binding.location,
    SWITCHBOARD_ACTIVITY_PREVIEW_INSTANCE: state.instance,
    SWITCHBOARD_ACTIVITY_PREVIEW_EPOCH: state.epoch,
    SWITCHBOARD_ACTIVITY_PREVIEW_STORE_ID: binding.storeId,
    SWITCHBOARD_ACTIVITY_PREVIEW_RESTORE_SAFE: '1',
    SWITCHBOARD_ACTIVITY_PREVIEW_EXCLUDED_ROOTS: JSON.stringify(excluded),
  };
}
export function hasLivePreviewStores(s: Settings): boolean {
  const file = controlFile(s);
  if (!fs.existsSync(file)) return false;
  const state = JSON.parse(fs.readFileSync(file, 'utf8')) as PreviewControl;
  return state.stores.some(binding => binding.retired !== true);
}

export function boundPreviewEnvironment(s: Settings, excluded: string[]): Record<string, string> {
  if (!fs.existsSync(controlFile(s))) return { SWITCHBOARD_ACTIVITY_PREVIEW_RESTORE_SAFE: '0' };
  const state = JSON.parse(fs.readFileSync(controlFile(s), 'utf8')) as PreviewControl;
  const location = canonical(s.mode === 'runtime' ? localPreviewRoot(s.stateDir) : s.stateDir + '.activity-previews');
  const binding = state.stores.find(v => v.kind === 'checkout' && v.location === location);
  if (!binding || binding.retired || state.stores.some(v => v !== binding && !v.retired)) return { SWITCHBOARD_ACTIVITY_PREVIEW_RESTORE_SAFE: '0' };
  return {
    SWITCHBOARD_ACTIVITY_PREVIEW_ROOT: binding.location,
    SWITCHBOARD_ACTIVITY_PREVIEW_INSTANCE: state.instance,
    SWITCHBOARD_ACTIVITY_PREVIEW_EPOCH: state.epoch,
    SWITCHBOARD_ACTIVITY_PREVIEW_STORE_ID: binding.storeId,
    SWITCHBOARD_ACTIVITY_PREVIEW_RESTORE_SAFE: '1',
    SWITCHBOARD_ACTIVITY_PREVIEW_EXCLUDED_ROOTS: JSON.stringify(excluded),
  };
}
export async function retirePreviewStores(s: Settings, excluded: string[], save: Save) {
  const state = control(s, save);
  // Durable, independent of the restored DB and of current preview-volume settings.
  state.epoch = randomUUID(); save(controlFile(s), state);
  for (const binding of state.stores) {
    if (binding.retired) continue;
    await retireBinding(binding, state, excluded);
    binding.retired = true; save(controlFile(s), state);
  }
}
