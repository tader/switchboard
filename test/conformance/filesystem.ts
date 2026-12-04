import assert from "node:assert/strict";
import { createHash } from "node:crypto";
/** Reuse against any provider's normal authenticated discovery/call routes. Use disposable roots.
 * The driver returns HTTP status and parsed JSON. Core/adapter-specific assertions belong outside it. */
export interface FilesystemDriver {
  describe(): Promise<{ status: number; data: any }>;
  call(operation: string, args: Record<string, unknown>, key?: string): Promise<{ status: number; data: any }>;
}
export const FILESYSTEM_VECTORS_REVISION = 1;
export const FILESYSTEM_SCHEMA_SHA256 = "5284ff82df26ce54baaee2cdfb35ab6d95b756fede6255be354202cc5d96b84a";
export async function filesystemConformance(driver: FilesystemDriver, prefix: string) {
  let sequence = 0;
  const call = (name: string, args: Record<string, unknown> = {}, key?: string) => driver.call("filesystem." + name, args, key ?? `${prefix}-${++sequence}`);
  const ok = async (name: string, args: Record<string, unknown> = {}, key?: string) => {
    const r = await call(name, args, key); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data;
  };
  const rejected = async (name: string, args: Record<string, unknown>, status: number, code: string, key?: string) => {
    const r = await call(name, args, key); assert.equal(r.status, status, JSON.stringify(r.data)); assert.equal(r.data.error.code, code);
  };
  const description = await driver.describe(); assert.equal(description.status, 200);
  assert.deepEqual(description.data.filesystem, { version: 1, revision: 1 });
  const roots = (await ok("roots.list")).items;
  const rw = roots.find((r: any) => r.mode === "read-write"), ro = roots.find((r: any) => r.mode === "read-only");
  assert.ok(rw); assert.ok(ro);
  const has = (n: string) => rw.operations.includes("filesystem." + n);
  const loc = (path: string[], rootId = rw.rootId) => ({ rootId, path });
  const data = (text: string) => Buffer.from(text).toString("base64");
  const path = [prefix + " % café.md"], a = loc(path);
  const read = async (a: any) => Buffer.from((await ok("content.get", a)).data, "base64").toString();
  await ok("files.create", { ...a, data: data("abcdef") });
  const entry = await ok("entries.get", a); assert.equal(entry.size, "6"); assert.deepEqual(entry.path, path);
  assert.equal(await read(a), "abcdef");
  const range = await ok("content.get", { ...a, offset: "2", length: 3 }); assert.equal(Buffer.from(range.data, "base64").toString(), "cde"); assert.equal(range.eof, false);
  assert.equal((await ok("content.get", { ...a, offset: "6", length: 1 })).byteCount, 0);
  await rejected("content.get", { ...a, offset: "7", length: 1 }, 416, "invalid_range");
  const collisionKey = prefix + "-collision";
  await rejected("files.create", { ...a, data: data("abcdef") }, 409, "conflict", collisionKey);
  await ok("files.delete", a);
  await rejected("files.create", { ...a, data: data("abcdef") }, 409, "conflict", collisionKey);
  await ok("files.replace", { ...a, data: data("abcdef") });
  if (has("files.writeAt")) { await ok("files.writeAt", { ...a, offset: "2", data: data("XY") }); assert.equal(await read(a), "abXYef"); await rejected("files.writeAt", { ...a, offset: "7", data: data("x") }, 416, "invalid_range"); }
  if (has("files.append")) { const before = await read(a); await ok("files.append", { ...a, data: data("!") }); assert.equal(await read(a), before + "!"); }
  if (rw.capabilities.versionPinnedReads) await rejected("content.get", { ...a, offset: "0", length: 1, version: "obsolete" }, 409, "stale_version");
  const listed = await ok("entries.list", { ...loc([]), limit: 1 }); assert.equal(listed.coverage.complete, true);
  if (listed.nextCursor) { const next = await ok("entries.list", { ...loc([]), limit: 1, cursor: listed.nextCursor }); assert.notDeepEqual(next.items[0].path, listed.items[0].path); await rejected("entries.list", { ...loc([], ro.rootId), cursor: listed.nextCursor }, 409, "stale_cursor"); }
  if (has("directories.create")) {
    const dir = [prefix + "-dir"]; await ok("directories.create", loc(dir));
    await ok("files.create", { ...loc([...dir, "inside"]), data: "" });
    await rejected("directories.delete", loc(dir), 409, "directory_not_empty");
    if (rw.capabilities.renameKinds.includes("directory")) { const destination = [prefix + "-moved"]; await ok("entries.rename", { rootId: rw.rootId, source: dir, destination }); dir[0] = destination[0]; }
    await ok("files.delete", loc([...dir, "inside"])); await ok("directories.delete", loc(dir));
  }
  if (rw.capabilities.renameKinds.includes("file")) {
    await rejected("entries.rename", { rootId: rw.rootId, source: path, destination: ["seed.txt"] }, 409, "conflict");
    const destination = [prefix + "-renamed"]; await ok("entries.rename", { rootId: rw.rootId, source: path, destination }); path[0] = destination[0];
  }
  // Every mutation and upload status is denied on the read-only root.
  const writeArgs: Record<string, any> = {
    "files.create": { path: ["denied"], data: "" }, "files.replace": { path: ["seed.txt"], data: "" }, "files.delete": { path: ["seed.txt"] },
    "files.append": { path: ["seed.txt"], data: "" }, "files.writeAt": { path: ["seed.txt"], offset: "0", data: "" },
    "directories.create": { path: ["denied"] }, "directories.delete": { path: ["denied"] }, "entries.rename": { source: ["seed.txt"], destination: ["denied"] },
    "uploads.begin": { path: ["denied"], transferId: "denied", size: "0", disposition: "create", sha256: createHash("sha256").digest("hex") },
    "uploads.chunk": { transferId: "denied", offset: "0", data: "", sha256: createHash("sha256").digest("hex") },
    "uploads.get": { transferId: "denied" }, "uploads.commit": { transferId: "denied" }, "uploads.abort": { transferId: "denied" },
  };
  for (const [name, args] of Object.entries(writeArgs)) if (description.data.operations.some((o: any) => o.name === "filesystem." + name)) await rejected(name, { rootId: ro.rootId, ...args }, 403, "read_only");
  assert.equal(await read(loc(["seed.txt"], ro.rootId)), "abcdef");
  // Staging stays invisible; latest identical chunk replay acknowledges without duplication.
  const payload = Buffer.from("resumed transfer"), sha = createHash("sha256").update(payload).digest("hex"), transferId = prefix + "-upload";
  const target = loc([prefix + "-upload.bin"]), upload = { rootId: rw.rootId, transferId };
  await ok("uploads.begin", { ...target, transferId, disposition: "create", size: String(payload.length), sha256: sha });
  await rejected("entries.get", target, 404, "not_found");
  const chunk = { ...upload, offset: "0", data: payload.toString("base64"), sha256: sha };
  assert.equal((await ok("uploads.chunk", chunk)).nextOffset, String(payload.length));
  assert.equal((await ok("uploads.chunk", chunk)).nextOffset, String(payload.length));
  assert.equal((await ok("uploads.get", upload)).nextOffset, String(payload.length));
  await rejected("uploads.chunk", { ...chunk, offset: "1" }, 409, "offset_conflict");
  const commitKey = prefix + "-commit";
  await ok("uploads.commit", upload, commitKey); assert.equal(await read(target), payload.toString());
  await ok("files.replace", { ...target, data: data("later edit") });
  await ok("uploads.commit", upload, commitKey); assert.equal(await read(target), "later edit");
  await ok("files.delete", target); await ok("files.delete", loc(path));
  return { rootCount: roots.length, operationCount: description.data.operations.length };
}
