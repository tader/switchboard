import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { emailOperations } from "../server/contracts/email-schema.ts";
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "contract-api-"));
process.env.SWITCHBOARD_DATA_DIR = path.join(temp, "data");
process.env.SWITCHBOARD_ACTIVITY_PREVIEW_ROOT = path.join(temp, "outputs");
process.env.SWITCHBOARD_ACTIVITY_PREVIEW_RESTORE_SAFE = "1";
process.env.SWITCHBOARD_ACTIVITY_PREVIEW_INSTANCE = "contract-fixture";
process.env.SWITCHBOARD_ACTIVITY_PREVIEW_EPOCH = "contract-epoch";
fs.mkdirSync(process.env.SWITCHBOARD_DATA_DIR);
const database = await import("../server/db.ts");
database.initDb();
const { db, run } = database;
const { initKey, encrypt } = await import("../server/crypto.ts");
initKey();
const { createUser, createToken } = await import("../server/users.ts");
const { plugins } = await import("../server/plugins/manager.ts");
const { contracts } = await import("../server/contracts/routes.ts");
const output = await import("../server/activity-output.ts");
const { openPreviewStore } = await import("../shared/activity-preview-store.ts");
const { config } = await import("../server/config.ts");
const previewRoot = process.env.SWITCHBOARD_ACTIVITY_PREVIEW_ROOT;
openPreviewStore(previewRoot, [process.env.SWITCHBOARD_DATA_DIR], "contract-fixture");
config.previewStoreId = JSON.parse(fs.readFileSync(path.join(previewRoot, "store.json"), "utf8")).storeId;
output.initOutputStore();
const user = createUser("fixture", "admin"),
  other = createUser("other", "user");
let writes = 0,
  reads = 0;
plugins.services.set("fixture", {
  pluginId: "fixture",
  service: {
    id: "fixture",
    name: "Fixture",
    authMethods: [
      { id: "fixture", label: "Fixture", authorize: async () => {} } as any,
    ],
    contracts: {
      version: 1,
      available: () => ["messaging.messages.send", "messaging.messages.list"],
      collect: async () => {
        reads++;
        return {
          events: [
            {
              sourceId: String(reads),
              event: {
                category: "messaging",
                type: "invalidated",
                resourceType: "messages",
              },
            },
          ],
          checkpoint: String(reads),
        };
      },
      operations: {
        "messaging.messages.list": {
          category: "messaging",
          readOnly: true,
          inputSchema: { type: "object" },
          outputSchema: { type: "object" },
          invoke: async (input) => {
            if (input.conversationId === "rate-limited")
              throw Object.assign(Error("private upstream text"), {
                code: "rate_limited",
                retryAfterMs: 120000,
                status: 429,
              });
            if (input.conversationId === "denied")
              throw Object.assign(Error("Resource denied"), {
                code: "permission_denied",
                status: 403,
              });
            if (input.conversationId === "policy-change") {
              output.setOutputRetention(0);
              output.setOutputRetention(4);
            }
            if (input.conversationId === "preview")
              return {
                items: [{
                  id: "message", conversationId: "preview",
                  text: "credential: synthetic-password",
                  authorId: null, createdAt: null, contentState: "available",
                  contentType: "text", isOwn: false,
                  reactions: [{ emoji: "ok", count: 1, me: false, users: [{ id: "u", displayName: "synthetic-password" }] }],
                }],
                coverage: { complete: true, reason: "synthetic-password" },
              };
            return { items: [], coverage: { complete: true } };
          },
        },
        "messaging.messages.send": {
          category: "messaging",
          readOnly: false,
          inputSchema: {
            type: "object",
            required: ["text"],
            properties: {
              text: { type: "string" },
              conversationId: { type: "string" },
            },
            additionalProperties: false,
          },
          outputSchema: { type: "object" },
          invoke: async () => {
            writes++;
            return {
              status: "accepted",
              resourceId: "m",
              text: "private message content",
            };
          },
        },
      },
    },
  },
});
plugins.services.set("calendar-fixture", {
  pluginId: "fixture",
  service: {
    id: "calendar-fixture",
    name: "Calendar fixture",
    authMethods: [
      { id: "fixture", label: "Fixture", authorize: async () => {} } as any,
    ],
    contracts: {
      version: 1,
      available: () => ["calendar.events.list"],
      operations: {
        "calendar.events.list": {
          category: "calendar",
          readOnly: true,
          inputSchema: {},
          outputSchema: {},
          invoke: async () => ({
            items: [{ id: "incomplete" }],
            coverage: { complete: true },
          }),
        },
      },
    },
  },
});
run(
  "INSERT INTO connections(id,user_id,service_id,method_id,name,config_enc,credentials_enc,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
  "calendar",
  user.id,
  "calendar-fixture",
  "fixture",
  "calendar",
  encrypt({}),
  encrypt({}),
  "ok",
  Date.now(),
  Date.now(),
);
let emailWrites = 0;
plugins.services.set("email-fixture", {
  pluginId: "fixture",
  service: {
    id: "email-fixture",
    name: "Email fixture",
    authMethods: [
      { id: "fixture", label: "Fixture", authorize: async () => {} } as any,
    ],
    contracts: {
      version: 1,
      available: () => ["email.messages.get", "email.messages.send"],
      operations: {
        "email.messages.get": {
          category: "email",
          readOnly: true,
          inputSchema: {},
          outputSchema: {},
          invoke: async () => ({
            id: "m",
            text: "body without canonical metadata",
          }),
        },
        "email.messages.send": {
          inputConstraints: () => ({ properties: { html: false } }),
          category: "email",
          readOnly: false,
          inputSchema: emailOperations["email.messages.send"].inputSchema,
          outputSchema: {},
          invoke: async () => {
            emailWrites++;
            return { status: "accepted", resourceId: "sent" };
          },
        },
      },
    },
  },
});
run(
  "INSERT INTO connections(id,user_id,service_id,method_id,name,config_enc,credentials_enc,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
  "email",
  user.id,
  "email-fixture",
  "fixture",
  "email",
  encrypt({}),
  encrypt({}),
  "ok",
  Date.now(),
  Date.now(),
);
let authAttempts = 0;
plugins.services.set("expired-auth", {
  pluginId: "fixture",
  service: {
    id: "expired-auth",
    name: "Expired auth",
    baseUrl: "https://fixture.invalid",
    authMethods: [
      {
        id: "fixture",
        name: "Fixture",
        async connect() {
          return { credentials: {} };
        },
        async authorize() {
          authAttempts++;
          throw Object.assign(Error("private provider details"), {
            reauthenticationRequired: true,
          });
        },
      },
    ],
    contracts: {
      version: 1,
      available: () => ["messaging.messages.list"],
      operations: {
        "messaging.messages.list": {
          category: "messaging",
          readOnly: true,
          inputSchema: {},
          outputSchema: {},
          invoke: async () => ({ items: [], coverage: { complete: true } }),
        },
      },
      async collect(_input, ctx) {
        await ctx.request({
          method: "GET",
          url: "https://fixture.invalid/messages",
        });
        return { events: [], checkpoint: "unused" };
      },
    },
  },
});
run(
  "INSERT INTO connections(id,user_id,service_id,method_id,name,config_enc,credentials_enc,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
  "expired",
  user.id,
  "expired-auth",
  "fixture",
  "expired",
  encrypt({}),
  encrypt({}),
  "ok",
  Date.now(),
  Date.now(),
);
for (const id of ["first", "second"])
  run(
    "INSERT INTO connections(id,user_id,service_id,method_id,name,config_enc,credentials_enc,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
    id,
    user.id,
    "fixture",
    "fixture",
    id,
    encrypt({}),
    encrypt({ password: "synthetic-password" }),
    "ok",
    Date.now(),
    Date.now(),
  );
const token = createToken(user.id, "limited", ["first"]).secret,
  foreign = createToken(other.id, "other", null).secret;
async function call(url: string, body?: unknown, auth = token) {
  return contracts.request("http://localhost" + url, {
    method: body ? "POST" : "GET",
    headers: {
      authorization: "Bearer " + auth,
      "content-type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}
test("scoped discovery and execution never expose another connection", async () => {
  const r = await call("/contracts/v1/connections?category=messaging");
  assert.equal(r.status, 200);
  assert.deepEqual(
    ((await r.json()) as any).connections.map((c: any) => c.id),
    ["first"],
  );
  assert.equal((await call("/connections/second/contracts/v1")).status, 403);
});
test("contract result previews redact nested credential values without changing responses or duplicating audit", async () => {
  const before = db.prepare("SELECT coalesce(max(id), 0) AS id FROM audit_log").get() as { id: number };
  const response = await call("/connections/first/contracts/v1/call", {
    operation: "messaging.messages.list", arguments: { conversationId: "preview" },
  });
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.items[0].text, "credential: synthetic-password");
  assert.equal(body.items[0].reactions[0].users[0].displayName, "synthetic-password");
  assert.equal(body.coverage.reason, "synthetic-password");
  const rows = db.prepare("SELECT * FROM audit_log WHERE id > ? AND method = 'CONTRACT'").all(before.id) as any[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].connection_id, "first");
  const captured = output.readOutput(user.id, rows[0].id, true);
  assert.equal(captured.state, "retained");
  const preview = captured.preview as any;
  assert.equal(preview.items[0].text, "credential: ••••••••");
  assert.equal(preview.items[0].reactions[0].users[0].displayName, "••••••••");
  assert.equal(preview.coverage.reason, "••••••••");
  assert.ok(!JSON.stringify(preview).includes("synthetic-password"));
});
test("failed calls and peer-shadow calls omit previews; discovery and subscriptions create no contract audit", async () => {
  const before = db.prepare("SELECT coalesce(max(id), 0) AS id FROM audit_log").get() as { id: number };
  assert.equal((await call("/connections/first/contracts/v1/call", {
    operation: "messaging.messages.list", arguments: { conversationId: "denied" },
  })).status, 403);
  assert.equal((await call("/connections/second/contracts/v1/call", {
    operation: "messaging.messages.list", arguments: { conversationId: "preview" },
  })).status, 403);
  const shadow = createUser("contract-peer-shadow", "user");
  run("UPDATE users SET peer_shadow = 1 WHERE id = ?", shadow.id);
  run(
    "INSERT INTO connections(id,user_id,service_id,method_id,name,config_enc,credentials_enc,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
    "shadow", shadow.id, "fixture", "fixture", "shadow", encrypt({}), encrypt({ password: "synthetic-password" }), "ok", Date.now(), Date.now(),
  );
  const peerToken = createToken(shadow.id, "peer", null).secret;
  const peerResponse = await call("/connections/shadow/contracts/v1/call", {
    operation: "messaging.messages.list", arguments: { conversationId: "preview" },
  }, peerToken);
  assert.equal(peerResponse.status, 200);
  assert.equal((await peerResponse.json() as any).coverage.reason, "synthetic-password");
  await call("/connections/first/contracts/v1");
  await call("/contracts/v1/subscriptions", { connections: ["first"] });
  const rows = db.prepare("SELECT * FROM audit_log WHERE id > ? AND method = 'CONTRACT' ORDER BY id").all(before.id) as any[];
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map(row => row.output_state), ["omitted", "omitted", "omitted"]);
  assert.equal(output.readOutput(shadow.id, rows[2].id, true).state, "omitted");
});
test("a retention policy change during a call prevents capturing its result", async () => {
  const before = db.prepare("SELECT coalesce(max(id), 0) AS id FROM audit_log").get() as { id: number };
  const response = await call("/connections/first/contracts/v1/call", {
    operation: "messaging.messages.list", arguments: { conversationId: "policy-change" },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { items: [], coverage: { complete: true } });
  const rows = db.prepare("SELECT * FROM audit_log WHERE id > ? AND method = 'CONTRACT'").all(before.id) as any[];
  assert.equal(rows.length, 1);
  assert.equal(output.readOutput(user.id, rows[0].id, true).state, "omitted");
});
test("writes validate and replay without sending twice", async () => {
  const input = {
    operation: "messaging.messages.send",
    arguments: { text: "fixture", conversationId: "chat" },
    idempotencyKey: "key",
  };
  for (let n = 0; n < 2; n++) {
    const r = await call("/connections/first/contracts/v1/call", input);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { status: "accepted", resourceId: "m" });
  }
  assert.equal(writes, 1);
  assert.equal(
    (
      await call("/connections/first/contracts/v1/call", {
        ...input,
        arguments: {},
      })
    ).status,
    400,
  );
});
test("background collection follows current role membership", async () => {
  const { saveClientRole } = await import("../server/client-roles.ts");
  const { activityFor } = await import("../server/contracts/service.ts");
  const role = saveClientRole(user.id, { name: "Collector", connectionIds: ["second"] });
  const { secret } = createToken(user.id, "collector", [], null, { roleId: role.id });
  const result = await call("/contracts/v1/subscriptions", { connections: ["second"] }, secret);
  assert.equal(result.status, 201);
  const { id } = (await result.json()) as any;
  const route = "/contracts/v1/subscriptions/" + id + "/activity";
  assert.equal((await call(route, { active: true }, secret)).status, 200);
  assert.equal(activityFor("second").user.id, user.id);
  saveClientRole(user.id, { name: role.name, connectionIds: [] }, role.id);
  assert.throws(() => activityFor("second"), { code: "access_revoked" });
  assert.equal((await call(route, { active: true }, secret)).status, 403);
});

test("subscriptions are owner and scope bound", async () => {
  assert.equal(
    (await call("/contracts/v1/subscriptions", { connections: ["second"] }))
      .status,
    403,
  );
  const r = await call("/contracts/v1/subscriptions", {
    connections: ["first"],
  });
  assert.equal(r.status, 201);
  const { id } = (await r.json()) as any;
  assert.equal(
    (
      await call("/contracts/v1/subscriptions/" + id + "/activity", {
        active: true,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await call(
        "/contracts/v1/subscriptions/" + id + "/activity",
        { active: true },
        foreign,
      )
    ).status,
    404,
  );
});
test("manual refresh authorizes a single idle read and applies cooldown", async () => {
  const r = await call("/contracts/v1/subscriptions", {
    connections: ["first"],
  });
  const { id } = (await r.json()) as any;
  const refresh = () =>
    call("/contracts/v1/subscriptions/" + id + "/refresh", {
      connectionId: "first",
    });
  assert.equal(((await (await refresh()).json()) as any).status, "completed");
  assert.equal(reads, 1);
  assert.equal(((await (await refresh()).json()) as any).status, "deferred");
  assert.equal(reads, 1);
  assert.equal(
    (
      await call("/contracts/v1/subscriptions/" + id + "/refresh", {
        connectionId: "second",
      })
    ).status,
    400,
  );
  assert.equal(
    (
      db
        .prepare("SELECT poll_until FROM contract_subscriptions WHERE id=?")
        .get(id) as any
    ).poll_until,
    0,
  );
});
test("authentication pause blocks new writes before dispatch", async () => {
  const { collectors } = await import("../server/contracts/service.ts");
  collectors().pauseAuthentication("first");
  const before = writes;
  assert.equal(
    (
      await call("/connections/first/contracts/v1/call", {
        operation: "messaging.messages.send",
        arguments: { text: "fixture", conversationId: "chat" },
        idempotencyKey: "blocked",
      })
    ).status,
    409,
  );
  assert.equal(writes, before);
  assert.equal(
    db.prepare("SELECT * FROM contract_receipts WHERE key='blocked'").get(),
    undefined,
  );
  collectors().credentialsChanged("first");
});
test("SSE replays committed events and invalid cursors require resync", async () => {
  const r = await call("/contracts/v1/subscriptions", {
    connections: ["first"],
  });
  const { id } = (await r.json()) as any;
  assert.equal(
    (await call("/contracts/v1/subscriptions/" + id + "/events?cursor=999999"))
      .status,
    409,
  );
  const response = await call(
    "/contracts/v1/subscriptions/" + id + "/events?cursor=0",
  );
  assert.equal(response.status, 200);
  assert.match(
    response.headers.get("content-type") ?? "",
    /text\/event-stream/,
  );
  const reader = response.body!.getReader();
  try {
    const first = await reader.read();
    const data = new TextDecoder().decode(first.value);
    assert.match(data, /event: change/);
    assert.match(data, /messaging/);
  } finally {
    await reader.cancel();
  }
});
test("contract audit records omit content and receipts omit provider extensions", () => {
  const logs = db
    .prepare("SELECT * FROM audit_log WHERE method='CONTRACT'")
    .all();
  assert.ok(logs.length);
  assert.ok(!JSON.stringify(logs).includes("private message content"));
  assert.ok(logs.every((r: any) => r.request_body === null));
  assert.ok(
    !JSON.stringify(
      db.prepare("SELECT * FROM contract_receipts").all(),
    ).includes("private message content"),
  );
});
test("common calendar schemas are enforced even when adapter schemas are permissive", async () => {
  const broad = createToken(user.id, "calendar", ["calendar"]).secret;
  const descriptor = (await (
    await call("/connections/calendar/contracts/v1", undefined, broad)
  ).json()) as any;
  assert.ok(
    descriptor.operations[0].inputSchema.required.includes("calendarId"),
  );
  assert.equal(
    (
      await call(
        "/connections/calendar/contracts/v1/call",
        { operation: "calendar.events.list", arguments: {} },
        broad,
      )
    ).status,
    400,
  );
  // Valid input, but the adapter attempts to return a nonconforming event.
  assert.equal(
    (
      await call(
        "/connections/calendar/contracts/v1/call",
        {
          operation: "calendar.events.list",
          arguments: {
            calendarId: "c",
            timeMin: "2026-01-01T00:00:00Z",
            timeMax: "2027-01-01T00:00:00Z",
          },
        },
        broad,
      )
    ).status,
    502,
  );
});
test("terminal token renewal failures survive proxy wrapping and stop subsequent refreshes", async () => {
  const scoped = createToken(user.id, "expired", ["expired"]).secret;
  const { id } = (await (
    await call(
      "/contracts/v1/subscriptions",
      { connections: ["expired"] },
      scoped,
    )
  ).json()) as any;
  const refresh = () =>
    call(
      "/contracts/v1/subscriptions/" + id + "/refresh",
      { connectionId: "expired" },
      scoped,
    );
  const first = await refresh();
  assert.equal(((await first.json()) as any).status, "auth_required");
  assert.equal(
    ((await (await refresh()).json()) as any).status,
    "auth_required",
  );
  assert.equal(authAttempts, 1);
  const status = (await (
    await call(
      "/contracts/v1/subscriptions/" + id + "/status",
      undefined,
      scoped,
    )
  ).json()) as any;
  assert.equal(status.sources[0].reconciliation.status, "auth_required");

  const { collectors } = await import("../server/contracts/service.ts");
  assert.equal(collectors().state("expired").error, "authentication_required");
});
test("native publication reaches the same resumable SSE API and stops on unsubscribe", async () => {
  let publish!: (batch: any) => Promise<void>,
    stopped = false;
  plugins.services.set("native-fixture", {
    pluginId: "fixture",
    service: {
      id: "native-fixture",
      name: "Native fixture",
      authMethods: [
        {
          id: "fixture",
          name: "Fixture",
          connect: async () => ({ credentials: {} }),
          authorize: async () => {},
        },
      ],
      contracts: {
        version: 1,
        available: () => ["messaging.messages.list"],
        operations: {
          "messaging.messages.list": {
            category: "messaging",
            readOnly: true,
            inputSchema: {},
            outputSchema: {},
            invoke: async () => ({ items: [], coverage: { complete: true } }),
          },
        },
        async watch(_input, ctx) {
          publish = ctx.publish;
          await new Promise<void>((resolve) =>
            ctx.signal.addEventListener(
              "abort",
              () => {
                stopped = true;
                resolve();
              },
              { once: true },
            ),
          );
        },
      },
    },
  });
  run(
    "INSERT INTO connections(id,user_id,service_id,method_id,name,config_enc,credentials_enc,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
    "native",
    user.id,
    "native-fixture",
    "fixture",
    "native",
    encrypt({}),
    encrypt({}),
    "ok",
    Date.now(),
    Date.now(),
  );
  const scoped = createToken(user.id, "native", ["native"]).secret;
  const descriptor = (await (
    await call("/connections/native/contracts/v1", undefined, scoped)
  ).json()) as any;
  assert.deepEqual(descriptor.changes, { native: true, reconciliation: false });
  const { id, cursor } = (await (
    await call(
      "/contracts/v1/subscriptions",
      { connections: ["native"] },
      scoped,
    )
  ).json()) as any;
  await call(
    "/contracts/v1/subscriptions/" + id + "/activity",
    { active: true },
    scoped,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(typeof publish, "function");
  await publish({
    events: [
      {
        sourceId: "native-delivery",
        event: {
          category: "messaging",
          type: "created",
          resourceType: "message",
          resourceId: "native-message",
          debugText: "never persist this body",
        },
      },
    ],
    checkpoint: "native-cursor",
  });
  const response = await call(
    "/contracts/v1/subscriptions/" + id + "/events?cursor=" + cursor,
    undefined,
    scoped,
  );
  const reader = response.body!.getReader();
  try {
    const chunk = await reader.read();
    const text = new TextDecoder().decode(chunk.value);
    assert.match(text, /native-message/);
    assert.ok(!text.includes("never persist"));
  } finally {
    await reader.cancel();
  }
  const deleted = await contracts.request(
    "http://localhost/contracts/v1/subscriptions/" + id,
    { method: "DELETE", headers: { authorization: "Bearer " + scoped } },
  );
  assert.equal(deleted.status, 200);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(stopped, true);
});
test("contract input body limits and malformed JSON return client errors", async () => {
  const huge = await call("/connections/first/contracts/v1/call", {
    operation: "messaging.messages.send",
    arguments: { text: "a".repeat(1024 * 1024) },
  });
  assert.equal(huge.status, 413);
  const invalid = await contracts.request(
    "http://localhost/connections/first/contracts/v1/call",
    {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: "{broken",
    },
  );
  assert.equal(invalid.status, 400);
});
test("retry metadata is bounded and preserved without exposing provider text", async () => {
  const r = await call("/connections/first/contracts/v1/call", {
    operation: "messaging.messages.list",
    arguments: { conversationId: "rate-limited" },
  });
  assert.equal(r.status, 429);
  assert.equal(r.headers.get("retry-after"), "120");
  assert.deepEqual(await r.json(), {
    error: { code: "rate_limited", retryAfterMs: 120000 },
  });
});
test("a forbidden resource does not pause other reads on the connection", async () => {
  const denied = await call("/connections/first/contracts/v1/call", {
    operation: "messaging.messages.list",
    arguments: { conversationId: "denied" },
  });
  assert.equal(denied.status, 403);
  const { collectors } = await import("../server/contracts/service.ts");
  assert.notEqual(collectors().state("first").status, "auth_required");
  assert.equal(
    (
      await call("/connections/first/contracts/v1/call", {
        operation: "messaging.messages.list",
        arguments: { conversationId: "allowed" },
      })
    ).status,
    200,
  );
});
test("deleting a subscription closes a waiting SSE stream normally", async () => {
  const created = (await (
    await call("/contracts/v1/subscriptions", { connections: ["first"] })
  ).json()) as any;
  const response = await call(
    `/contracts/v1/subscriptions/${created.id}/events?cursor=${created.cursor}`,
  );
  const reader = response.body!.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  assert.ok(new TextDecoder().decode(first.value).includes("heartbeat"));
  const deleted = await contracts.request(
    `http://localhost/contracts/v1/subscriptions/${created.id}`,
    { method: "DELETE", headers: { authorization: "Bearer " + token } },
  );
  assert.equal(deleted.status, 200);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const next = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("stream did not close")), 2000);
      }),
    ]);
    assert.equal(next.done, true);
  } finally {
    clearTimeout(timer);
    await reader.cancel();
  }
});
test("canonical email validation cannot be bypassed by permissive adapter schemas", async () => {
  const emailToken = createToken(user.id, "email-only", ["email"]).secret;
  const emailCall = (body: unknown) =>
    call("/connections/email/contracts/v1/call", body, emailToken);
  const output = await emailCall({
    operation: "email.messages.get",
    arguments: { id: "m" },
  });
  assert.equal(output.status, 502);
  const invalid = await emailCall({
    operation: "email.messages.send",
    idempotencyKey: "invalid-email",
    arguments: { to: [], subject: "Missing recipients", text: "private body" },
  });
  assert.equal(invalid.status, 400);
  assert.equal(emailWrites, 0);
  const unsupported = await emailCall({
    operation: "email.messages.send",
    idempotencyKey: "unsupported-html",
    arguments: {
      to: [{ address: "person@example.com" }],
      subject: "Rich body",
      html: "<p>body</p>",
    },
  });
  assert.equal(unsupported.status, 400);
  assert.equal(
    database.all(
      "SELECT * FROM contract_receipts WHERE connection=? AND key=?",
      "email",
      "unsupported-html",
    ).length,
    0,
  );
  const descriptor = (await (
    await call("/connections/email/contracts/v1", undefined, emailToken)
  ).json()) as any;
  assert.equal(
    descriptor.operations
      .find((op: any) => op.name === "email.messages.send")
      .inputConstraints.allOf.at(-1).properties.html,
    false,
  );
  assert.equal(emailWrites, 0);
  const send = {
    operation: "email.messages.send",
    idempotencyKey: "email-replay",
    arguments: {
      to: [{ address: "person@example.com" }],
      subject: "Fixture",
      text: "private body",
    },
  };
  assert.equal((await emailCall(send)).status, 200);
  assert.equal((await emailCall(send)).status, 200);
  for (const raw of ["false", "0", "null", "[]", "{broken"]) {
    database.run("UPDATE contract_receipts SET result=? WHERE connection=? AND key=?", raw, "email", "email-replay");
    const retry = await emailCall(send);
    assert.equal(retry.status, 202);
    assert.deepEqual(await retry.json(), { status: "uncertain" });
    assert.equal(database.one("SELECT result FROM contract_receipts WHERE connection=? AND key=?", "email", "email-replay")?.result, raw);
  }
  assert.equal(emailWrites, 1);
});
after(async () => {
  const { pushSources, collectors } = await import(
    "../server/contracts/service.ts"
  );
  await Promise.all([pushSources().stop(), collectors().stop()]);
  db.close();
  fs.rmSync(temp, { recursive: true, force: true });
});


test('public event route returns the documented Instant error after authorization and streams Stable events', async () => {
  const { requestOrigin } = await import('../server/request-origin.ts');
  const created = await call('/contracts/v1/subscriptions', { connections: ['first'] });
  const { id } = await created.json() as any;
  const route = '/contracts/v1/subscriptions/' + id + '/events?cursor=0';
  const context = { url: 'https://public.example.test', generation: 'fixture', mode: 'instant' as const, signal: new AbortController().signal };
  const response = await requestOrigin.run(context, () => call(route));
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'Live event streams require Stable Link or local access', code: 'unsupported_transport', transport: 'sse' });
  assert.equal((await requestOrigin.run(context, () => call(route, undefined, 'invalid'))).status, 401);
  assert.equal((await requestOrigin.run(context, () => call(route, undefined, foreign))).status, 404);
  const streaming = await requestOrigin.run({ ...context, mode: 'stable' }, () => call(route));
  assert.equal(streaming.status, 200); assert.match(streaming.headers.get('content-type')!, /text\/event-stream/);
  const reader = streaming.body!.getReader();
  try { const first = await reader.read(); assert.equal(first.done, false); assert.ok(first.value!.byteLength); }
  finally { await reader.cancel(); reader.releaseLock(); }
});
