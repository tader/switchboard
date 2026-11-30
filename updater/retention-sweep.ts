import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

function stat(file: string) { return fs.lstatSync(file, { throwIfNoEntry: false }); }

export function sweepIdentity(file: string) {
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info) return undefined;
  return `${info.dev}:${info.ino}:${info.birthtimeNs / 1_000_000_000n}:${info.birthtimeNs % 1_000_000_000n}`;
}

export type Sweep = {
  childIdentity?(state: string, root: string, name: string, rootIdentity: string): string | null;
  rootIdentity?(state: string, root: string): string | null;
  removeChild(state: string, root: string, entry: string, rootIdentity: string, identity: string): number;
  listChildren(state: string, root: string, rootIdentity: string): {
    caseSensitive: boolean; entries: { name: string; identity: string }[];
  } | null;
};
export const desktopSweep = (() => {
  if (!['darwin', 'win32'].includes(process.platform)) return undefined;
  try {
    const require = createRequire(import.meta.url);
    return (process.platform === 'win32'
      ? require('../native/activity-preview-store/build/Release/retention_sweep.node')
      : require('./native-sweep.node')) as Sweep;
  } catch { return undefined; }
})();

function ordinaryPath(file: string) {
  return process.platform === 'win32' && file.startsWith('\\\\?\\') && /^[a-z]:/i.test(file.slice(4))
    ? file.slice(4) : file;
}

function pathKey(file: string) { return path.resolve(ordinaryPath(file)).normalize('NFC'); }

function pathKeys(file: string) {
  const absolute = ordinaryPath(path.resolve(file));
  const keys = [absolute, ...(fs.existsSync(file) ? [fs.realpathSync.native(file)] : [])];
  let parent = path.parse(absolute).root;
  let parts = absolute.slice(parent.length).split(path.sep).filter(Boolean);
  let hops = 0;
  while (parts.length && hops < 40) {
    const name = parts.shift()!;
    if (name === '.') continue;
    if (name === '..') { parent = path.dirname(parent); continue; }
    const next = path.join(parent, name);
    const info = stat(next);
    if (!info) {
      // Resolve existing Windows components to their long, on-disk spelling,
      // even when a recovery record refers to a child yet to be created.
      if (process.platform === 'win32' && fs.existsSync(parent)) {
        keys.push(path.join(fs.realpathSync.native(parent), name, ...parts));
      }
      parent = path.join(next, ...parts);
      parts = [];
    } else if (info.isSymbolicLink()) {
      keys.push(next);
      const link = ordinaryPath(fs.readlinkSync(next));
      const root = path.parse(link).root;
      if (root) parent = path.resolve(parent, root);
      parts = [...link.slice(root.length).split(path.sep).filter(Boolean), ...parts];
      hops++;
    } else { parent = next; }
  }
  if (parts.length) throw Error('Too many updater recovery path aliases');
  // Keep the resolved lexical target even if its final component does not exist yet.
  keys.push(parent);
  return keys;
}

export const sweepFolders = ['backups', 'releases'] as const;
export type Artifact = { path: string; identity: string; rootIdentity: string };
export type SweepRoots = Partial<Record<(typeof sweepFolders)[number], string | null>>;

export function planSweep(sweep: Sweep, state: string, sweepRoots: SweepRoots, protectedPaths: (string | undefined)[]) {
  const kept = protectedPaths.filter((p): p is string => p !== undefined).flatMap(p => {
    if (typeof p !== 'string' || !path.isAbsolute(p) || p.includes('\0')) throw Error('Invalid protected updater path');
    return pathKeys(p);
  });
  let warning = false;
  const plan: Artifact[] = [];
  const deferred = new Set<string>();
  const canonicalState = fs.realpathSync.native(state);
  for (const folder of sweepFolders) {
    const rootIdentity = sweepRoots[folder];
    if (typeof rootIdentity !== 'string') continue;
    const root = path.join(state, folder);
    let inventory;
    try {
      if (!stat(root)) continue;
      inventory = sweep.listChildren(state, folder, rootIdentity);
    } catch {
      deferred.add(folder);
      warning = true;
      console.error('Could not enumerate an updater sweep root. Cleanup will retry.');
      continue;
    }
    if (!inventory) {
      warning = true;
      console.error('Skipping an unsafe or substituted updater sweep root.');
      continue;
    }
    const protectedIds = new Set<string>();
    if (sweep.childIdentity) {
      const prefixes = [root, path.join(canonicalState, folder)].map(dir => dir + path.sep);
      for (const reference of kept) {
        for (const prefix of prefixes) {
          if (!reference.toUpperCase().startsWith(prefix.toUpperCase())) continue;
          const name = reference.slice(prefix.length).split(path.sep)[0];
          if (!name) continue;
          const id = sweep.childIdentity(state, folder, name, rootIdentity);
          if (id) protectedIds.add(id);
        }
      }
      if (folder === 'backups') {
        // Windows Settings stores snapshot verification metadata beside GUID backups.
        for (const { name, identity } of inventory.entries) {
          if (!protectedIds.has(identity) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(name)) continue;
          const sidecar = sweep.childIdentity(state, folder, name + '.native.json', rootIdentity);
          if (sidecar) protectedIds.add(sidecar);
        }
      }
    }
    const fold = (file: string) => inventory.caseSensitive ? pathKey(file) : pathKey(file).toLowerCase();
    const protectedKeys = sweep.childIdentity ? [] : kept.map(fold);
    for (const { name, identity } of inventory.entries) {
      if (protectedIds.has(identity)) continue;
      const keys = [path.join(root, name), path.join(canonicalState, folder, name)].map(fold);
      if (protectedKeys.some(p => keys.some(key => p === key || p.startsWith(key + path.sep)))) continue;
      plan.push({ path: folder + '/' + name, identity, rootIdentity });
    }
  }
  return { plan, deferred, warning };
}

export function removeSweep(sweep: Sweep, state: string, plan: Artifact[], remove?: (target: string) => void) {
  const unfinished: Artifact[] = [];
  let warning = false;
  for (const artifact of plan) {
    const [folder, name] = artifact.path.split('/') as [string, string];
    const root = path.join(state, folder);
    const target = path.join(root, name);
    try {
      const rootInfo = stat(root);
      if (!rootInfo) continue;
      if (!rootInfo.isDirectory() || (!sweep.rootIdentity && sweepIdentity(root) !== artifact.rootIdentity)) {
        warning = true;
        console.error('Skipping an unsafe or substituted updater sweep root.');
        continue;
      }
      if (remove) {
        const identity = sweepIdentity(target);
        if (!identity) continue;
        if (identity !== artifact.identity) { unfinished.push(artifact); continue; }
        remove(target);
      } else if (sweep.removeChild(state, folder, name, artifact.rootIdentity, artifact.identity)) throw Error('Removal failed');
    } catch {
      unfinished.push(artifact);
      warning = true;
      console.error('An updater artifact could not be removed. Cleanup will retry.');
    }
  }
  return { unfinished, warning };
}
