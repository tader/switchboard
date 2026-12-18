import { requireStreamingTransport, unsupportedTransport } from "../public-transport.ts";
import { refreshPeerContract } from "./relay.ts";
import { describeContract, callContract, contractFailure } from "./engine.ts";
import { bindActivity, collectors, pushSources } from "./service.ts";
import { onConnectionChange } from "../connection-events.ts";
import { onAccessChange } from "../access-events.ts";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { callerFrom, record } from "../audit.ts";
import { beginOutputCapture, outputCaptureFence, type OutputSecret } from "../activity-output.ts";
import { streamSSE } from "hono/streaming";
import { requireUser, type Env, assertConnectionAccess } from "../auth.ts";
import { db } from "../db.ts";
import { getConnectionRow, listConnections, loadConnection } from "../connections.ts";
import { getCredential, sourceConnection } from "../credentials.ts";
import { websocketAccess } from "../websocket-access.ts";
import { HttpError, badRequest } from "../http.ts";
import { ContractStore } from "./store.ts";
import { contractDescriptor, legacyOperation } from "./registry.ts";
async function json(c: any) {
  try {
    return await c.req.json();
  } catch {
    throw badRequest("invalid_json");
  }
}
function store() {
  return new ContractStore(db);
}
function checked(c: any, ref: string) {
  const row = getConnectionRow(c.get("user").id, ref);
  assertConnectionAccess(c, row.id);
  websocketAccess(c).check(row.id);
  return row;
}
function owned(c: any, id: string) {
  const s = store().subscription(c.get("user").id, id);
  const access = websocketAccess(c);
  for (const connection of s.connections) access.check(connection);
  return s;
}
function secretStrings(value: unknown, name = ""): OutputSecret[] {
  if (typeof value === "string")
    return value ? [{ value, kind: /token/i.test(name) && !/secret|password|private/i.test(name) ? "token" : "secret" }] : [];
  if (typeof value === "number" && Number.isFinite(value) && /pass|secret|token|key|^pin$|^otp$|^code$/i.test(name))
    return [{ value: String(value), kind: "secret" }];
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, item]) => secretStrings(item, key));
}
function connectionSecrets(userId: string, id: string): OutputSecret[] {
  const loaded = loadConnection(userId, id);
  const from = (conn: typeof loaded.conn, fields: typeof loaded.method.fields) => [
    ...secretStrings(conn.credentials),
    ...Object.entries(conn.config).flatMap(([key, value]) =>
      fields?.some(field => field.key === key && field.type === "secret") || /pass|secret|token|api[-_]?key|credential|^pin$|^otp$/i.test(key)
        ? secretStrings(value, key) : []),
  ];
  const secrets = from(loaded.conn, loaded.method.fields);
  if (loaded.row.credential_id) {
    const source = sourceConnection(getCredential(userId, loaded.row.credential_id));
    secrets.push(...from(source.conn, source.method.fields));
  }
  return secrets;
}
type ContractAudit = {
  row: { id: string; name: string; service_id: string; peer_id?: string | null };
  fence?: ReturnType<typeof outputCaptureFence>;
  secrets?: OutputSecret[];
  result?: { value: unknown };
};
export const contracts = new Hono<Env & { Variables: { contractOperation?: string; contractAudit?: ContractAudit } }>();
contracts.use("*", requireUser);
contracts.use(
  "*",
  bodyLimit({
    maxSize: 1024 * 1024,
    onError: (c) => c.json({ error: { code: "body_too_large" } }, 413),
  }),
);
contracts.use("/connections/:ref/contracts/v1/call", async (c, next) => {
  const started = Date.now();
  try {
    await next();
  } finally {
    const audit = c.get("contractAudit");
    const caller = callerFrom(c, "call");
    if (audit?.row.peer_id) caller.peerId = audit.row.peer_id;
    const id = record({
      userId: c.get("user").id,
      caller,
      ...(audit ? { connection: { id: audit.row.id, name: audit.row.name, serviceId: audit.row.service_id } } : {}),
      method: "CONTRACT",
      url: c.req.path,
      status: c.res.status,
      durationMs: Date.now() - started,
    });
    if (audit?.result && audit.secrets && audit.fence) {
      try {
        const secrets = audit.row.peer_id ? audit.secrets : [...audit.secrets, ...connectionSecrets(c.get("user").id, audit.row.id)];
        beginOutputCapture(id, c.get("user").id, secrets, audit.fence)?.capture(audit.result.value);
      } catch {
        console.warn("Activity output capture omitted: secret inventory unavailable");
      }
    }
  }
});
contracts.onError((error, c) => {
  if ((error as any).code === 'unsupported_transport') return c.json(unsupportedTransport, 409);
  const failure = contractFailure(error);
  if (failure.retryAfterMs)
    c.header("Retry-After", String(Math.ceil(failure.retryAfterMs / 1000)));
  const operation = c.get("contractOperation");
  return c.json(
    {
      error: {
        code: failure.code,
        ...(failure.code === "contract_peer_upgrade_required" ? { action: "upgrade_peer" } : {}),
        ...((failure.code === "contract_missing" || failure.code === "contract_mismatch") && operation
          ? { requiredContract: legacyOperation(operation)?.contract.selector, action: "install_or_update_contract" } : {}),
        ...(failure.size ? { size: failure.size } : {}),
        ...(failure.retryAfterMs ? { retryAfterMs: failure.retryAfterMs } : {}),
      },
    },
    failure.status as any,
  );
});
contracts.get("/contracts/v1/connections", async (c) => {
  const category = c.req.query("category");
  if (category && !contractDescriptor(category))
    throw badRequest("Invalid category");
  const out = [];
  for (const row of listConnections(
    c.get("user").id,
    c.get("token")?.connectionIds,
  )) {
    try {
      const view = await describeContract(
        websocketAccess(c),
        row.id,
        c.req.raw.signal,
        callerFrom(c, "call"),
      );
      const bindings = view.operations.filter((o) => !category || o.category === category);
      const operations = bindings.map((o) => o.name);
      if (operations.length)
        out.push({
          id: row.id,
          name: row.name,
          version: 1,
          operations,
          bindings: bindings.map(({ name, contract, legacyOnly }) => ({ operation: name, contract, legacyOnly })),
          changes: view.changes,
        });
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
    }
  }
  return c.json({ connections: out });
});
contracts.get("/connections/:ref/contracts/v1", async (c) => {
  const view = await describeContract(
    websocketAccess(c), c.req.param("ref"), c.req.raw.signal, callerFrom(c, "call"),
  );
  return c.json({ ...view, operations: view.operations.map(({ bindingRevision: _, ...operation }) => operation) });
});
contracts.post("/connections/:ref/contracts/v1/call", async (c) => {
  const input = await json(c);
  if (typeof input?.operation === "string") c.set("contractOperation", input.operation);
  const row = getConnectionRow(c.get("user").id, c.req.param("ref"));
  websocketAccess(c).check(row.id);
  const audit: ContractAudit = { row };
  c.set("contractAudit", audit);
  try {
    audit.fence = outputCaptureFence();
    audit.secrets = row.peer_id ? [] : connectionSecrets(c.get("user").id, row.id);
  } catch {
    console.warn("Activity output capture omitted: secret inventory unavailable");
  }
  const response = await callContract(
    websocketAccess(c),
    row.id,
    input,
    c.req.raw.signal,
    callerFrom(c, "call"),
    collectors(),
  );
  const result = c.json(response.result, response.status);
  audit.result = { value: response.result };
  return result;
});
contracts.post("/contracts/v1/subscriptions", async (c) => {
  const b = await json(c);
  if (!Array.isArray(b.connections) || !b.connections.length)
    throw badRequest("Connections required");
  const ids = b.connections.map((id: unknown) => {
    if (typeof id !== "string") throw badRequest("Invalid connection");
    return checked(c, id).id;
  });
  const sub = store().create(c.get("user").id, ids);
  bindActivity(c.get("user").id, sub.id, websocketAccess(c).principal);
  return c.json(sub, 201);
});
contracts.post("/contracts/v1/subscriptions/:id/activity", async (c) => {
  owned(c, c.req.param("id"));
  const b = await json(c);
  if (typeof b.active !== "boolean") throw badRequest("active must be boolean");
  bindActivity(
    c.get("user").id,
    c.req.param("id"),
    websocketAccess(c).principal,
  );
  store().activity(c.get("user").id, c.req.param("id"), b.active);
  if (b.active) await pushSources().tick();
  return c.json({ saved: true });
});
contracts.delete("/contracts/v1/subscriptions/:id", async (c) => {
  owned(c, c.req.param("id"));
  store().remove(c.get("user").id, c.req.param("id"));
  await pushSources().tick();
  return c.json({ deleted: true });
});
contracts.get("/contracts/v1/subscriptions/:id/status", (c) => {
  const sub = owned(c, c.req.param("id"));
  return c.json({
    activeUntil: sub.active_until,
    pollUntil: sub.poll_until,
    sources: sub.connections.map((connectionId: string) => ({
      connectionId,
      reconciliation: collectors().state(connectionId),
      native: pushSources().state(connectionId),
    })),
  });
});
contracts.get("/contracts/v1/subscriptions/:id/events", async (c) => {
  const id = c.req.param("id");
  owned(c, id);
  const access = websocketAccess(c);
  let cursor = Number(
    c.req.header("last-event-id") ?? c.req.query("cursor") ?? 0,
  );
  store().read(c.get("user").id, id, cursor);
  requireStreamingTransport();
  return streamSSE(c, async (stream) => {
    let abortWake = () => {};
    stream.onAbort(() => abortWake());
    while (!stream.aborted) {
      let done = () => {};
      let off = () => {};
      const waiting = new Promise<void>((resolve) => {
        done = resolve;
      });
      const timer = setTimeout(() => done(), 20000);
      const eventOff = store().onChange(() => done());
      const accessOff = onAccessChange(() => done());
      const connectionOff = onConnectionChange(() => done());
      off = () => {
        eventOff();
        accessOff();
        connectionOff();
      };
      abortWake = () => done();
      try {
        const s = store().subscription(c.get("user").id, id);
        for (const connection of s.connections) access.check(connection);
        const page = store().read(c.get("user").id, id, cursor);
        for (const event of page.events)
          await stream.writeSSE({
            id: event.id,
            event: "change",
            data: JSON.stringify(event),
          });
        cursor = page.cursor;
        if (!page.events.length)
          await stream.writeSSE({
            event: "heartbeat",
            data: JSON.stringify({ cursor }),
          });
        if (!page.events.length) await waiting;
      } catch (error: any) {
        // The subscription or its authority can disappear while the stream waits.
        // Close normally; reconnecting an evicted cursor returns the usual 409.
        if (
          ["subscription_not_found", "invalid_cursor"].includes(
            error?.message,
          ) ||
          (error instanceof HttpError && [401, 403, 404].includes(error.status))
        )
          break;
        throw error;
      } finally {
        clearTimeout(timer);
        off();
      }
    }
  });
});

contracts.post("/contracts/v1/subscriptions/:id/refresh", async (c) => {
  const sub = owned(c, c.req.param("id"));
  const input = await json(c);
  if (
    typeof input.connectionId !== "string" ||
    !sub.connections.includes(input.connectionId)
  )
    throw badRequest("Connection outside subscription");
  const row = checked(c, input.connectionId);
  const description = await describeContract(
    websocketAccess(c),
    row.id,
    c.req.raw.signal,
    callerFrom(c, "call"),
  );
  if (!description.changes.reconciliation)
    throw new HttpError(501, "collector_not_supported");
  bindActivity(c.get("user").id, sub.id, websocketAccess(c).principal);
  // Explicit refresh grants one short-lived read window; it never marks the UI as active.
  const previous = sub.poll_until,
    until = Math.max(previous, Date.now() + 30000);
  db.prepare(
    "UPDATE contract_subscriptions SET poll_until=MAX(poll_until,?) WHERE id=?",
  ).run(until, sub.id);
  try {
    const result = row.peer_id
      ? await refreshPeerContract(row.id, row, websocketAccess(c), c.req.raw.signal)
      : await collectors().refresh(input.connectionId, true);
    if (result.status === "auth_required")
      collectors().pauseAuthentication(row.id);
    return c.json(result);
  } finally {
    db.prepare(
      "UPDATE contract_subscriptions SET poll_until=? WHERE id=? AND poll_until=?",
    ).run(previous, sub.id, until);
  }
});
