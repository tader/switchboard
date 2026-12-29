import { createHash } from "node:crypto";
import type { ContractDefinition, ContractContext, FilesystemRoot } from "../../server/plugins/api.ts";
export const FIXTURE_SCHEMA_REVISION = 1;
export const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const fail = (code: string, extra = {}) => { throw Object.assign(Error("private storage detail"), { code, definitive: true, ...extra }); };
/** Synthetic storage only. This deliberately makes no OS containment claims. */
export function filesystemProvider(schemas: Record<string, { inputSchema: Record<string, unknown>; outputSchema: Record<string, unknown> }>, restricted = false) {
  const all = Object.keys(schemas), reads = all.filter(n => /\.(list|get)$/.test(n) && n !== "filesystem.uploads.get");
  const supported = restricted ? all.filter(n => !["files.append", "files.writeAt", "entries.rename", "directories.create", "directories.delete"].some(s => n.endsWith(s))) : all;
  const roots: FilesystemRoot[] = ["rw", "ro"].map(rootId => ({
    rootId, name: rootId, mode: rootId === "ro" ? "read-only" : "read-write",
    operations: rootId === "ro" ? reads : supported,
    capabilities: { nameComparison: "sensitive", directories: restricted ? "virtual" : "real", persistentEmptyDirectories: !restricted, emptyOnlyDelete: !restricted,
      renameKinds: restricted || rootId === "ro" ? [] : ["file", "directory"], atomicRename: !restricted, atomicReplace: true, versionPinnedReads: true,
      uploadDispositions: rootId === "ro" ? [] : ["create", "replace"], resumeLifetimeMs: 60000, restartSurvival: false },
    limits: { inlineBytes: 524288, chunkBytes: 524288, maxObjectBytes: "1099511627776" },
  }));
  type Entry = { kind: "file" | "directory"; data: Buffer; version: number };
  const entries = new Map<string, Entry>(), stages = new Map<string, any>();
  const counters = { calls: new Map<string, number>(), effects: 0 };
  let now = Date.now(), beforeEffect: (() => void | Promise<void>) | undefined;
  const key = (root: string, path: string[]) => JSON.stringify([root, path]);
  for (const root of roots) {
    entries.set(key(root.rootId, []), { kind: "directory", data: Buffer.alloc(0), version: 1 });
    entries.set(key(root.rootId, ["seed.txt"]), { kind: "file", data: Buffer.from("abcdef"), version: 1 });
  }
  const stageKey = (a: any, scope: string) => JSON.stringify([scope, a.rootId, a.transferId]);
  const status = (s: any) => ({ transferId: s.transferId, state: s.state, nextOffset: String(s.data.length), chunkBytes: 524288, expiresAt: new Date(s.expires).toISOString() });
  function stage(a: any, scope: string) {
    const s = stages.get(stageKey(a, scope));
    if (!s) return fail("not_found");
    if (s.expires <= now) return fail("transfer_expired");
    return s;
  }
  function entry(a: any) {
    const e = entries.get(key(a.rootId, a.path));
    if (!e) return fail("not_found");
    return e;
  }
  function metadata(path: string[], e: Entry) {
    return { path, name: path.at(-1) ?? "root", kind: e.kind, modifiedAt: null, ...(e.kind === "file" ? { size: String(e.data.length) } : {}), version: String(e.version) };
  }
  function parent(a: any) {
    const e = entries.get(key(a.rootId, a.path.slice(0, -1)));
    if (!e || e.kind !== "directory") fail("not_found");
  }
  async function invoke(name: string, a: any, ctx: ContractContext): Promise<any> {
    counters.calls.set(name, (counters.calls.get(name) ?? 0) + 1);
    const scope = ctx.callerScope!;
    if (name === "roots.list") return { items: roots, coverage: { complete: true } };
    if (name === "entries.get") return metadata(a.path, entry(a));
    if (name === "entries.list") {
      if (entry(a).kind !== "directory") return fail("conflict");
      const items = [...entries].flatMap(([k, e]) => {
        const [root, path] = JSON.parse(k);
        return root === a.rootId && path.length === a.path.length + 1 && a.path.every((p: string, i: number) => path[i] === p) ? [metadata(path, e)] : [];
      }).sort((a, b) => a.name.localeCompare(b.name));
      const query = JSON.stringify([scope, a.rootId, a.path]);
      let start = 0;
      if (a.cursor) {
        try { const c = JSON.parse(Buffer.from(a.cursor, "base64url").toString()); if (c.query !== query) return fail("stale_cursor"); start = c.start; }
        catch { return fail("stale_cursor"); }
      }
      const limit = a.limit ?? 100;
      return { items: items.slice(start, start + limit), coverage: { complete: true }, ...(start + limit < items.length ? { nextCursor: Buffer.from(JSON.stringify({ query, start: start + limit })).toString("base64url") } : {}) };
    }
    if (name === "content.get") {
      const e = entry(a);
      if (e.kind !== "file") return fail("conflict");
      if (a.version && a.version !== String(e.version)) return fail("stale_version");
      if (a.offset === undefined && e.data.length > 524288) return fail("range_required", { size: String(e.data.length) });
      const offset = BigInt(a.offset ?? "0");
      if (offset > BigInt(e.data.length)) return fail("invalid_range");
      const data = e.data.subarray(Number(offset), Number(offset) + (a.length ?? 524288));
      return { offset: String(offset), data: data.toString("base64"), byteCount: data.length, size: String(e.data.length), eof: Number(offset) + data.length === e.data.length, version: String(e.version) };
    }
    if (name === "uploads.get") return status(stage(a, scope));
    const effect = async () => { await beforeEffect?.(); await ctx.checkAccess!(); ctx.signal.throwIfAborted(); };
    if (name === "uploads.begin") {
      const k = stageKey(a, scope);
      if (stages.has(k)) return fail("conflict");
      if (BigInt(a.size) > 1099511627776n) return fail("size_limit");
      parent(a);
      await effect();
      stages.set(k, { ...a, state: "staging", data: Buffer.alloc(0), expires: now + 60000, last: null });
      return { status: "accepted", resourceId: a.transferId };
    }
    if (name.startsWith("uploads.")) {
      const s = stage(a, scope);
      if (name === "uploads.abort") { await effect(); s.state = "aborted"; s.data = Buffer.alloc(0); return { status: "accepted" }; }
      if (s.state !== "staging") return fail("conflict");
      if (name === "uploads.chunk") {
        const data = Buffer.from(a.data, "base64"), identity = JSON.stringify([a.offset, a.data.length, a.sha256]);
        if (digest(data) !== a.sha256) return fail("integrity_mismatch");
        if (s.last === identity) return status(s);
        if (BigInt(a.offset) !== BigInt(s.data.length)) return fail("offset_conflict");
        if (BigInt(s.data.length + data.length) > BigInt(s.size)) return fail("size_limit");
        await effect(); s.data = Buffer.concat([s.data, data]); s.last = identity; s.expires = now + 60000;
        return status(s);
      }
      if (String(s.data.length) !== s.size || digest(s.data) !== s.sha256) return fail("integrity_mismatch");
      a = s;
      name = s.disposition === "create" ? "files.create" : "files.replace";
    }
    const k = key(a.rootId, a.path), old = entries.get(k);
    if (a.path?.[0] === "ambiguous") { await effect(); counters.effects++; throw Error("unknown dispatch detail"); }
    if (a.path?.[0] === "throttled") return fail("rate_limited", { retryAfterMs: 2345 });
    if (name === "entries.rename") {
      const source = entries.get(key(a.rootId, a.source));
      if (!source) return fail("not_found");
      if (entries.has(key(a.rootId, a.destination))) return fail("conflict");
      parent({ ...a, path: a.destination });
      if (a.destination.length > a.source.length && a.source.every((p: string, i: number) => p === a.destination[i])) return fail("conflict");
      await effect();
      for (const [k, e] of [...entries]) {
        const [root, path] = JSON.parse(k);
        if (root === a.rootId && path.length >= a.source.length && a.source.every((p: string, i: number) => p === path[i])) {
          entries.delete(k); entries.set(key(root, [...a.destination, ...path.slice(a.source.length)]), e);
        }
      }
    } else if (name.endsWith(".delete")) {
      if (!old) return fail("not_found");
      if ((name.startsWith("directories") ? "directory" : "file") !== old.kind) return fail("conflict");
      if (old.kind === "directory" && [...entries.keys()].some(k => { const [r, p] = JSON.parse(k); return r === a.rootId && p.length > a.path.length && a.path.every((v: string, i: number) => p[i] === v); })) return fail("directory_not_empty");
      await effect(); entries.delete(k);
    } else {
      parent(a);
      if (name.endsWith(".create") && old) return fail("conflict");
      if (name.startsWith("files") && old?.kind === "directory") return fail("conflict");
      let data = typeof a.data === "string" ? Buffer.from(a.data, "base64") : a.data;
      if (name === "files.append" || name === "files.writeAt") {
        if (!old) return fail("not_found");
        const offset = name === "files.append" ? BigInt(old.data.length) : BigInt(a.offset);
        if (offset > BigInt(old.data.length)) return fail("invalid_range");
        const next = Buffer.alloc(Math.max(old.data.length, Number(offset) + data.length)); old.data.copy(next); data.copy(next, Number(offset)); data = next;
      }
      await effect(); entries.set(k, { kind: name.startsWith("directories") ? "directory" : "file", data: data ?? Buffer.alloc(0), version: (old?.version ?? 0) + 1 });
      if (a.transferId) a.state = "committed";
    }
    counters.effects++;
    return { status: "accepted", resourceId: a.transferId ?? JSON.stringify(a.path ?? a.destination) };
  }
  let pending = Promise.resolve();
  const definition: ContractDefinition = { version: 1, available: () => supported, operations: Object.fromEntries(all.map(operation => [operation, {
    category: "filesystem" as const, readOnly: /\.(list|get)$/.test(operation), ...schemas[operation],
    authorize(a: any, ctx: any) {
      if (operation === "filesystem.roots.list") return;
      const root = roots.find(r => r.rootId === a.rootId);
      if (!root) return fail("not_found");
      if (!root.operations.includes(operation)) return fail(root.mode === "read-only" ? "read_only" : "operation_not_supported");
      if (["filesystem.uploads.get", "filesystem.uploads.chunk"].includes(operation)) stage(a, ctx.callerScope);
    },
    invoke(a, ctx) {
      const task = pending.then(() => invoke(operation.slice(11), a, ctx));
      pending = task.then(() => {}, () => {});
      return task;
    },
  }])) };
  return { definition, roots, entries, stages, counters, advance(ms: number) { now += ms; }, beforeEffect(fn?: () => void | Promise<void>) { beforeEffect = fn; } };
}
