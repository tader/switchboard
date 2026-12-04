import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Ajv } from "ajv";
import { createHash } from "node:crypto";
import { filesystemOperations, filesystemEnvelope, filesystemValue, FILESYSTEM_DATA_BYTES } from "../server/contracts/filesystem-schema.ts";
import { CONTRACT_OPERATIONS, validateDefinition } from "../server/contracts/model.ts";
import { filesystemProvider, FIXTURE_SCHEMA_REVISION, digest } from "./support/filesystem-provider.ts";
import { filesystemConformance, FILESYSTEM_VECTORS_REVISION, FILESYSTEM_SCHEMA_SHA256 } from "./conformance/filesystem.ts";
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "filesystem-contract-"));
process.env.SWITCHBOARD_DATA_DIR = scratch;
const database = await import("../server/db.ts"); database.initDb();
const { db, run } = database;
const { initKey, encrypt } = await import("../server/crypto.ts"); initKey();
const { createUser, createToken } = await import("../server/users.ts");
const { plugins } = await import("../server/plugins/manager.ts");
const { contracts } = await import("../server/contracts/routes.ts");
const user = createUser("fixture", "admin");
after(() => { db.close(); fs.rmSync(scratch, { recursive: true, force: true }); });
function fixture(id: string, restricted = false) {
  const provider = filesystemProvider(filesystemOperations, restricted);
  plugins.services.set(id, { pluginId: id, service: { id, name: id, authMethods: [{ id: "fixture", name: "Fixture", authorize: async () => {} } as any], contracts: provider.definition } });
  run("INSERT INTO connections(id,user_id,service_id,method_id,name,config_enc,credentials_enc,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)", id, user.id, id, "fixture", id, encrypt({}), encrypt({}), "ok", Date.now(), Date.now());
  const token = createToken(user.id, id, [id]);
  function driver(secret = token.secret) {
    async function request(url: string, body?: any) {
      const r = await contracts.request("http://localhost" + url, { method: body === undefined ? "GET" : "POST", headers: { authorization: "Bearer " + secret, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: r.status, data: await r.json() as any };
    }
    return { describe: () => request(`/connections/${id}/contracts/v1`), call: (operation: string, args: Record<string, unknown>, key?: string) => request(`/connections/${id}/contracts/v1/call`, { operation, arguments: args, ...(key === undefined ? {} : { idempotencyKey: key }) }), request };
  }
  return { provider, token, driver: driver(), other: driver(createToken(user.id, id + "-other", [id]).secret), receiptCount: () => Number((db.prepare("SELECT count(*) AS n FROM contract_receipts WHERE connection=?").get(id) as any).n) };
}
test("filesystem schema registry, vector revision and side-effect classification agree", () => {
  assert.deepEqual(Object.keys(filesystemOperations), [...CONTRACT_OPERATIONS.filesystem]);
  assert.equal(FIXTURE_SCHEMA_REVISION, FILESYSTEM_VECTORS_REVISION);
  assert.equal(createHash("sha256").update(fs.readFileSync(new URL("../server/contracts/filesystem-v1.json", import.meta.url))).digest("hex"), FILESYSTEM_SCHEMA_SHA256);
  const f = filesystemProvider(filesystemOperations);
  validateDefinition(f.definition);
  const chunk = f.definition.operations["filesystem.uploads.chunk"];
  assert.equal(chunk.readOnly, false);
  chunk.readOnly = true; assert.throws(() => validateDefinition(f.definition), /classification/);
  chunk.readOnly = false; chunk.authorize = undefined; assert.throws(() => validateDefinition(f.definition), /Invalid/);
});
test("canonical paths, decimal ranges, strict base64 and independent envelope bounds", () => {
  const ajv = new Ajv({ strict: false });
  const schema = filesystemOperations["filesystem.content.get"].inputSchema;
  for (const segment of ["", ".", "..", "a/b", "a\\b", "C:", "a\0b", "//host", "\\\\?\\device", "a:b"]) assert.equal(ajv.validate(schema, { rootId: "rw", path: [segment] }), false, segment);
  assert.equal(ajv.validate(schema, { rootId: "rw", path: [".% café"] }), true);
  for (const offset of [1, "-1", "01", "1.1", "100000000000000000000"]) assert.equal(ajv.validate(schema, { rootId: "rw", path: ["file"], offset, length: 1 }), false);
  assert.equal(ajv.validate(schema, { rootId: "rw", path: [], offset: "5368709120", length: 1 }), true);
  assert.equal(ajv.validate(schema, { rootId: "rw", path: [], offset: "0" }), false);
  assert.throws(() => filesystemValue("filesystem.files.create", { data: "AB==" }), /invalid_contract_arguments/);
  assert.throws(() => filesystemValue("filesystem.entries.get", { path: ["\ud800"] }), /invalid_contract_arguments/);
  const maximum = { operation: "filesystem.uploads.chunk", arguments: { rootId: "r".repeat(128), transferId: "t".repeat(128), offset: "5368709120", data: Buffer.alloc(FILESYSTEM_DATA_BYTES).toString("base64"), sha256: "a".repeat(64) } };
  filesystemEnvelope(maximum); filesystemEnvelope({ status: 200, result: { ...maximum.arguments, byteCount: FILESYSTEM_DATA_BYTES } }, true);
  assert.throws(() => filesystemEnvelope({ data: "x".repeat(1024 * 1024) }), /body_too_large/);
  assert.throws(() => filesystemEnvelope({ data: "x".repeat(1024 * 1024) }, true), /invalid_contract_response/);
});
for (const restricted of [false, true]) test(`reusable filesystem conformance: ${restricted ? "restricted" : "full"} synthetic provider`, async () => {
  const f = fixture(restricted ? "restricted" : "full", restricted);
  const result = await filesystemConformance(f.driver, "check"); assert.equal(result.rootCount, 2);
});
test("caller scoped receipts and uploads cannot be borrowed by another token or connection", async () => {
  const f = fixture("scopes"), args = { rootId: "rw", path: ["owned"], data: "" };
  assert.equal((await f.driver.call("filesystem.files.create", args, "same")).status, 200);
  assert.equal((await f.other.call("filesystem.files.create", { ...args, path: ["other"] }, "same")).status, 200);
  const upload = { rootId: "rw", transferId: "owned" };
  assert.equal((await f.driver.call("filesystem.uploads.begin", { ...upload, path: ["transfer"], disposition: "create", size: "0", sha256: digest(Buffer.alloc(0)) }, "begin")).status, 200);
  assert.equal((await f.other.call("filesystem.uploads.get", upload)).status, 404);
  const otherConnection = fixture("different");
  assert.equal((await otherConnection.driver.call("filesystem.files.create", args, "same")).status, 200);
  assert.equal((await f.driver.request("/connections/different/contracts/v1")).status, 403);
  const discovery = await f.driver.request("/contracts/v1/connections?category=filesystem"); assert.deepEqual(discovery.data.connections.map((c: any) => c.id), ["scopes"]);
});
test("replay rechecks root mode and token grant, including revocation before effect", async () => {
  const f = fixture("revocation"), args = { rootId: "rw", path: ["one"], data: "" };
  assert.equal((await f.driver.call("filesystem.files.create", args, "one")).status, 200);
  f.provider.roots[0].operations = f.provider.roots[1].operations; f.provider.roots[0].mode = "read-only";
  assert.equal((await f.driver.call("filesystem.files.create", args, "one")).status, 403);
  f.provider.roots[0].operations = Object.keys(filesystemOperations); f.provider.roots[0].mode = "read-write";
  f.provider.beforeEffect(() => { run("DELETE FROM api_tokens WHERE id=?", f.token.token.id); });
  assert.equal((await f.driver.call("filesystem.files.create", { ...args, path: ["blocked"] }, "blocked")).status, 403);
  assert.equal(f.provider.entries.has(JSON.stringify(["rw", ["blocked"]])), false);
  assert.equal((await f.driver.call("filesystem.files.create", args, "one")).status, 401);
});
test("definitive errors replay HTTP status and bounded retry metadata; unknown dispatch remains uncertain", async () => {
  const f = fixture("failures"), args = { rootId: "rw", path: ["throttled"], data: "" };
  for (let i = 0; i < 2; i++) { const r = await f.driver.call("filesystem.files.create", args, "rate"); assert.equal(r.status, 429); assert.deepEqual(r.data, { error: { code: "rate_limited", retryAfterMs: 2345 } }); }
  assert.equal(f.provider.counters.calls.get("files.create"), 1);
  for (let i = 0; i < 2; i++) { const r = await f.driver.call("filesystem.files.create", { ...args, path: ["ambiguous"] }, "unknown"); assert.equal(r.status, 202); assert.deepEqual(r.data, { status: "uncertain" }); }
  assert.equal(f.provider.counters.effects, 1);
  assert.equal((await f.driver.call("filesystem.files.create", { ...args, path: ["changed"] }, "unknown")).status, 409);
});
test("chunks replay without durable intents; begin/commit/abort keep ordinary publication receipts", async () => {
  const f = fixture("transfers"), data = Buffer.alloc(524288, 7), upload = { rootId: "rw", transferId: "transfer" };
  await f.driver.call("filesystem.uploads.begin", { ...upload, path: ["result"], disposition: "create", size: String(data.length * 2), sha256: digest(Buffer.concat([data, data])) }, "begin");
  const count = f.receiptCount();
  const chunk = { ...upload, offset: "0", data: data.toString("base64"), sha256: digest(data) };
  assert.equal((await f.driver.call("filesystem.uploads.chunk", chunk)).status, 200);
  assert.equal((await f.driver.call("filesystem.uploads.chunk", chunk)).status, 200);
  assert.equal(f.receiptCount(), count);
  assert.equal((await f.driver.call("filesystem.uploads.chunk", { ...chunk, offset: String(data.length) })).status, 200);
  assert.equal((await f.driver.call("filesystem.uploads.commit", upload, "commit")).status, 200);
  assert.equal(f.receiptCount(), count + 1);
  const whole = await f.driver.call("filesystem.content.get", { rootId: "rw", path: ["result"] }); assert.equal(whole.status, 413); assert.equal(whole.data.error.size, "1048576");
  const other = { ...upload, transferId: "abort" };
  await f.driver.call("filesystem.uploads.begin", { ...other, path: ["aborted"], disposition: "replace", size: "1", sha256: digest(Buffer.from("x")) }, "begin-abort");
  assert.equal((await f.driver.call("filesystem.uploads.commit", other, "incomplete")).status, 422);
  assert.equal((await f.driver.call("filesystem.uploads.chunk", { ...other, offset: "0", data: "eA==", sha256: "0".repeat(64) })).status, 422);
  assert.equal((await f.driver.call("filesystem.uploads.abort", other, "abort")).status, 200);
  assert.equal(f.receiptCount(), count + 4);
  const expired = { ...upload, transferId: "expired" };
  await f.driver.call("filesystem.uploads.begin", { ...expired, path: ["expired"], disposition: "replace", size: "0", sha256: digest(Buffer.alloc(0)) }, "begin-expire");
  f.provider.advance(60001); assert.equal((await f.driver.call("filesystem.uploads.get", expired)).status, 410);
  assert.equal((await f.driver.call("filesystem.uploads.commit", upload, "commit")).status, 200);
  f.provider.stages.clear();
  assert.equal((await f.driver.call("filesystem.uploads.commit", upload, "commit")).status, 200);
  assert.equal((await f.driver.call("filesystem.uploads.abort", other, "abort")).status, 200);
});
test("provider constraints, malformed output, independent response envelope and sanitization", async () => {
  const f = fixture("validation"), op = f.provider.definition.operations["filesystem.entries.list"];
  op.inputConstraints = () => ({ properties: { limit: { maximum: 1 } } });
  assert.equal((await f.driver.call("filesystem.entries.list", { rootId: "rw", path: [], limit: 2 })).status, 400);
  op.invoke = async () => ({ items: Array.from({ length: 100 }, (_, i) => ({ path: Array(128).fill("n".repeat(255)), name: "n" + i, kind: "file", size: "1", modifiedAt: null, id: "x".repeat(1024) })), coverage: { complete: true } });
  assert.equal((await f.driver.call("filesystem.entries.list", { rootId: "rw", path: [] })).status, 502);
  op.invoke = async () => ({ items: [{ path: ["bad"], name: "bad", kind: "file", modifiedAt: null }], coverage: { complete: true } });
  assert.equal((await f.driver.call("filesystem.entries.list", { rootId: "rw", path: [] })).status, 502);
  op.invoke = async () => { throw Error("sensitive local pathname"); };
  const r = await f.driver.call("filesystem.entries.list", { rootId: "rw", path: [] }); assert.equal(r.status, 503); assert.equal(JSON.stringify(r.data).includes("sensitive"), false);
});

test("range responses must fill the requested range unless they reach EOF", async () => {
  const f = fixture("range-responses"), op = f.provider.definition.operations["filesystem.content.get"];
  const request = { rootId: "rw", path: ["seed.txt"], offset: "0", length: 10 };
  const response = (offset: string, text: string, eof: boolean) => ({
    offset, data: Buffer.from(text).toString("base64"), byteCount: Buffer.byteLength(text), size: "20", eof,
  });
  for (const [offset, text, eof] of [["0", "0123456789", false], ["18", "89", true], ["20", "", true]] as const) {
    op.invoke = async () => response(offset, text, eof);
    assert.equal((await f.driver.call("filesystem.content.get", { ...request, offset })).status, 200);
  }
  for (const text of ["0", ""]) {
    op.invoke = async () => response("0", text, false);
    const r = await f.driver.call("filesystem.content.get", request);
    assert.equal(r.status, 502);
    assert.deepEqual(r.data, { error: { code: "contract_failed" } });
  }
});

test("directory responses contain only literal UTF-8 immediate children of the requested path", async () => {
  const f = fixture("directory-responses"), op = f.provider.definition.operations["filesystem.entries.list"];
  const request = { rootId: "rw", path: ["parent"] };
  const item = (path: string[], name = path.at(-1)!) => ({ path, name, kind: "file", size: "1", modifiedAt: null });
  const list = (entry: ReturnType<typeof item>) => ({ items: [entry], coverage: { complete: true } });
  for (const name of [".% café.md", "astral-\u{1f4c4}.md"]) {
    op.invoke = async () => list(item(["parent", name]));
    assert.equal((await f.driver.call("filesystem.entries.list", request)).status, 200);
  }
  for (const entry of [
    item(["parent", "nested", "grandchild"]),
    item(["elsewhere", "child"]),
    item(["parent"]),
    item(["parent", "\ud800"]),
    item(["parent", "child"], "\udfff"),
    item(["parent", "child"], "different"),
    item(["parent", ".."]),
  ]) {
    op.invoke = async () => list(entry);
    const r = await f.driver.call("filesystem.entries.list", request);
    assert.equal(r.status, 502);
    assert.deepEqual(r.data, { error: { code: "contract_failed" } });
  }
  op.invoke = async () => list(item(["nested", "grandchild"]));
  assert.equal((await f.driver.call("filesystem.entries.list", { ...request, path: [] })).status, 502);
});

test("lost chunk reply resolves via offset status, with concurrent duplicates serialized", async () => {
  const f = fixture("lost-reply"), bytes = Buffer.from("one chunk"), upload = { rootId: "rw", transferId: "lost" };
  await f.driver.call("filesystem.uploads.begin", { ...upload, path: ["target"], disposition: "create", size: String(bytes.length), sha256: digest(bytes) }, "begin");
  const op = f.provider.definition.operations["filesystem.uploads.chunk"], invoke = op.invoke;
  let lost = false;
  op.invoke = async (args, ctx) => { const result = await invoke(args, ctx); if (!lost) { lost = true; throw Error("reply lost after staging"); } return result; };
  const chunk = { ...upload, offset: "0", data: bytes.toString("base64"), sha256: digest(bytes) };
  assert.equal((await f.driver.call("filesystem.uploads.chunk", chunk)).status, 202);
  assert.equal((await f.driver.call("filesystem.uploads.get", upload)).data.nextOffset, String(bytes.length));
  const results = await Promise.all([f.driver.call("filesystem.uploads.chunk", chunk), f.driver.call("filesystem.uploads.chunk", chunk)]);
  assert.ok(results.every(r => r.status === 200 && r.data.nextOffset === String(bytes.length)));
  assert.equal(f.receiptCount(), 1);
  assert.equal((await f.driver.call("filesystem.uploads.commit", upload, "commit")).status, 200);
});

test("large transfer totals stay decimal without allocating the object", async () => {
  const f = fixture("large-total"), upload = { rootId: "rw", transferId: "large" };
  assert.equal((await f.driver.call("filesystem.uploads.begin", { ...upload, path: ["large.bin"], disposition: "create", size: "5368709120", sha256: "0".repeat(64) }, "large")).status, 200);
  assert.equal((await f.driver.call("filesystem.uploads.get", upload)).data.nextOffset, "0");
  assert.equal((await f.driver.call("filesystem.uploads.abort", upload, "abort")).status, 200);
});

test("post-effect policy changes cannot become definitive rejection receipts", async () => {
  const f = fixture("after-effect"), op = f.provider.definition.operations["filesystem.files.create"], invoke = op.invoke;
  op.invoke = async (args, ctx) => {
    const result = await invoke(args, ctx);
    f.provider.roots[0].mode = "read-only";
    f.provider.roots[0].operations = f.provider.roots[1].operations;
    return result;
  };
  const args = { rootId: "rw", path: ["effect"], data: "" };
  assert.equal((await f.driver.call("filesystem.files.create", args, "effect")).status, 202);
  f.provider.roots[0].mode = "read-write"; f.provider.roots[0].operations = Object.keys(filesystemOperations);
  assert.equal((await f.driver.call("filesystem.files.create", args, "effect")).status, 202);
  assert.equal(f.provider.counters.effects, 1);
});
