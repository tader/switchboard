import { opendir, realpath, stat } from 'node:fs/promises';
import type { Dir } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse } from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError } from './http.ts';

const lifetime = 5 * 60_000;
type Listing = { owner: string; path: string; directory: Dir; expires: number };
const listings = new Map<string, Listing>();
async function discard(key: string) {
  const listing = listings.get(key);
  listings.delete(key);
  await listing?.directory.close().catch(() => {});
}
const cleanup = setInterval(() => {
  for (const [key, listing] of listings) if (listing.expires <= Date.now()) void discard(key);
}, 60_000);
cleanup.unref();

/** Generic host-folder field support. Only call after authorizing a declared folder field. */
export async function browseFolders(owner: string, input: { path?: unknown; cursor?: unknown }) {
  try {
    if (input.path !== undefined && (typeof input.path !== 'string' || input.path.length > 32768 || !isAbsolute(input.path)))
      throw new HttpError(400, 'Choose an absolute folder path');
    const path = await realpath(input.path as string | undefined ?? homedir());
    if (!(await stat(path)).isDirectory()) throw new HttpError(400, 'Choose a folder');
    let listing: Listing;
    if (input.cursor !== undefined) {
      if (typeof input.cursor !== 'string') throw new HttpError(400, 'Invalid folder cursor');
      const existing = listings.get(input.cursor);
      if (!existing || existing.owner !== owner || existing.path !== path || existing.expires <= Date.now())
        throw new HttpError(409, 'Folder listing expired. Open this folder again.');
      listings.delete(input.cursor);
      listing = existing;
    } else {
      if (listings.size >= 128) throw new HttpError(429, 'Too many open folder listings');
      listing = { owner, path, directory: await opendir(path), expires: Date.now() + lifetime };
    }
    const items: { name: string; path: string }[] = [];
    let done = false;
    // Bound work even in directories containing millions of ordinary files.
    try {
      for (let scanned = 0; scanned < 1000 && items.length < 100; scanned++) {
        const entry = await listing.directory.read();
        if (!entry) { done = true; break; }
        if (entry.isDirectory() && !entry.isSymbolicLink()) items.push({ name: entry.name, path: join(path, entry.name) });
      }
    } catch (error) { await listing.directory.close().catch(() => {}); throw error; }
    let nextCursor: string | undefined;
    if (done) await listing.directory.close().catch(() => {});
    else {
      nextCursor = randomUUID();
      listing.expires = Date.now() + lifetime;
      listings.set(nextCursor, listing);
    }
    let roots = [parse(path).root];
    if (process.platform === 'win32') {
      const candidates = Array.from({ length: 26 }, (_, index) => String.fromCharCode(65 + index) + ':\\');
      roots = (await Promise.all(candidates.map(async drive => await stat(drive).then(s => s.isDirectory() ? drive : null, () => null))))
        .filter((drive): drive is string => drive !== null);
      if (!roots.includes(parse(path).root)) roots.unshift(parse(path).root);
    }
    return { path, parent: dirname(path) === path ? null : dirname(path), roots, items, ...(nextCursor ? { nextCursor } : {}) };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'This folder is unavailable or cannot be read');
  }
}
