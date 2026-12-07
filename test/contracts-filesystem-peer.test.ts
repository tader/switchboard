import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { WebSocket } from "ws";
import { filesystemConformance } from "./conformance/filesystem.ts";
import { contractDescriptor } from "../server/contracts/registry.ts";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { canonical } from "../server/contracts/store.ts";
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
const currentSource = path.resolve(import.meta.dirname, "..");
const preloaderSource = process.env.SWITCHBOARD_PRELOADER_SOURCE;

async function launch(name: string, enabled = true, source = currentSource) {
  const dir = path.join(scratch, name);
  fs.mkdirSync(path.join(dir, "plugins"), { recursive: true });
  const pluginDir = path.join(dir, "plugins/filesystem-test");
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.copyFileSync(path.join(import.meta.dirname, "support/filesystem-provider.ts"), path.join(pluginDir, "provider.ts"));
  fs.copyFileSync(path.join(import.meta.dirname, "../server/contracts/filesystem-v1.json"), path.join(pluginDir, "filesystem-v1.json"));
  fs.writeFileSync(path.join(pluginDir, "plugin.json"), JSON.stringify({ id: "filesystem-test", name: "Filesystem fixture", version: "1.0.0", ...(name === "managed-owner" ? { retirementMustSucceed: true } : {}) }));
  fs.writeFileSync(path.join(pluginDir, "index.ts"), String.raw`
    import fs from 'node:fs';
    import path from 'node:path';
    import { filesystemProvider } from './provider.ts';
    import spec from './filesystem-v1.json' with { type: 'json' };
    const schemas = Object.fromEntries(Object.entries(spec.operations).map(([name, op]) => [name, { inputSchema: { ...op.input, definitions: spec.definitions }, outputSchema: { ...op.output, definitions: spec.definitions } }]));
    export default function () {
      const provider = filesystemProvider(schemas);
      const roots = provider.definition.operations['filesystem.roots.list'];
      const list = roots.invoke;
      roots.invoke = async (args, ctx) => {
        if (ctx.connection.name === 'held-transfer') {
          const dir = process.env.SWITCHBOARD_DATA_DIR;
          fs.writeFileSync(path.join(dir, 'catalogue-read-started'), '');
          while (!fs.existsSync(path.join(dir, 'catalogue-read-release'))) {
            if (ctx.signal.aborted) throw Error('Fixture transfer cancelled');
            await new Promise(resolve => setTimeout(resolve, 10));
          }
        }
        const result = await list(args, ctx);
        if (!ctx.connection.managedFolder) return result;
        const root = result.items.find(item => item.rootId === 'rw');
        return { ...result, items: [{ ...root, rootId: ctx.connection.managedFolder.rootId }] };
      };
      const commit = provider.definition.operations['filesystem.uploads.commit'];
      const invoke = commit.invoke;
      const count = effect => fs.appendFileSync(path.join(process.env.SWITCHBOARD_DATA_DIR, 'fixture-effects'), effect + '\n');
      commit.invoke = async (...args) => {
        const result = await invoke(...args);
        if (result.status === 'accepted') count('file');
        return result;
      };
      const authMethods = [{ id: 'fixture', name: 'Fixture', folderDataPlane: process.env.SWITCHBOARD_TEST_MANAGED_FOLDERS === '1', connect: async () => ({ credentials: {}, account: { id: 'fixture', label: 'Fixture' } }), authorize: async () => {} }];
      const emailOperation = 'email.messages.send';
      const email = { version: 1, available: () => [emailOperation], operations: {
        [emailOperation]: { category: 'email', readOnly: false, inputSchema: {}, outputSchema: {},
          async invoke(args, ctx) {
            await ctx.checkAccess?.();
            count('email');
            if (args.subject === 'Lost provider reply') throw Error('Fixture lost provider response');
            return { status: 'accepted', resourceId: 'message' };
          },
        },
      } };
      return { dispose() {}, services: [
        { id: 'filesystem-test', name: 'Filesystem fixture', authMethods, contracts: provider.definition },
        { id: 'email-counting-test', name: 'Email fixture', authMethods, contracts: email },
      ] };
    }

  `);
  const port = await freePort(),
    url = "http://127.0.0.1:" + port;
  let output = "",
    cookie = "";
  let child: ChildProcess;
  const start = async (cwd: string) => {
    output = "";
    child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "server/main.ts"],
      {
        cwd,
        env: {
          ...process.env,
          SWITCHBOARD_DATA_DIR: dir,
          SWITCHBOARD_PORT: String(port),
          SWITCHBOARD_HOST: "127.0.0.1",
          SWITCHBOARD_PUBLIC_URL: url,
          SWITCHBOARD_WATCH_PLUGINS: "false",
          SWITCHBOARD_SHARED_CONTRACTS: enabled ? "1" : "0",
          SWITCHBOARD_TEST_MANAGED_FOLDERS: name === "managed-owner" ? "1" : "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    children.push(child);
    child.stdout!.on("data", (b) => (output += b));
    child.stderr!.on("data", (b) => (output += b));
    await until(() => output.includes("Switchboard listening"), "launch " + name);
  };
  const stop = async () => {
    if (child.exitCode !== null) return;
    await new Promise<void>(resolve => {
      child.once("exit", () => resolve());
      child.kill();
    });
  };
  await start(source);
  const fetchRequest = async (
    method: string,
    route: string,
    body?: unknown,
    token?: string,
    dropReply = false,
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
    if (dropReply) {
      await response.body?.cancel();
      return;
    }
    return { status: response.status, data: (await response.json()) as any };
  };
  const request = async (method: string, route: string, body?: unknown, token?: string) =>
    (await fetchRequest(method, route, body, token))!;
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
    get child() { return child; },
    stop,
    restart: () => start(currentSource),
    dropReply: (route: string, body: unknown, token?: string) => fetchRequest("POST", route, body, token, true),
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
  const contract = contractDescriptor("filesystem")!.selector;
  const exact = (node: any, id: string, operation: string, args: unknown, key?: string, selector = contract) =>
    node.request("POST", `/api/connections/${id}/contracts/v1/call`, { operation, arguments: args, idempotencyKey: key, contract: selector });
  for (const [node, id] of [[origin, originId], [middle, mid.id], [gateway, local.id]]) {
    const view = await node.request("GET", `/api/connections/${id}/contracts/v1`);
    assert.deepEqual(view.data.operations.find((op: any) => op.name === "filesystem.roots.list").contract, contract);
    assert.equal((await exact(node, id, "filesystem.roots.list", {})).status, 200);
  }
  const routeCounts = [origin, middle, gateway].map(receipts);
  const target = { rootId: "rw", path: ["qualified-replay"], data: "" };
  const mismatch = await exact(gateway, local.id, "filesystem.files.create", target, "qualified-replay", { ...contract, digest: "0".repeat(64) });
  assert.equal(mismatch.data.error.code, "contract_mismatch");
  assert.deepEqual(mismatch.data.error.requiredContract, contract);
  assert.deepEqual([origin, middle, gateway].map(receipts), routeCounts);
  const unqualified = await gateway.request("POST", base + "/call", {
    operation: "filesystem.files.create", arguments: target, idempotencyKey: "qualified-replay",
  });
  assert.equal(unqualified.status, 200);
  assert.deepEqual(await exact(gateway, local.id, "filesystem.files.create", target, "qualified-replay"), unqualified);
  const conflict = await exact(gateway, local.id, "filesystem.files.create", { ...target, path: ["other"] }, "qualified-replay");
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.error.code, "idempotency_conflict");
  assert.deepEqual([origin, middle, gateway].map(receipts), routeCounts.map(count => count + 1));
  // Emulate an unannotated pre-loader row without changing its stored key or outcome.
  sql(gateway, db => db.prepare("DELETE FROM contract_receipt_bindings WHERE rowid = (SELECT max(rowid) FROM contract_receipt_bindings)").run());
  assert.deepEqual(await exact(gateway, local.id, "filesystem.files.create", target, "qualified-replay"),
    { status: 202, data: { status: "uncertain" } });
  assert.deepEqual([origin, middle, gateway].map(receipts), routeCounts.map(count => count + 1));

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
  const busy = await origin.request("POST", "/api/admin/plugins/filesystem-test/reload");
  assert.equal(busy.status, 409);
  assert.equal(busy.data.code, "contract_binding_busy");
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
  await gateway.dropReply(base + "/call", {
    operation: "filesystem.uploads.commit", arguments: upload, idempotencyKey: "commit-reconnect",
  }, token);
  assert.deepEqual([origin, middle, gateway].map(receipts), counts.map(n => n + 1));
  const effects = fs.readFileSync(path.join(origin.dir, "fixture-effects"), "utf8");
  assert.equal((await driver.call("filesystem.uploads.commit", upload, "commit-reconnect")).status, 200);
  assert.equal(fs.readFileSync(path.join(origin.dir, "fixture-effects"), "utf8"), effects);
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
test("a managed label stays private through live peers while an unrelated filesystem operation completes", { timeout: 30000 }, async () => {
  const origin = await launch("label-origin"), middle = await launch("label-middle"), gateway = await launch("label-gateway");
  const first = await pair(middle, origin), second = await pair(gateway, middle);
  const connect = (name: string) => origin.request("POST", "/api/connections", { service: "filesystem-test", method: "fixture", name });
  const changing = (await connect("label-target")).data.connection.id;
  const transferring = (await connect("held-transfer")).data.connection.id;
  sql(origin, db => db.prepare(
    "INSERT INTO folder_connection_settings(connection_id,revision,allow_write,display_label) VALUES(?,?,0,?)",
  ).run(changing, "fixture-revision", "Project files"));
  for (const id of [changing, transferring]) {
    assert.equal((await origin.request("PUT", `/api/connections/${id}/shares`, { peerIds: [first.outgoing] })).status, 200);
  }
  let imports: any[] = [];
  await until(async () => {
    imports = (await middle.request("GET", "/api/connections")).data.filter((c: any) => c.peer?.id === first.incoming);
    return imports.length === 2;
  });
  for (const connection of imports) {
    assert.equal((await middle.request("PUT", `/api/connections/${connection.id}/shares`, { peerIds: [second.outgoing] })).status, 200);
  }
  let remote: any;
  await until(async () => {
    remote = (await gateway.request("GET", "/api/connections")).data.find((c: any) => c.name === "held-transfer");
    return !!remote && (await gateway.request("GET", "/api/connections")).data.some(
      (c: any) => c.name === "Local folder" && c.peer?.connectionName === "Local folder",
    );
  });
  const pending = gateway.request("POST", `/api/connections/${remote.id}/contracts/v1/call`, {
    operation: "filesystem.roots.list", arguments: {},
  });
  try {
    await until(() => fs.existsSync(path.join(origin.dir, "catalogue-read-started")), "held filesystem operation");
    sql(origin, db => db.prepare("UPDATE folder_connection_settings SET display_label = ? WHERE connection_id = ?")
      .run("Updated project files", changing));
    assert.equal((await origin.request("PATCH", `/api/connections/${changing}`, { name: "updated-target" })).status, 200);
    for (const recipient of [middle, gateway]) {
      const shown = (await recipient.request("GET", "/api/connections")).data;
      assert.ok(shown.some((c: any) => c.name === "Local folder" && !c.displayLabel));
      assert.ok(shown.every((c: any) => c.displayLabel !== "Updated project files" && c.displayLabel !== "Project files"));
    }
  } finally { fs.writeFileSync(path.join(origin.dir, "catalogue-read-release"), ""); }
  const result = await pending;
  assert.equal(result.status, 200, JSON.stringify(result.data));
});

test("received managed metadata and reads require a live owner grant and a token ceiling", { timeout: 30000 }, async () => {
  const owner = await launch("managed-owner"), recipient = await launch("managed-recipient");
  const link = await pair(recipient, owner);
  const created = await owner.request("POST", "/api/connections", { service: "filesystem-test", method: "fixture", name: "private-binding" });
  assert.equal(created.status, 200);
  const id = created.data.connection.id;
  sql(owner, db => db.prepare(`INSERT INTO folder_connection_settings(connection_id,revision,allow_write,display_label,provider_id,root_id,peer_write_history)
    VALUES(?,'fixture',1,'Project files','filesystem-test','managed-root',0)`).run(id));
  assert.equal((await owner.request("PUT", `/api/connections/${id}/shares`, { peerIds: [link.outgoing] })).status, 200);
  const ownerGrant = (mode: string | null) => owner.request("PUT", `/api/connections/${id}/folder-peer-grants/${link.outgoing}`, { mode });
  assert.equal((await ownerGrant("read-only")).status, 200);
  let received: any;
  await until(async () => {
    received = (await recipient.request("GET", "/api/connections")).data.find((item: any) => item.displayLabel === "Project files");
    return !!received;
  }, "browser receives the approved label");
  const endpoint = `/api/connections/${received.id}`;
  const createdToken = await recipient.request("POST", "/api/tokens", { name: "Recipient automation", connectionIds: [received.id] });
  const token = createdToken.data.secret;
  const tokenId = createdToken.data.token.id;
  const getAsToken = () => recipient.request("GET", endpoint, undefined, token);
  const roots = (secret?: string) => recipient.request("POST", endpoint + "/contracts/v1/call",
    { operation: "filesystem.roots.list", arguments: {} }, secret);
  assert.equal((await getAsToken()).data.name, "Local folder");
  assert.equal((await getAsToken()).data.peer.connectionName, "Local folder");
  assert.equal((await recipient.request("GET", "/api/connections", undefined, token)).data[0].displayLabel, undefined);
  assert.equal((await roots(token)).status, 403);
  assert.equal((await roots()).data.items[0].name, "Project files");
  const tokenGrant = () => recipient.request("PUT", endpoint + "/folder-received-token-grants/" + tokenId, { mode: "read-only" });
  assert.equal((await tokenGrant()).status, 200);
  assert.equal((await roots(token)).data.items[0].mode, "read-only");
  assert.equal((await getAsToken()).data.displayLabel, "Project files");

  const third = await launch("managed-third");
  const second = await pair(third, recipient);
  assert.equal((await recipient.request("PUT", endpoint + "/shares", { peerIds: [second.outgoing] })).status, 200);
  let forwarded: any;
  await until(async () => {
    forwarded = (await third.request("GET", "/api/connections")).data.find((item: any) => item.peer?.id === second.incoming);
    return !!forwarded;
  }, "downstream handle arrives without a grant");
  assert.equal(forwarded.displayLabel, undefined);
  const thirdEndpoint = `/api/connections/${forwarded.id}`;
  const thirdRoots = () => third.request("POST", thirdEndpoint + "/contracts/v1/call", { operation: "filesystem.roots.list", arguments: {} });
  assert.notEqual((await thirdRoots()).status, 200);
  const relayGrant = () => recipient.request("PUT", endpoint + "/folder-peer-grants/" + second.outgoing, { mode: "read-only" });
  assert.equal((await relayGrant()).status, 200);
  await until(async () => (await third.request("GET", thirdEndpoint)).data.displayLabel === "Project files", "explicit downstream grant arrives");
  assert.equal((await thirdRoots()).data.items[0].mode, "read-only");
  const receiptCounts = [owner, recipient, third].map(receipts);
  assert.notEqual((await third.request("POST", thirdEndpoint + "/contracts/v1/call", {
    operation: "filesystem.files.create", arguments: { rootId: "managed-root", path: ["denied.txt"], data: "" },
    idempotencyKey: "denied-relay-write",
  })).status, 200);
  assert.deepEqual([owner, recipient, third].map(receipts), receiptCounts);
  assert.equal(sql(owner, db => db.prepare("SELECT COUNT(*) n FROM folder_publication_admissions").get()?.n), 0);

  assert.equal((await recipient.request("PUT", endpoint + "/folder-peer-grants/" + second.outgoing, { mode: null })).status, 200);
  assert.notEqual((await thirdRoots()).status, 200);
  assert.equal((await roots(token)).status, 200);
  assert.equal((await relayGrant()).status, 200);
  await until(async () => (await thirdRoots()).status === 200, "restored downstream approval arrives");

  // Bypass the catalog notification to exercise the still-open, stale catalog.
  sql(owner, db => db.prepare("DELETE FROM folder_root_peer_grants WHERE connection_id = ? AND peer_id = ?").run(id, link.outgoing));
  const staleBrowser = (await recipient.request("GET", endpoint)).data;
  assert.equal(staleBrowser.peer.online, true);
  assert.equal(staleBrowser.displayLabel, undefined);
  assert.equal((await getAsToken()).data.displayLabel, undefined);
  assert.equal((await third.request("GET", thirdEndpoint)).data.displayLabel, undefined);
  assert.notEqual((await thirdRoots()).status, 200);
  const adminToken = (await recipient.request("POST", "/api/tokens", { name: "Diagnostic admin" })).data.secret;
  const assertDiagnosticNeutral = async () => {
    const diagnostic = await recipient.request("GET", "/api/admin/peers/" + link.incoming, undefined, adminToken);
    assert.equal(diagnostic.status, 200);
    assert.equal(diagnostic.data.connections[0].name, "Local folder");
    assert.equal(diagnostic.data.connections[0].displayLabel, undefined);
  };
  await assertDiagnosticNeutral();

  await owner.stop();
  await until(async () => (await recipient.request("GET", endpoint)).data.displayLabel === undefined, "offline label withheld");
  assert.equal((await getAsToken()).data.displayLabel, undefined);
  await assertDiagnosticNeutral();
  await owner.restart();
  await until(async () => (await recipient.request("GET", endpoint)).data.peer.online, "owner reconnected");
  assert.equal((await recipient.request("GET", endpoint)).data.displayLabel, undefined);
  assert.equal((await ownerGrant("read-only")).status, 200);
  await until(async () => (await recipient.request("GET", endpoint)).data.displayLabel === "Project files", "new owner grant arrives");
  assert.equal((await getAsToken()).data.displayLabel, undefined);
  assert.equal((await roots(token)).status, 403);
  assert.notEqual((await thirdRoots()).status, 200);
  assert.equal((await tokenGrant()).status, 200);
  assert.equal((await roots(token)).status, 200);
  assert.equal((await relayGrant()).status, 200);
  await until(async () => (await thirdRoots()).status === 200, "new downstream approval arrives");
});

test("a held metadata lookup cannot return a label from a withdrawn token ceiling", { timeout: 20000 }, async () => {
  const recipient = await launch("metadata-revoke");
  const incoming = await recipient.request("POST", "/api/admin/peers", {
    name: "Metadata fixture", ownerUserId: recipient.user.id,
  });
  const socket = new WebSocket(recipient.url.replace("http:", "ws:") + "/api/peers/connect", {
    headers: { authorization: "Bearer " + incoming.data.token, "x-switchboard-peer-protocol": "3" },
  });
  const revision = "a".repeat(64);
  const messages: any[] = [];
  socket.on("message", raw => messages.push(JSON.parse(String(raw))));
  const send = (payload: unknown) => socket.send(JSON.stringify({ protocol: 3, ...(payload as object) }));
  const reply = (message: any) => send({ type: "result", requestId: message.requestId, result: { revision, label: "Approved files" } });
  try {
    await until(() => messages.some(m => m.type === "welcome"));
    send({ type: "catalog", version: "1", catalog: {
      instanceId: "metadata-owner", features: ["contracts.v1", "contracts.bindings.v1", "contracts.filesystem.v1", "contracts.filesystem.owner-grants.v1"],
      connections: ["first", "second"].map(id => ({
        id, serviceId: "fixture", serviceName: "Local folders", name: "Local folder", kind: "http",
        hasContracts: true, ownerFolderGrant: true, ownerFolderRevision: revision, status: "ok", route: ["metadata-owner"],
      })),
    } });
    await until(() => messages.some(m => m.type === "catalog.accepted"));
    // Materialize the local handles directly so the test can control every metadata reply.
    const allHandles = recipient.request("GET", "/api/connections");
    await until(() => messages.filter(m => m.type === "request").length === 2);
    for (const message of messages.filter(m => m.type === "request")) reply(message);
    const views = (await allHandles).data;
    const ids: { id: string; remote_connection_id: string }[] = sql(recipient, db =>
      db.prepare("SELECT id,remote_connection_id FROM connections WHERE peer_id = ?").all(incoming.data.peer.id));
    assert.equal(views.length, 2);
    const token = (await recipient.request("POST", "/api/tokens", { name: "Recipient", connectionIds: ids.map(row => row.id) })).data;
    const grant = (id: unknown, mode: string | null) => recipient.request("PUT", `/api/connections/${id}/folder-received-token-grants/${token.token.id}`, { mode });
    for (const row of ids) assert.equal((await grant(row.id, "read-only")).status, 200);
    messages.length = 0;
    const list = recipient.request("GET", "/api/connections", undefined, token.secret);
    await until(() => messages.filter(m => m.type === "request").length === 2);
    const first = messages.find(m => m.payload?.connection === "first");
    const second = messages.find(m => m.payload?.connection === "second");
    reply(first);
    // A later probe on the same socket establishes that core processed the first reply.
    const firstId = ids.find(row => row.remote_connection_id === "first")!.id;
    const probe = recipient.request("GET", `/api/connections/${firstId}`, undefined, token.secret);
    await until(() => messages.some(m => m.payload?.connection === "first" && m.requestId !== first.requestId));
    reply(messages.find(m => m.payload?.connection === "first" && m.requestId !== first.requestId));
    assert.equal((await probe).data.displayLabel, "Approved files");
    assert.equal((await grant(firstId, null)).status, 200);
    reply(second);
    const result = await list;
    assert.equal(result.data.find((item: any) => item.id === firstId).displayLabel, undefined);
    assert.equal(result.data.find((item: any) => item.id !== firstId).displayLabel, "Approved files");

    const ordinary = await recipient.request("POST", "/api/connections", { service: "filesystem-test", method: "fixture", name: "ordinary" });
    assert.equal(ordinary.status, 200);
    const secondId = ids.find(row => row.remote_connection_id === "second")!.id;
    const initialScope = [firstId, secondId, ordinary.data.connection.id];
    for (const [kind, detail] of [["narrow", false], ["narrow", true], ["revoke", false], ["revoke", true]] as const) {
      const currentToken = (await recipient.request("POST", "/api/tokens", {
        name: kind + (detail ? "-detail" : "-list"), connectionIds: initialScope,
      })).data;
      for (const id of [firstId, secondId]) {
        assert.equal((await recipient.request("PUT", `/api/connections/${id}/folder-received-token-grants/${currentToken.token.id}`,
          { mode: "read-only" })).status, 200);
      }
      messages.length = 0;
      const path = detail ? `/api/connections/${firstId}` : "/api/connections";
      const pendingResponse = recipient.request("GET", path, undefined, currentToken.secret);
      await until(() => messages.filter(m => m.type === "request").length === (detail ? 1 : 2));
      const tokenPath = `/api/tokens/${currentToken.token.id}`;
      const changed = kind === "revoke" ? await recipient.request("DELETE", tokenPath)
        : await recipient.request("PATCH", tokenPath, { connectionIds: [secondId] });
      assert.equal(changed.status, 200);
      for (const message of messages.filter(m => m.type === "request")) reply(message);
      const response = await pendingResponse;
      if (kind === "revoke") assert.equal(response.status, 401);
      else if (detail) assert.equal(response.status, 403);
      else {
        assert.equal(response.status, 200);
        assert.deepEqual(response.data.map((item: any) => item.id), [secondId]);
      }
    }
  } finally { socket.close(); }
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
    for (const action of ["describe", "authorize", "call"]) {
      const requestId = "ambiguous-" + action;
      socket.send(JSON.stringify({ protocol: 3, type: "request", requestId, userId: "fixture", operation: "contracts",
        route: ["legacy-fixture"], deadline: Date.now() + 10000, payload: { connection: "not-shared",
          action, operation: "filesystem.roots.list", input: { operation: "email.mailboxes.list" } } }));
      await until(() => messages.some(m => m.requestId === requestId));
      assert.equal(messages.find(m => m.requestId === requestId).status, 400);
      assert.equal(messages.find(m => m.requestId === requestId).error, "invalid_request");
    }
    let local: any;
    await until(async () => { local = (await server.request("GET", "/api/connections")).data.find((c: any) => c.name === "legacy-storage"); return local; });
    const outbound = await server.request("POST", `/api/connections/${local.id}/contracts/v1/call`, { operation: "filesystem.roots.list", arguments: {} });
    assert.equal(outbound.status, 501); assert.equal(outbound.data.error.code, "contract_peer_upgrade_required");
  } finally { socket.terminate(); }
});

test("legacy compatibility is limited to a proved singleton and survives an upgraded prefix", { timeout: 30000 }, async () => {
  const edge = await launch("legacy-edge"), gateway = await launch("legacy-gateway");
  const link = await pair(gateway, edge);
  const incoming = await edge.request("POST", "/api/admin/peers", { name: "Legacy fixture", ownerUserId: edge.user.id });
  assert.equal(incoming.status, 201);
  const socket = new WebSocket(edge.url.replace("http:", "ws:") + "/api/peers/connect", {
    headers: { authorization: "Bearer " + incoming.data.token, "x-switchboard-peer-protocol": "3" },
  });
  const frames: any[] = [];
  const definition = contractDescriptor("filesystem")!;
  const operations = definition.operations.map(op => ({
    name: op.name, category: op.category, readOnly: op.effect === "read",
    inputSchema: op.inputSchema, outputSchema: op.outputSchema, inputConstraints: op.inputSchema,
  }));
  let providerDispatches = 0;
  let originAuthPaused = false;
  let providerIntents = 0;
  let mutationForwards = 0;
  let advertised: Record<string, unknown> = {};
  let changeRouteDuringDescribe = false;
  socket.on("message", raw => {
    const frame = JSON.parse(String(raw));
    frames.push(frame);
    if (frame.type !== "request") return;
    const { action, operation, input, connection } = frame.payload;
    let result: unknown;
    if (action === "describe") {
      if (changeRouteDuringDescribe) {
        changeRouteDuringDescribe = false;
        sendCatalog("2", [entry("singleton", ["changed-origin", remote]), ...entries.slice(1)]);
      }
      result = {
        version: 1, filesystem: { version: 1, revision: 1 }, changes: { native: false, reconciliation: false },
        operations: operations.filter(op => !operation || op.name === operation).map(op => ({ ...op, ...advertised })),
      };
    } else if (action === "authorize") {
      result = { authorized: true };
    } else if (action === "call") {
      if (connection !== "singleton") mutationForwards++;
      providerDispatches++;
      if (input?.idempotencyKey) providerIntents++;
      if (input?.idempotencyKey && originAuthPaused) {
        socket.send(JSON.stringify({ protocol: 3, type: "error", requestId: frame.requestId, status: 409, code: "authentication_required" }));
        return;
      }
      result = { status: 200, result: input?.idempotencyKey
        ? { status: "accepted", resourceId: "legacy-receipt" }
        : { items: [], coverage: { complete: true } } };
    }
    socket.send(JSON.stringify({ protocol: 3, type: "result", requestId: frame.requestId, result }));
  });
  const remote = "legacy-origin";
  const entry = (id: string, route: string[]) => ({
    id, name: id, serviceId: "fixture", serviceName: "Fixture", kind: "http", hasContracts: true,
    hasOpenapi: false, status: "ok", route,
  });
  const entries = [
    entry("singleton", [remote]), entry("relay-capable", ["capable-origin", remote]),
    entry("relay-incapable", ["incapable-origin", remote]),
  ];
  const sendCatalog = (version: string, connections = entries, extraFeatures: string[] = []) =>
    socket.send(JSON.stringify({ protocol: 3, type: "catalog", version, catalog: {
      instanceId: remote, connections, features: ["contracts.v1", "contracts.filesystem.v1", ...extraFeatures],
    } }));
  const find = async (server: any, name: string) => {
    let found: any;
    await until(async () => { found = (await server.request("GET", "/api/connections")).data.find((row: any) => row.name === name); return found; });
    return `/api/connections/${found.id}`;
  };
  try {
    await until(() => frames.some(frame => frame.type === "welcome"));
    sendCatalog("1");
    await until(() => frames.some(frame => frame.type === "catalog.accepted"));
    const connected = await edge.request("POST", "/api/connections", { service: "filesystem-test", method: "fixture", name: "local-origin" });
    assert.equal(connected.status, 200);
    const localOrigin = connected.data.connection.id;
    assert.equal((await edge.request("PUT", `/api/connections/${localOrigin}/shares`, { peerIds: [incoming.data.peer.id] })).status, 200);
    const fromLegacy = async (requestId: string, payload: any) => {
      socket.send(JSON.stringify({
        protocol: 3, type: "request", requestId, userId: "fixture", operation: "contracts",
        deadline: Date.now() + 10000, route: [remote], payload: { connection: localOrigin, ...payload },
      }));
      await until(() => frames.some(frame => frame.requestId === requestId));
      return frames.find(frame => frame.requestId === requestId);
    };
    const legacyDescribe = await fromLegacy("legacy-describe", { action: "describe", operation: "filesystem.roots.list" });
    assert.equal(legacyDescribe.result.operations[0].contract, undefined);
    const legacyCall = await fromLegacy("legacy-call", {
      action: "call", callerScope: "0".repeat(64), input: { operation: "filesystem.roots.list", arguments: {} },
    });
    assert.equal(legacyCall.result.status, 200);

    const singleton = await find(edge, "singleton");
    const relays = await Promise.all(["relay-capable", "relay-incapable"].map(name => find(edge, name)));
    for (const ref of [singleton, ...relays])
      assert.equal((await edge.request("PUT", ref + "/shares", { peerIds: [link.outgoing] })).status, 200);
    const gatewaySingleton = await find(gateway, "singleton");
    for (const [server, ref] of [[edge, singleton], [gateway, gatewaySingleton]] as const) {
      const view = await server.request("GET", ref + "/contracts/v1");
      assert.ok(view.data.operations.length);
      assert.ok(view.data.operations.every((op: any) => op.legacyOnly === true && op.contract === undefined));
      const call = (contract?: unknown) => server.request("POST", ref + "/contracts/v1/call", {
        operation: "filesystem.roots.list", arguments: {}, contract,
      });
      assert.equal((await call()).status, 200);
      assert.equal((await call(definition.selector)).data.error.code, "contract_peer_upgrade_required");
    }
    const dispatches = providerDispatches;
    for (const name of ["relay-capable", "relay-incapable"]) {
      const ref = await find(gateway, name);
      for (const contract of [undefined, definition.selector]) {
        const response = await gateway.request("POST", ref + "/contracts/v1/call", {
          operation: "filesystem.uploads.commit", arguments: { rootId: "rw", transferId: "fixture" },
          idempotencyKey: "must-not-reserve", contract,
        });
        assert.equal(response.status, 501);
        assert.equal(response.data.error.code, "contract_peer_upgrade_required");
      }
    }
    const discovery = await gateway.request("GET", "/api/contracts/v1/connections?category=filesystem");
    assert.deepEqual(discovery.data.connections.map((item: any) => item.name), ["singleton"]);
    assert.equal(mutationForwards, 0);
    assert.equal(providerDispatches, dispatches);
    assert.equal(providerIntents, 0);
    assert.deepEqual([edge, gateway].map(receipts), [0, 0]);
    assert.ok(frames.some(frame => frame.payload?.action === "describe" && frame.payload.operation === "filesystem.roots.list"));
    const mutation = {
      operation: "filesystem.uploads.commit", arguments: { rootId: "rw", transferId: "fixture" },
      idempotencyKey: "must-not-reserve",
    };
    changeRouteDuringDescribe = true;
    const stale = await edge.request("POST", singleton + "/contracts/v1/call", mutation);
    assert.ok([499, 501].includes(stale.status), JSON.stringify(stale));
    await until(() => frames.some(frame => frame.type === "catalog.accepted" && frame.version === "2"));
    assert.equal((await edge.request("POST", singleton + "/contracts/v1/call", mutation)).data.error.code, "contract_peer_upgrade_required");

    sendCatalog("3", entries, ["contracts.bindings.v1"]);
    await until(() => frames.some(frame => frame.type === "catalog.accepted" && frame.version === "3"));
    advertised = { bindingRevision: "1".repeat(64) };
    const exact = { ...mutation, contract: definition.selector };
    assert.deepEqual((await edge.request("GET", singleton + "/contracts/v1")).data.operations, []);
    assert.equal((await edge.request("POST", singleton + "/contracts/v1/call", exact)).data.error.code, "contract_missing");
    advertised.contract = { ...definition.selector, digest: "0".repeat(64) };
    assert.deepEqual((await edge.request("GET", singleton + "/contracts/v1")).data.operations, []);
    assert.equal((await edge.request("POST", singleton + "/contracts/v1/call", exact)).data.error.code, "contract_mismatch");
    assert.equal(providerDispatches, dispatches);
    assert.deepEqual([edge, gateway].map(receipts), [0, 0]);

    const replay = (key: string) => gateway.request("POST", gatewaySingleton + "/contracts/v1/call", {
      operation: "filesystem.uploads.commit", arguments: { rootId: "rw", transferId: "fixture" }, idempotencyKey: key,
    });
    advertised = {};
    sendCatalog("4", [{ ...entries[0], contractAuthRevision: "current-binding" } as typeof entries[number], ...entries.slice(1)]);
    await until(() => frames.some(frame => frame.type === "catalog.accepted" && frame.version === "4"));
    const knownBinding = await replay("legacy-known");
    assert.deepEqual(knownBinding, { status: 200, data: { status: "accepted", resourceId: "legacy-receipt" } });
    originAuthPaused = true;
    const beforeReplay = [providerDispatches, providerIntents];
    assert.deepEqual(await replay("legacy-known"), { status: 202, data: { status: "uncertain" } });
    assert.deepEqual([providerDispatches, providerIntents], beforeReplay);
    originAuthPaused = false;
    sendCatalog("5");
    await until(() => frames.some(frame => frame.type === "catalog.accepted" && frame.version === "5"));
    assert.deepEqual(await replay("legacy-known"), { status: 202, data: { status: "uncertain" } });
    assert.deepEqual([providerDispatches, providerIntents], beforeReplay);
    assert.deepEqual(await replay("legacy-missing"), knownBinding);
    assert.deepEqual(await replay("legacy-missing"), { status: 202, data: { status: "uncertain" } });
    for (const host of [edge, gateway]) {
      assert.equal(receipts(host), 2);
      assert.equal(sql(host, db => (db.prepare("SELECT count(*) AS n FROM contract_receipt_bindings").get() as any).n), 1);
      assert.equal(sql(host, db => (db.prepare("SELECT count(*) AS n FROM contract_receipts WHERE json_extract(result,'$.resourceId')='legacy-receipt'").get() as any).n), 2);
    }

    const replacement = new WebSocket(edge.url.replace("http:", "ws:") + "/api/peers/connect", {
      headers: { authorization: "Bearer " + incoming.data.token, "x-switchboard-peer-protocol": "3" },
    });
    try {
      const replacementFrames: any[] = [];
      replacement.on("message", raw => replacementFrames.push(JSON.parse(String(raw))));
      await until(() => replacementFrames.some(frame => frame.type === "welcome"));
      const previousSession = await edge.request("POST", singleton + "/contracts/v1/call", mutation);
      assert.equal(previousSession.status, 501);
      assert.equal(previousSession.data.error.code, "contract_peer_upgrade_required");
      assert.equal(replacementFrames.some(frame => frame.type === "request"), false);
      assert.deepEqual([edge, gateway].map(receipts), [2, 2]);
    } finally { replacement.terminate(); }
  } finally { socket.terminate(); }
});

test("real pre-loader receipts stay unchanged and never redispatch through upgrade and package rollback",
  { timeout: 90000, skip: !preloaderSource }, async () => {
    const origin = await launch("receipt-old-origin", true, preloaderSource);
    const gateway = await launch("receipt-old-gateway", true, preloaderSource);
    const link = await pair(gateway, origin);
    const connect = async (service: string, name: string) => {
      const result = await origin.request("POST", "/api/connections", { service, method: "fixture", name });
      assert.equal(result.status, 200, JSON.stringify(result.data));
      const id = result.data.connection.id;
      assert.equal((await origin.request("PUT", `/api/connections/${id}/shares`, { peerIds: [link.outgoing] })).status, 200);
      let remote: any;
      await until(async () => {
        remote = (await gateway.request("GET", "/api/connections")).data.find((item: any) => item.name === name);
        return remote;
      }, "legacy shared connection");
      return { direct: id as string, shared: remote.id as string };
    };
    const mail = await connect("email-counting-test", "legacy-mail");
    const storage = await connect("filesystem-test", "legacy-storage");
    const endpoint = (id: string) => `/api/connections/${id}/contracts/v1/call`;
    const replay: { node: typeof origin; id: string; input: Record<string, unknown>; selector: unknown }[] = [];
    for (const [node, direction] of [[origin, "direct"], [gateway, "shared"]] as const) {
      const email = {
        operation: "email.messages.send",
        arguments: { to: [{ address: "fixture@example.invalid" }], subject: "Fixture", text: "Body" },
        idempotencyKey: `legacy-mail-${direction}`,
      };
      await node.dropReply(endpoint(mail[direction]), email);
      replay.push({ node, id: mail[direction], input: email, selector: contractDescriptor("email")!.selector });

      const transfer = { rootId: "rw", transferId: `legacy-${direction}` };
      const target = { ...transfer, path: [`legacy-${direction}.txt`] };
      const data = Buffer.from("preserve the original effect");
      const begin = await node.request("POST", endpoint(storage[direction]), {
        operation: "filesystem.uploads.begin",
        arguments: { ...target, size: String(data.length), sha256: digest(data), disposition: "create" },
        idempotencyKey: `legacy-begin-${direction}`,
      });
      assert.equal(begin.status, 200, JSON.stringify(begin.data));
      assert.equal((await node.request("POST", endpoint(storage[direction]), {
        operation: "filesystem.uploads.chunk",
        arguments: { ...transfer, offset: "0", data: data.toString("base64"), sha256: digest(data) },
      })).status, 200);
      const commit = {
        operation: "filesystem.uploads.commit",
        arguments: transfer,
        idempotencyKey: `legacy-commit-${direction}`,
      };
      await node.dropReply(endpoint(storage[direction]), commit);
      replay.push({ node, id: storage[direction], input: commit, selector: contractDescriptor("filesystem")!.selector });
    }
    const lost = {
      operation: "email.messages.send",
      arguments: { to: [{ address: "fixture@example.invalid" }], subject: "Lost provider reply", text: "Body" },
      idempotencyKey: "legacy-email-uncertain",
    };
    await gateway.dropReply(endpoint(mail.shared), lost);
    replay.push({ node: gateway, id: mail.shared, input: lost, selector: contractDescriptor("email")!.selector });

    const effectFile = path.join(origin.dir, "fixture-effects");
    const effects = fs.readFileSync(effectFile, "utf8");
    assert.equal(effects, "email\nfile\nemail\nfile\nemail\n");
    const rows = (node: typeof origin) => sql(node, db => db.prepare(
      "SELECT connection,key,hash,result FROM contract_receipts ORDER BY connection,key",
    ).all());
    const snapshot = [rows(origin), rows(gateway)];
    assert.deepEqual(snapshot.map(items => items.length), [7, 4]);
    for (const items of snapshot) {
      const byStatus = (status: string) => items.filter((row: { result: string }) => JSON.parse(row.result).status === status);
      assert.equal(byStatus("uncertain").length, 1);
      assert.equal(byStatus("accepted").length, items.length - 1);
    }

    await Promise.all([origin.stop(), gateway.stop()]);
    await Promise.all([origin.restart(), gateway.restart()]);
    await until(async () => (await gateway.request("GET", "/api/admin/peers")).data.some(
      (peer: any) => peer.id === link.incoming && peer.online,
    ), "upgraded peer reconnect");
    const assertReplay = async () => {
      for (const { node, id, input, selector } of replay) {
        assert.deepEqual(await node.request("POST", endpoint(id), { ...input, contract: selector }),
          { status: 202, data: { status: "uncertain" } });
      }
      const original = replay[0];
      const conflict = await original.node.request("POST", endpoint(original.id), {
        ...original.input, contract: original.selector,
        arguments: { ...original.input.arguments as object, to: [{ address: "changed@example.invalid" }] },
      });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.data.error.code, "idempotency_conflict");
      assert.equal(fs.readFileSync(effectFile, "utf8"), effects);
      assert.deepEqual([rows(origin), rows(gateway)], snapshot);
    };
    for (const node of [origin, gateway]) {
      assert.equal(sql(node, db => db.prepare("SELECT count(*) AS n FROM contract_receipt_bindings").get()).n, 0);
      assert.equal(sql(node, db => db.prepare("SELECT generation FROM active_contract_generation").get()).generation, 0);
    }
    await assertReplay();

    // Provision two real, signed data generations while the gateway is stopped.
    // The test intentionally supplies no legacy receipt provenance.
    const pkg = "contract-filesystem-v2";
    const source = { type: "github", repo: "example/contracts", path: pkg };
    const key = generateKeyPairSync("ed25519");
    const publisher = { id: "switchboard", prefixes: ["filesystem"], key: key.publicKey.export({ type: "spki", format: "pem" }) };
    const hash = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
    const locks = [1, 2].map(revision => {
      const descriptorBytes = JSON.stringify({
        id: "filesystem", major: 2, revision, changeEvents: false,
        operations: [{ name: "filesystem.roots.list", category: "filesystem", effect: "read",
          policy: "standard-v1", inputSchema: { type: "object" }, outputSchema: { type: "object" } }],
      });
      const selector = { id: "filesystem", major: 2, revision, digest: hash(descriptorBytes) };
      const version = `2.0.${revision}`;
      const manifestBytes = JSON.stringify({
        kind: "contract", format: 1, id: pkg, name: pkg, version, publisher: publisher.id,
        contract: selector, descriptor: "descriptor.json", requiresFeatures: ["shared-contracts-v1"],
      });
      const pinned = { ...source, commit: String(revision).repeat(40) };
      const release = {
        publisher: publisher.id, packageId: pkg, version, repo: pinned.repo, commit: pinned.commit, path: pinned.path,
        manifestDigest: hash(manifestBytes), descriptorDigest: selector.digest,
      };
      return { selector, lock: { source: pinned, enabled: true, manifestBytes, descriptorBytes },
        signed: { release, signature: sign(null, Buffer.from(canonical(release)), key.privateKey).toString("base64") } };
    });
    for (const node of [origin, gateway]) fs.writeFileSync(path.join(node.dir, "contract-trust.json"), JSON.stringify({
      publishers: [publisher], releases: locks.map(lock => lock.signed),
    }));
    const storeOperation = (node: typeof origin, body: string) => {
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import { initDb } from './server/db.ts';
        import { activeGeneration, commitContracts, previousLocks } from './server/plugins/contract-packages.ts';
        initDb();
        ${body}
      `], { cwd: currentSource, env: { ...process.env, SWITCHBOARD_DATA_DIR: node.dir, SWITCHBOARD_SHARED_CONTRACTS: "1" }, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
    };
    await Promise.all([origin.stop(), gateway.stop()]);
    for (const node of [origin, gateway]) storeOperation(node, `
      for (const lock of ${JSON.stringify(locks.map(lock => lock.lock))})
        commitContracts(activeGeneration().generation, [lock], []);
    `);
    await Promise.all([origin.restart(), gateway.restart()]);
    await until(async () => (await gateway.request("GET", "/api/admin/peers")).data.some(
      (peer: any) => peer.id === link.incoming && peer.online,
    ), "package generation peer reconnect");
    await assertReplay();
    for (const [node, id] of [[origin, storage.direct], [gateway, storage.shared]] as const) {
      const wrongMajor = await node.request("POST", endpoint(id), {
        operation: "filesystem.roots.list", arguments: {}, contract: locks[1].selector,
      });
      assert.equal(wrongMajor.status, 409);
      assert.equal(wrongMajor.data.error.code, "contract_mismatch");
      const legacy = await node.request("POST", endpoint(id), { operation: "filesystem.roots.list", arguments: {} });
      assert.equal(legacy.status, 200);
    }

    await Promise.all([origin.stop(), gateway.stop()]);
    for (const node of [origin, gateway])
      storeOperation(node, `commitContracts(activeGeneration().generation, previousLocks(${JSON.stringify(pkg)}), []);`);
    await Promise.all([origin.restart(), gateway.restart()]);
    await until(async () => (await gateway.request("GET", "/api/admin/peers")).data.some(
      (peer: any) => peer.id === link.incoming && peer.online,
    ), "rollback peer reconnect");
    await assertReplay();
    assert.equal((await origin.request("PUT", `/api/connections/${storage.direct}/shares`, { peerIds: [] })).status, 200);
    const sharedCommit = replay.find(item => item.node === gateway && item.id === storage.shared)!;
    await until(async () => [403, 404].includes((await gateway.request("POST", endpoint(sharedCommit.id), {
      ...sharedCommit.input, contract: sharedCommit.selector,
    })).status), "revoked legacy receipt access");
    assert.deepEqual([rows(origin), rows(gateway)], snapshot);
    assert.equal(fs.readFileSync(effectFile, "utf8"), effects);
  });
