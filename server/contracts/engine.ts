import { plugins } from '../plugins/manager.ts';
import { normalizePeerContract } from "./peer-view.ts";
import { ContractValidators } from "./validation.ts";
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
import { filesystemEnvelope, filesystemValue, filesystemRejection, rejectionError, filesystemErrors } from "./filesystem-schema.ts";
import { bindLegacyOperation, hasEventRead, legacyOperation } from "./registry.ts";
import type { Category } from "./model.ts";
const validators = new ContractValidators();
function validate(
  schema: Record<string, unknown>,
  value: unknown,
  output = false,
) {
  const f = validators.get(schema);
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
async function withContractBinding<T>(
  row: ReturnType<typeof getConnectionRow>,
  fn: (check: () => void) => Promise<T>,
): Promise<T> {
  if (row.peer_id) return fn(() => {});
  const { check, release } = plugins.captureServiceContract(row.service_id);
  try {
    check();
    const result = await fn(check);
    check();
    return result;
  } finally { release(); }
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
  return withContractBinding(row, check =>
    describeContractOnBinding(access, row, signal, caller, operation, check));
}

async function describeContractOnBinding(
  access: WebSocketAccess, row: ReturnType<typeof getConnectionRow>,
  signal: AbortSignal, caller: Caller | undefined, operation: string | undefined, checkBinding: () => void,
) {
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
    return normalizePeerContract(view);
  }
  const { conn, service } = loadConnection(access.user.id, row.id),
    definition = service.contracts;
  if (!definition) throw new HttpError(501, "contract_not_supported");
  const names = (await definition.available(conn)).filter((n) =>
    bindLegacyOperation(definition, n) !== undefined,
  );
  checkBinding();
  if (operation && !names.includes(operation))
    throw new HttpError(403, "operation_not_available");
  access.check(row.id);
  const reads = hasEventRead(definition, names);
  const filesystem = names.map(legacyOperation).find((entry) => entry?.operation.policy === "filesystem-v1");
  const filesystemRevision = filesystem?.contract.selector.revision;
  const view: ContractView = {
    version: 1,
    ...(filesystemRevision !== undefined ? { filesystem: { version: 1 as const, revision: filesystemRevision } } : {}),
    changes: {
      native: reads && typeof definition.watch === "function",
      reconciliation: reads && typeof definition.collect === "function",
    },
    operations: await Promise.all(
      names
        .filter((n) => !operation || n === operation)
        .map(async (name) => {
          const { handler: op, operation } = bindLegacyOperation(definition, name)!;
          return {
            name,
            category: operation.category,
            readOnly: operation.effect === "read",
            inputSchema: operation.inputSchema,
            outputSchema: operation.outputSchema,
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
  return withContractBinding(row, check =>
    authorizeFilesystemOnBinding(access, row, operation, args, signal, forwardedScope, check));
}

async function authorizeFilesystemOnBinding(
  access: WebSocketAccess, row: ReturnType<typeof getConnectionRow>, operation: string,
  args: any, signal: AbortSignal, forwardedScope: string | undefined, checkBinding: () => void,
) {
  if (signal.aborted) throw new HttpError(499, "request_cancelled");
  const descriptor = legacyOperation(operation)?.operation;
  if (descriptor?.policy !== "filesystem-v1") throw new HttpError(400, "invalid_contract_arguments");
  validate(descriptor.inputSchema, args);
  const callerScope = filesystemScope(access, row.id, forwardedScope);
  if (row.peer_id) {
    await requestPeer(row.peer_id, access.user.id, "contracts", {
      connection: row.remote_connection_id, action: "authorize", operation, arguments: args, callerScope,
    }, 120000, signal);
  } else {
    const { conn, service } = loadConnection(access.user.id, row.id);
    if (!(await service.contracts?.available(conn))?.includes(operation)) throw new HttpError(403, "operation_not_available");
    const op = bindLegacyOperation(service.contracts!, operation)?.handler;
    if (!op?.authorize) throw new HttpError(502, "invalid_contract_response");
    validate(op.inputSchema, args);
    if (op.inputConstraints) validate(await op.inputConstraints(conn), args);
    checkBinding();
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
  return withContractBinding(row, check =>
    callContractOnBinding(access, row, input, signal, caller, auth, forwardedScope, check));
}

async function callContractOnBinding(
  access: WebSocketAccess, row: ReturnType<typeof getConnectionRow>, input: any, signal: AbortSignal,
  caller: Caller | undefined, auth: Pick<ContractCollectors, "state" | "pauseAuthentication">,
  forwardedScope: string | undefined, checkBinding: () => void,
): Promise<{ status: 200 | 202; result: any }> {
  const binding = typeof input?.operation === "string" && legacyOperation(input.operation);
  if (!binding) throw badRequest("Operation required");
  const descriptor = binding.operation;
  const readOnly = descriptor.effect === "read";
  const filesystem = descriptor.policy === "filesystem-v1";
  const durable = descriptor.effect === "durable";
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
  if (!op || op.readOnly !== readOnly || op.category !== descriptor.category)
    throw new HttpError(502, "invalid_contract_response");
  const args = input.arguments ?? {};
  validate(descriptor.inputSchema, args);
  validate(op.inputConstraints, args);
  if (filesystem) filesystemValue(input.operation, args);
  const scope = filesystem ? filesystemScope(access, row.id, forwardedScope) : "";
  const key = filesystem && durable && typeof input.idempotencyKey === "string"
    ? sha256(JSON.stringify([scope, input.idempotencyKey])) : input.idempotencyKey;
  const checkAccess = () => authorizeFilesystem(access, row.id, input.operation, args, signal, forwardedScope);
  if (filesystem) await checkAccess();
  access.check(row.id);
  checkBinding();
  const store = new ContractStore(db);
  if (!readOnly) {
    if (auth.state(row.id).status === "auth_required")
      throw new HttpError(409, "authentication_required");
    if (durable && typeof input.idempotencyKey !== "string")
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
      checkBinding();
      return { status: filesystem && prior.status === "uncertain" ? 202 : 200, result: prior };
    }
  }
  let completed = false;
  try {
    let result: any,
      status: 200 | 202 = 200;
    let providerOutputSchema: Record<string, unknown> | undefined;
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
        definition = service.contracts;
      const live = definition && bindLegacyOperation(definition, input.operation);
      if (!definition || !live || !(await definition.available(conn)).includes(input.operation))
        throw new HttpError(403, "operation_not_available");
      const handler = live.handler;
      providerOutputSchema = handler.outputSchema;
      access.check(row.id);
      checkBinding();
      const upload = input.operation.startsWith("filesystem.uploads.");
      if (upload) plugins.retainUploadBinding(row.service_id);
      try {
        result = await handler.invoke(args, {
          connection: conn,
          signal,
          idempotencyKey: durable ? key : undefined,
          ...(filesystem ? { callerScope: scope } : {}),
          checkAccess: async () => {
            if (filesystem) await checkAccess();
            if (signal.aborted) throw new HttpError(499, "request_cancelled");
            access.check(row.id);
            checkBinding();
          },
          request: async (request) => {
            const beforeSend = () => {
              if (signal.aborted) throw new HttpError(499, "request_cancelled");
              access.check(row.id);
              checkBinding();
            };
            beforeSend();
            return (await execute(access.user, row.id, request, signal, undefined, beforeSend)).response;
          },
        });
      } finally {
        if (upload) plugins.retainUploadBinding(row.service_id);
      }
    }
    completed = true;
    if (durable) result = receipt(result);
    if (filesystem) {
      await checkAccess();
      filesystemEnvelope({ status, result }, true);
    }
    validate(descriptor.outputSchema, result, true);
    if (providerOutputSchema) validate(providerOutputSchema, result, true);
    if (filesystem) filesystemValue(input.operation, result, true, args);
    if (durable) store.receipt(row.id, key, result);
    return { status, result };
  } catch (error: any) {
    checkBinding();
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
      if (!readOnly) return { status: 202, result: { status: "uncertain" } };
      const code = error?.code ?? error?.message;
      if (Object.hasOwn(filesystemErrors, code)) throw new HttpError(filesystemErrors[code], code);
      if (code === "invalid_contract_response") throw new HttpError(502, code);
      throw new HttpError(503, "source_unavailable");
    }
    if (!readOnly) return { status: 202, result: { status: "uncertain" } };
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
