import { Ajv } from "ajv";
import { db } from "../db.ts";
import { getConnectionRow, loadConnection } from "../connections.ts";
import { execute } from "../proxy.ts";
import { requestPeer } from "../peers.ts";
import { instanceId } from "../peer-protocol.ts";
import { sha256 } from "../crypto.ts";
import { HttpError, badRequest } from "../http.ts";
import { terminalAuthenticationError } from "../auth-errors.ts";
import type { WebSocketAccess } from "../websocket-access.ts";
import type { Caller } from "../audit.ts";
import type { ContractCollectors } from "./runtime.ts";
import { ContractStore } from "./store.ts";
import { calendarOperations } from "./calendar-schema.ts";
import { messagingOperations } from "./messaging-schema.ts";
import { emailOperations } from "./email-schema.ts";
import { filesystemOperations, FILESYSTEM_CHUNK, filesystemEnvelope, filesystemValue, filesystemRejection, rejectionError, filesystemErrors } from "./filesystem-schema.ts";
import { CONTRACT_OPERATIONS } from "./model.ts";
import type { Category } from "./model.ts";
const common = {
  ...calendarOperations,
  ...messagingOperations,
  ...emailOperations,
  ...filesystemOperations,
};
const known = new Set<string>(Object.values(CONTRACT_OPERATIONS).flat());
const ajv = new Ajv({ strict: false, allErrors: true }),
  validators = new WeakMap<object, ReturnType<typeof ajv.compile>>();
function validate(
  schema: Record<string, unknown>,
  value: unknown,
  output = false,
) {
  let f = validators.get(schema);
  if (!f) {
    f = ajv.compile(schema);
    validators.set(schema, f);
  }
  if (!f(value))
    throw new HttpError(
      output ? 502 : 400,
      output ? "invalid_contract_response" : "invalid_contract_arguments",
    );
}
export interface OperationView {
  name: string;
  category: Category;
  readOnly: boolean;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  inputConstraints: Record<string, unknown>;
}
export interface ContractView {
  version: 1;
  changes: { native: boolean; reconciliation: boolean };
  filesystem?: { version: 1; revision: number };
  operations: OperationView[];
}
export async function describeContract(
  access: WebSocketAccess,
  ref: string,
  signal: AbortSignal,
  caller?: Caller,
  operation?: string,
): Promise<ContractView> {
  const row = getConnectionRow(access.user.id, ref);
  access.check(row.id);
  if (row.peer_id) {
    const view = await requestPeer<ContractView>(
      row.peer_id,
      access.user.id,
      "contracts",
      {
        connection: row.remote_connection_id,
        action: "describe",
        operation,
        caller,
      },
      120000,
      signal,
    );
    access.check(row.id);
    if (view.operations.some(o => o.category === "filesystem")) filesystemEnvelope(view, true);
    return view;
  }
  const { conn, service } = loadConnection(access.user.id, row.id),
    definition = service.contracts;
  if (!definition) throw new HttpError(501, "contract_not_supported");
  const names = (await definition.available(conn)).filter((n) =>
    Object.hasOwn(definition.operations, n),
  );
  if (operation && !names.includes(operation))
    throw new HttpError(403, "operation_not_available");
  access.check(row.id);
  const reads = names.some((n) => definition.operations[n].readOnly);
  const view: ContractView = {
    version: 1,
    ...(names.some(n => n.startsWith("filesystem.")) ? { filesystem: { version: 1 as const, revision: 1 } } : {}),
    changes: {
      native: reads && typeof definition.watch === "function",
      reconciliation: reads && typeof definition.collect === "function",
    },
    operations: await Promise.all(
      names
        .filter((n) => !operation || n === operation)
        .map(async (name) => {
          const op = definition.operations[name];
          return {
            name,
            category: op.category,
            readOnly: op.readOnly,
            inputSchema: common[name]?.inputSchema ?? op.inputSchema,
            outputSchema: common[name]?.outputSchema ?? op.outputSchema,
            inputConstraints: op.inputConstraints
              ? {
                  ...op.inputSchema,
                  allOf: [
                    ...((op.inputSchema.allOf as unknown[]) ?? []),
                    await op.inputConstraints(conn),
                  ],
                }
              : op.inputSchema,
          };
        }),
    ),
  };
  if (view.filesystem) filesystemEnvelope(view, true);
  access.check(row.id);
  return view;
}
function receipt(value: any) {
  if (!value || !["accepted", "rejected", "uncertain"].includes(value.status))
    throw new HttpError(502, "invalid_contract_response");
  return Object.fromEntries(
    ["status", "resourceId", "version", "code"]
      .filter((k) => value[k] !== undefined)
      .map((k) => {
        if (typeof value[k] !== "string" || value[k].length > 1024)
          throw new HttpError(502, "invalid_contract_response");
        return [k, value[k]];
      }),
  );
}
function filesystemScope(access: WebSocketAccess, connection: string, forwardedScope?: string) {
  if (access.peerId && (typeof forwardedScope !== "string" || !/^[a-f0-9]{64}$/.test(forwardedScope)))
    throw new HttpError(501, "contract_peer_upgrade_required");
  return sha256(JSON.stringify(["filesystem.v1", instanceId(), connection, access.user.id, access.peerId ?? access.principal,
    access.peerId ? forwardedScope : undefined]));
}
/** Check every hop even when a gateway already has the final receipt. No effects or receipts here. */
export async function authorizeFilesystem(access: WebSocketAccess, ref: string, operation: string, args: any, signal: AbortSignal, forwardedScope?: string) {
  const row = getConnectionRow(access.user.id, ref);
  access.check(row.id);
  if (signal.aborted) throw new HttpError(499, "request_cancelled");
  if (!Object.hasOwn(filesystemOperations, operation)) throw new HttpError(400, "invalid_contract_arguments");
  validate(filesystemOperations[operation].inputSchema, args);
  const callerScope = filesystemScope(access, row.id, forwardedScope);
  if (row.peer_id) {
    await requestPeer(row.peer_id, access.user.id, "contracts", {
      connection: row.remote_connection_id, action: "authorize", operation, arguments: args, callerScope,
    }, 120000, signal);
  } else {
    const { conn, service } = loadConnection(access.user.id, row.id);
    if (!(await service.contracts?.available(conn))?.includes(operation)) throw new HttpError(403, "operation_not_available");
    const op = service.contracts!.operations[operation];
    if (!op?.authorize) throw new HttpError(502, "invalid_contract_response");
    validate(op.inputSchema, args);
    if (op.inputConstraints) validate(await op.inputConstraints(conn), args);
    await op.authorize(args, { connection: conn, signal, callerScope });
  }
  access.check(row.id);
}
export async function callContract(
  access: WebSocketAccess,
  ref: string,
  input: any,
  signal: AbortSignal,
  caller: Caller | undefined,
  auth: Pick<ContractCollectors, "state" | "pauseAuthentication">,
  forwardedScope?: string,
): Promise<{ status: 200 | 202; result: any }> {
  const row = getConnectionRow(access.user.id, ref);
  access.check(row.id);
  if (
    !input ||
    typeof input.operation !== "string" ||
    !known.has(input.operation)
  )
    throw badRequest("Operation required");
  if (Buffer.byteLength(JSON.stringify(input)) > 1024 * 1024)
    throw new HttpError(413, "body_too_large");
  const description = await describeContract(
      access,
      row.id,
      signal,
      caller,
      input.operation,
    ),
    op = description.operations.find((o) => o.name === input.operation);
  if (!op || op.readOnly !== /\.(list|get)$/.test(input.operation))
    throw new HttpError(502, "invalid_contract_response");
  const filesystem = input.operation.startsWith("filesystem.");
  const staged = input.operation === FILESYSTEM_CHUNK;
  // Transfer status is read-only, but still requires a writable root and caller ownership in the adapter.
  const durable = !op.readOnly && !staged;
  const args = input.arguments ?? {};
  validate(op.inputSchema, args);
  validate(op.inputConstraints, args);
  if (filesystem) {
    validate(filesystemOperations[input.operation].inputSchema, args);
    filesystemValue(input.operation, args);
  }
  const scope = filesystem ? filesystemScope(access, row.id, forwardedScope) : "";
  const key = filesystem && durable && typeof input.idempotencyKey === "string"
    ? sha256(JSON.stringify([scope, input.idempotencyKey])) : input.idempotencyKey;
  const checkAccess = () => authorizeFilesystem(access, row.id, input.operation, args, signal, forwardedScope);
  if (filesystem) await checkAccess();
  access.check(row.id);
  const store = new ContractStore(db);
  if (!op.readOnly) {
    if (auth.state(row.id).status === "auth_required")
      throw new HttpError(409, "authentication_required");
    if (!staged && typeof input.idempotencyKey !== "string")
      throw badRequest("Idempotency key required");
    if (filesystem && durable && (!input.idempotencyKey || input.idempotencyKey.length > 128))
      throw new HttpError(400, "invalid_idempotency_key");
    const prior = durable ? store.intent(row.id, key, {
      operation: input.operation,
      arguments: args,
    }) : null;
    if (prior) {
      if (filesystem) {
        await checkAccess();
        if (prior.httpStatus) throw rejectionError(prior);
      }
      return { status: filesystem && prior.status === "uncertain" ? 202 : 200, result: prior };
    }
  }
  let completed = false;
  try {
    let result: any,
      status: 200 | 202 = 200;
    if (row.peer_id) {
      const forwarded = {
        ...input,
        idempotencyKey: !durable
          ? undefined
          : sha256(
              JSON.stringify([
                "contracts.v1",
                instanceId(),
                row.id,
                key,
              ]),
            ),
      };
      const response = await requestPeer<any>(
        row.peer_id,
        access.user.id,
        "contracts",
        {
          connection: row.remote_connection_id,
          action: "call",
          input: forwarded,
          caller,
          ...(filesystem ? { callerScope: scope } : {}),
        },
        120000,
        signal,
      );
      if (!response || ![200, 202].includes(response.status))
        throw new HttpError(502, "invalid_contract_response");
      result = response.result;
      status = response.status;
    } else {
      const { conn, service } = loadConnection(access.user.id, row.id),
        definition = service.contracts!;
      if (!(await definition.available(conn)).includes(input.operation))
        throw new HttpError(403, "operation_not_available");
      access.check(row.id);
      result = await definition.operations[input.operation].invoke(args, {
        connection: conn,
        signal,
        idempotencyKey: durable ? key : undefined,
        ...(filesystem ? { callerScope: scope, checkAccess } : {}),
        request: async (request) => {
          access.check(row.id);
          return (await execute(access.user, row.id, request, signal)).response;
        },
      });
    }
    completed = true;
    if (durable) result = receipt(result);
    if (filesystem) {
      await checkAccess();
      filesystemEnvelope({ status, result }, true);
    }
    validate(op.outputSchema, result, true);
    if (!row.peer_id) {
      const { service } = loadConnection(access.user.id, row.id);
      validate(
        service.contracts!.operations[input.operation].outputSchema,
        result,
        true,
      );
    }
    if (filesystem) {
      validate(filesystemOperations[input.operation].outputSchema, result, true);
      filesystemValue(input.operation, result, true, args);
    }
    if (durable) store.receipt(row.id, key, result);
    return { status, result };
  } catch (error: any) {
    if (terminalAuthenticationError(error) || error?.status === 401)
      auth.pauseAuthentication(row.id);
    if (filesystem) {
      access.check(row.id);
      const rejection = filesystemRejection(error);
      if (rejection && !completed) {
        if (durable) store.receipt(row.id, key, rejection);
        throw rejectionError(rejection);
      }
      // Chunks have offset/hash replay, never a permanent receipt. Status resolves ambiguity.
      if (!op.readOnly) return { status: 202, result: { status: "uncertain" } };
      const code = error?.code ?? error?.message;
      if (Object.hasOwn(filesystemErrors, code)) throw new HttpError(filesystemErrors[code], code);
      if (code === "invalid_contract_response") throw new HttpError(502, code);
      throw new HttpError(503, "source_unavailable");
    }
    if (!op.readOnly) return { status: 202, result: { status: "uncertain" } };
    throw error;
  }
}
export function contractFailure(error: any) {
  const codes: Record<string, number> = {
    ...filesystemErrors,
    subscription_not_found: 404,
    invalid_cursor: 409,
    idempotency_conflict: 409,
    invalid_subscription: 400,
    invalid_limit: 400,
    invalid_idempotency_key: 400,
    not_found: 404,
    conflict: 409,
    invalid_request: 400,
    permission_denied: 403,
    authentication_required: 409,
    rate_limited: 429,
    contract_peer_upgrade_required: 501,
    contract_not_supported: 501,
    collector_not_supported: 501,
    peer_offline: 503,
    source_unavailable: 503,
  };
  const code = error?.code ?? error?.message,
    status = codes[code] ?? (error instanceof HttpError ? error.status : 500);
  const delay = Number(error?.retryAfterMs);
  return {
    status,
    ...(Number.isFinite(delay) && delay > 0
      ? { retryAfterMs: Math.min(86400000, Math.max(1000, Math.ceil(delay))) }
      : {}),
    ...(typeof error?.size === "string" && /^(0|[1-9][0-9]{0,19})$/.test(error.size) ? { size: error.size } : {}),
    code: status >= 500 && !codes[code] ? "contract_failed" : String(code),
  };
}
