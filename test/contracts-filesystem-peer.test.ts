import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { WebSocket } from "ws";
import { filesystemConformance } from "./conformance/filesystem.ts";
import { digest } from "./support/filesystem-provider.ts";
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "filesystem-peers-")), children: ChildProcess[] = [];
after(async () => {
  await Promise.all(children.map(child => new Promise<void>(resolve => { if (child.exitCode !== null) return resolve(); child.once("exit", () => resolve()); child.kill(); })));
  fs.rmSync(scratch, { recursive: true, force: true });
});
async function until(fn: () => any | Promise<any>, description = "condition") {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw Error("Timed out: " + description);
}
async function freePort() {
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}
async function launch(name: string, enabled = true) {
  const dir = path.join(scratch, name);
  fs.mkdirSync(path.join(dir, "plugins"), { recursive: true });
  const pluginDir = path.join(dir, "plugins/filesystem-test");
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.copyFileSync(path.join(import.meta.dirname, "support/filesystem-provider.ts"), path.join(pluginDir, "provider.ts"));
  fs.copyFileSync(path.join(import.meta.dirname, "../server/contracts/filesystem-v1.json"), path.join(pluginDir, "filesystem-v1.json"));
  fs.writeFileSync(path.join(pluginDir, "plugin.json"), JSON.stringify({ id: "filesystem-test", name: "Filesystem fixture", version: "1.0.0" }));
  fs.writeFileSync(path.join(pluginDir, "index.ts"), `
    import { filesystemProvider } from './provider.ts';
    import spec from './filesystem-v1.json' with { type: 'json' };
    const schemas = Object.fromEntries(Object.entries(spec.operations).map(([name, op]) => [name, { inputSchema: { ...op.input, definitions: spec.definitions }, outputSchema: { ...op.output, definitions: spec.definitions } }]));
    export default function () { const provider = filesystemProvider(schemas); return { services: [{ id: 'filesystem-test', name: 'Filesystem fixture', authMethods: [{ id: 'fixture', name: 'Fixture', connect: async () => ({ credentials: {}, account: { id: 'fixture', label: 'Fixture' } }), authorize: async () => {} }], contracts: provider.definition }] }; }
  `);
  const port = await freePort(),
    url = "http://127.0.0.1:" + port;
  let output = "",
    cookie = "";
  const child = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "server/main.ts"],
    {
      cwd: path.resolve(import.meta.dirname, ".."),
      env: {
        ...process.env,
        SWITCHBOARD_DATA_DIR: dir,
        SWITCHBOARD_PORT: String(port),
        SWITCHBOARD_HOST: "127.0.0.1",
        SWITCHBOARD_PUBLIC_URL: url,
        SWITCHBOARD_WATCH_PLUGINS: "false",
        SWITCHBOARD_SHARED_CONTRACTS: enabled ? "1" : "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  children.push(child);
  child.stdout!.on("data", (b) => (output += b));
  child.stderr!.on("data", (b) => (output += b));
  await until(() => output.includes("Switchboard listening"), "launch " + name);
  const request = async (
    method: string,
    route: string,
    body?: unknown,
    token?: string,
  ) => {
    const response = await fetch(url + route, {
      method,
      headers: {
        "content-type": "application/json",
        "sec-fetch-site": "same-origin",
        ...(token ? { authorization: "Bearer " + token } : { cookie }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.headers.get("set-cookie"))
      cookie = response.headers.get("set-cookie")!.split(";")[0];
    return { status: response.status, data: (await response.json()) as any };
  };
  const invite = output.match(/\/invite#(\S+)/)?.[1];
  assert.ok(invite, output);
  assert.equal(
    (
      await request("POST", "/api/auth/invite", {
        token: invite,
        password: "fixture-password",
      })
    ).status,
    200,
  );
  const user = (await request("GET", "/api/me")).data;
  return {
    dir,
    url,
    request,
    user,
    child,
    get cookie() {
      return cookie;
    },
    get output() {
      return output;
    },
  };
}
async function pair(receiver: any, sender: any) {
  const incoming = await receiver.request("POST", "/api/admin/peers", {
    name: "From " + sender.user.id,
    ownerUserId: receiver.user.id,
  });
  assert.equal(incoming.status, 201);
  const outgoing = await sender.request("POST", "/api/admin/peers", {
    direction: "outgoing",
    name: "To " + receiver.user.id,
    url: receiver.url,
    token: incoming.data.token,
    ownerUserId: sender.user.id,
  });
  assert.equal(outgoing.status, 201);
  await until(async () =>
    (await receiver.request("GET", "/api/admin/peers")).data.some(
      (p: any) => p.id === incoming.data.peer.id && p.online,
    ),
  );
  return { incoming: incoming.data.peer.id, outgoing: outgoing.data.peer.id };
}
function sql(instance: any, fn: (db: DatabaseSync) => any) {
  const db = new DatabaseSync(path.join(instance.dir, "switchboard.db"));
  db.exec("PRAGMA busy_timeout=5000");
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
function receipts(instance: any) { return sql(instance, db => Number((db.prepare("SELECT count(*) AS n FROM contract_receipts").get() as any).n)); }
test("filesystem conformance, authorization and receipts traverse two real peers", { timeout: 60000 }, async () => {
  const origin = await launch("origin"), middle = await launch("middle"), gateway = await launch("gateway");
  const first = await pair(middle, origin), second = await pair(gateway, middle);
  const connected = await origin.request("POST", "/api/connections", { service: "filesystem-test", method: "fixture", name: "storage" });
  assert.equal(connected.status, 200, JSON.stringify(connected.data));
  const originId = connected.data.connection.id;
  const share = (node: any, id: string, peerIds: string[]) => node.request("PUT", `/api/connections/${id}/shares`, { peerIds });
  let mid: any, local: any;
  // Unshared connection never appears in the peer's catalog.
  assert.equal((await middle.request("GET", "/api/connections")).data.some((c: any) => c.name === "storage"), false);
  await share(origin, originId, [first.outgoing]);
  await until(async () => { mid = (await middle.request("GET", "/api/connections")).data.find((c: any) => c.name === "storage"); return mid; });
  await share(middle, mid.id, [second.outgoing]);
  await until(async () => { local = (await gateway.request("GET", "/api/connections")).data.find((c: any) => c.name === "storage"); return local; });
  const tokenResult = await gateway.request("POST", "/api/tokens", { name: "storage-client", connectionIds: [local.id] });
  assert.equal(tokenResult.status, 201, JSON.stringify(tokenResult.data));
  const token = tokenResult.data.secret, base = `/api/connections/${local.id}/contracts/v1`;
  const driver = { describe: () => gateway.request("GET", base, undefined, token), call: (operation: string, args: Record<string, unknown>, idempotencyKey?: string) => gateway.request("POST", base + "/call", { operation, arguments: args, ...(idempotencyKey ? { idempotencyKey } : {}) }, token) };
  await filesystemConformance(driver, "peer");
  assert.deepEqual((await driver.describe()).data.changes, { native: false, reconciliation: false });
  const subscriptions = "/api/contracts/v1/subscriptions";
  const sub = await gateway.request("POST", subscriptions, { connections: [local.id] }, token);
  assert.equal(sub.status, 201);
  const subscription = subscriptions + "/" + sub.data.id;
  assert.equal((await gateway.request("POST", subscription + "/activity", { active: true }, token)).status, 200);
  await until(async () =>
    (await gateway.request("GET", subscription + "/status", undefined, token)).data.sources?.[0]?.native.status === "unsupported",
    "filesystem relay reports unsupported before opening an upstream subscription",
  );
  for (const node of [middle, origin])
    assert.equal(sql(node, db => (db.prepare("SELECT count(*) AS n FROM contract_subscriptions").get() as any).n), 0);
  assert.equal((await gateway.request("DELETE", subscription, undefined, token)).status, 200);

  for (let i = 0; i < 2; i++) {
    const r = await driver.call("filesystem.files.create", { rootId: "rw", path: ["throttled"], data: "" }, "throttled"); assert.equal(r.status, 429, JSON.stringify(r.data)); assert.equal(r.data.error.retryAfterMs, 2345);
  }
  for (let i = 0; i < 2; i++) assert.equal((await driver.call("filesystem.files.create", { rootId: "rw", path: ["ambiguous"], data: "" }, "ambiguous")).status, 202);
  const upload = { rootId: "rw", transferId: "reconnect" }, data = Buffer.alloc(524288, 9), destination = { rootId: "rw", path: ["reconnect.bin"] };
  assert.equal((await driver.call("filesystem.uploads.begin", { ...destination, ...upload, size: String(data.length * 2), sha256: digest(Buffer.concat([data, data])), disposition: "create" }, "begin-reconnect")).status, 200);
  const counts = [origin, middle, gateway].map(receipts);
  const chunk = { ...upload, offset: "0", data: data.toString("base64"), sha256: digest(data) };
  assert.equal((await driver.call("filesystem.uploads.chunk", chunk)).status, 200);
  // Close the live peer socket through a reversible disable/enable, then resume with the same client.
  assert.equal((await gateway.request("PATCH", `/api/admin/peers/${second.incoming}`, { disabled: true })).status, 200);
  assert.equal((await gateway.request("PATCH", `/api/admin/peers/${second.incoming}`, { disabled: false })).status, 200);
  await until(async () => (await gateway.request("GET", "/api/admin/peers")).data.some((p: any) => p.id === second.incoming && p.online));
  const resumed = await driver.call("filesystem.uploads.get", upload); assert.equal(resumed.status, 200, JSON.stringify(resumed.data)); assert.equal(resumed.data.nextOffset, String(data.length));
  assert.equal((await driver.call("filesystem.uploads.chunk", chunk)).status, 200);
  assert.equal((await driver.call("filesystem.uploads.chunk", { ...chunk, offset: String(data.length) })).status, 200);
  assert.deepEqual([origin, middle, gateway].map(receipts), counts, "no hop stores chunk receipts");
  assert.equal((await driver.call("filesystem.uploads.commit", upload, "commit-reconnect")).status, 200);
  assert.deepEqual([origin, middle, gateway].map(receipts), counts.map(n => n + 1));
  const read = await driver.call("filesystem.content.get", { ...destination, offset: "524288", length: 524288 }); assert.equal(read.status, 200); assert.equal(digest(Buffer.from(read.data.data, "base64")), digest(data));
  const tokenTwo = (await gateway.request("POST", "/api/tokens", { name: "other-client", connectionIds: [local.id] })).data.secret;
  assert.equal((await gateway.request("POST", base + "/call", { operation: "filesystem.uploads.get", arguments: upload }, tokenTwo)).status, 404);
  // Revoking only the origin grant must deny replay of a receipt already cached at the gateway.
  const body = { rootId: "rw", path: ["revoked"], data: "" };
  assert.equal((await driver.call("filesystem.files.create", body, "revoke")).status, 200);
  await share(origin, originId, []);
  const denied = await driver.call("filesystem.files.create", body, "revoke");
  assert.ok([403, 404, 499].includes(denied.status), JSON.stringify(denied));
  await until(async () => [403, 404].includes((await driver.call("filesystem.files.create", body, "revoke")).status), "revoked origin grant denies cached receipt");
  assert.ok([403, 404].includes((await driver.call("filesystem.files.create", body, "revoke")).status));
  await gateway.request("DELETE", `/api/tokens/${tokenResult.data.token.id}`);
  assert.equal((await driver.call("filesystem.roots.list", {})).status, 401);
  // File bytes and call arguments never enter durable metadata receipts.
  for (const node of [origin, middle, gateway]) {
    const recorded = sql(node, db => JSON.stringify(db.prepare("SELECT * FROM contract_receipts").all()));
    assert.equal(recorded.includes(data.toString("base64")), false);
    assert.equal(recorded.includes('"arguments"'), false);
  }
});
test("a contracts.v1 peer without filesystem negotiation gets a stable upgrade error", { timeout: 30000 }, async () => {
  const server = await launch("compatibility");
  const incoming = await server.request("POST", "/api/admin/peers", { name: "Legacy contract core", ownerUserId: server.user.id });
  assert.equal(incoming.status, 201);
  const socket = new WebSocket(server.url.replace("http:", "ws:") + "/api/peers/connect", { headers: { authorization: "Bearer " + incoming.data.token, "x-switchboard-peer-protocol": "3" } });
  const messages: any[] = [];
  socket.on("message", raw => messages.push(JSON.parse(String(raw))));
  try {
    await until(() => messages.some(m => m.type === "welcome"));
    socket.send(JSON.stringify({ protocol: 3, type: "catalog", version: "1", catalog: { instanceId: "legacy-fixture", connections: [{ id: "old-storage", name: "legacy-storage", serviceId: "fixture", serviceName: "Fixture", kind: "http", hasContracts: true, hasOpenapi: false, status: "ok", route: ["legacy-fixture"] }], features: ["contracts.v1"] } }));
    await until(() => messages.some(m => m.type === "catalog.accepted"));
    socket.send(JSON.stringify({ protocol: 3, type: "request", requestId: "old-filesystem", userId: "fixture", operation: "contracts", route: ["legacy-fixture"], deadline: Date.now() + 10000, payload: { connection: "not-shared", action: "call", input: { operation: "filesystem.uploads.chunk", arguments: {} } } }));
    await until(() => messages.some(m => m.requestId === "old-filesystem"));
    const r = messages.find(m => m.requestId === "old-filesystem"); assert.equal(r.status, 501); assert.equal(r.error, "contract_peer_upgrade_required");
    let local: any;
    await until(async () => { local = (await server.request("GET", "/api/connections")).data.find((c: any) => c.name === "legacy-storage"); return local; });
    const outbound = await server.request("POST", `/api/connections/${local.id}/contracts/v1/call`, { operation: "filesystem.roots.list", arguments: {} });
    assert.equal(outbound.status, 501); assert.equal(outbound.data.error.code, "contract_peer_upgrade_required");
  } finally { socket.terminate(); }
});
