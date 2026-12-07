import { beginFolderPublication, recoverFolderReceipt, folderPeerGrantRevision, managedFolder, proveFolderAccess } from '../folder-root-access.ts';
import { plugins } from "../plugins/manager.ts";
import { isDeepStrictEqual } from "node:util";
import { negotiatePeer, selectOperation, type BindingPin } from "./negotiation.ts";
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
import type { ContractSelector } from "./registry.ts";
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
  contract?: ContractSelector;
  legacyOnly?: true;
  bindingRevision?: string;
}
export interface ContractView {
  ownerFolderGrant?: true;
  ownerFolderRevision?: string;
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
  selector?: unknown,
  expectedRoute?: unknown,
): Promise<ContractView> {
  const row = getConnectionRow(access.user.id, ref);
  access.check(row.id);
  return withContractBinding(row, async check =>
    (await prepareBinding(access, row, signal, check, caller, operation, selector, expectedRoute)).view);
}

async function prepareBinding(
  access: WebSocketAccess, row: ReturnType<typeof getConnectionRow>, signal: AbortSignal, checkBinding: () => void, caller?: Caller,
  operation?: string, selector?: unknown, expectedRoute?: unknown,
) {
  access.check(row.id);
  if (operation !== undefined && typeof operation !== "string")
    throw badRequest("Operation required");
  const selected = operation ? selectOperation(operation, selector) : undefined;
  if (selector !== undefined && !selected) throw badRequest("Operation required");
  if (row.peer_id) {
    const peer = await negotiatePeer(access, row, signal, caller, operation, selector === undefined ? undefined : selected?.contract.selector);
    if (selector !== undefined && !isDeepStrictEqual(peer.view.operations[0]?.contract, selected?.contract.selector))
      throw new HttpError(409, "contract_mismatch");
    const route = [...peer.route, instanceId()];
    if (expectedRoute !== undefined && !isDeepStrictEqual(route, expectedRoute))
      throw new HttpError(501, "contract_peer_upgrade_required");
    const view = peer.downstreamFolderRevision && peer.view.ownerFolderGrant
      ? { ...peer.view, ownerFolderRevision: peer.downstreamFolderRevision }
      : peer.view;
    return { view, check: peer.check, route, remote: peer };
  }
  const route = [instanceId()];
  if (expectedRoute !== undefined && !isDeepStrictEqual(route, expectedRoute))
    throw new HttpError(501, "contract_peer_upgrade_required");
  const managed = managedFolder(row.id);
  if (managed && selected && selected.operation.policy !== "filesystem-v1") throw new HttpError(403, "operation_not_available");
  const needsWrite = !!selected && (selected.operation.effect !== "read" || operation === "filesystem.uploads.get");
  const folderProof = managed ? proveFolderAccess(access, row.id, undefined, needsWrite, true) : undefined;
  const folderIncarnation = () => {
    const { rootId, incarnation } = proveFolderAccess(access, row.id, undefined, needsWrite, true);
    return [rootId, incarnation];
  };
  const localRevision = (current: any) => sha256(JSON.stringify([current.id, current.service_id, current.method_id, current.account_id, current.credential_id, current.binding_revision,
    ...(folderProof ? [folderIncarnation()] : []),
  ]));
  const bindingRevision = localRevision(row);
  const { conn, service } = loadConnection(access.user.id, row.id),
    definition = service.contracts;
  if (!definition) throw new HttpError(501, "contract_not_supported");
  if (folderProof) conn.managedFolder = { rootId: folderProof.rootId, revision: folderProof.revision, allowWrite: folderProof.mode === "read-write" };
  const names = (await definition.available(conn)).filter((n) =>
    bindLegacyOperation(definition, n) !== undefined &&
      (!folderProof || (legacyOperation(n)?.operation.policy === "filesystem-v1" &&
        (folderProof.mode === "read-write" || (legacyOperation(n)?.operation.effect === "read" && n !== "filesystem.uploads.get")))),
  );
  checkBinding();
  if (operation && !names.includes(operation))
    throw new HttpError(403, "operation_not_available");
  access.check(row.id);
  if (selector !== undefined &&
      !isDeepStrictEqual(bindLegacyOperation(definition, operation!)?.contract.selector, selected?.contract.selector))
    throw new HttpError(409, "contract_mismatch");
  const reads = hasEventRead(definition, names);
  const filesystem = names.map(legacyOperation).find((entry) => entry?.operation.policy === "filesystem-v1");
  const filesystemRevision = filesystem?.contract.selector.revision;
  const view: ContractView = {
    version: 1,
    ...(folderProof && access.peerId ? { ownerFolderGrant: true as const,
      ownerFolderRevision: folderPeerGrantRevision(row.id, access.peerId) } : {}),
    ...(filesystemRevision !== undefined ? { filesystem: { version: 1 as const, revision: filesystemRevision } } : {}),
    changes: {
      native: reads && typeof definition.watch === "function",
      reconciliation: reads && typeof definition.collect === "function",
    },
    operations: await Promise.all(
      names
        .filter((n) => !operation || n === operation)
        .map(async (name) => {
          const { handler: op, operation, contract } = bindLegacyOperation(definition, name)!;
          return {
            name,
            contract: contract.selector,
            bindingRevision,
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
  const check = () => {
    access.check(row.id);
    checkBinding();
    if (signal.aborted) throw new HttpError(499, "request_cancelled");
    if (localRevision(getConnectionRow(access.user.id, row.id)) !== bindingRevision ||
        loadConnection(access.user.id, row.id).service.contracts !== definition)
      throw new HttpError(409, "contract_mismatch");
  };
  check();
  return { view, check, route, local: { conn, definition }, folderProof };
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
function bindingPin(view: OperationView, contract: ContractSelector, route: string[]): BindingPin {
  return { contract, legacyOnly: view.legacyOnly === true, route, ...(view.bindingRevision ? { bindingRevision: view.bindingRevision } : {}) };
}
function assertBinding(expected: unknown, pin: BindingPin) {
  if (expected !== undefined && !isDeepStrictEqual(expected, pin))
    throw new HttpError(409, "contract_mismatch");
}
/** Check every hop even when a gateway already has the final receipt. No effects or receipts here. */
export async function authorizeFilesystem(access: WebSocketAccess, ref: string, operation: string, args: any, signal: AbortSignal, forwardedScope?: string, selector?: unknown, expected?: BindingPin) {
  const row = getConnectionRow(access.user.id, ref);
  access.check(row.id);
  return withContractBinding(row, check =>
    authorizeFilesystemOnBinding(access, row, operation, args, signal, forwardedScope, selector, expected, check));
}

async function authorizeFilesystemOnBinding(
  access: WebSocketAccess, row: ReturnType<typeof getConnectionRow>, operation: string,
  args: any, signal: AbortSignal, forwardedScope: string | undefined, selector: unknown, expected: BindingPin | undefined, checkBinding: () => void,
) {
  if (signal.aborted) throw new HttpError(499, "request_cancelled");
  const binding = typeof operation === "string" ? selectOperation(operation, selector) : undefined;
  const descriptor = binding?.operation;
  if (descriptor?.policy !== "filesystem-v1") throw new HttpError(400, "invalid_contract_arguments");
  validate(descriptor.inputSchema, args);
  const callerScope = filesystemScope(access, row.id, forwardedScope);
  const prepared = await prepareBinding(access, row, signal, checkBinding, undefined, operation, selector, expected?.route);
  const view = prepared.view.operations[0];
  const pin = bindingPin(view, binding!.contract.selector, prepared.route);
  assertBinding(expected, pin);
  prepared.check();
  if (prepared.folderProof) proveFolderAccess(access, row.id, args?.rootId,
    descriptor.effect !== "read" || operation === "filesystem.uploads.get", operation === "filesystem.roots.list");
  if (prepared.remote) {
    const sent = prepared.remote.upgraded ? { ...pin, route: prepared.remote.route } : undefined;
    const response = await requestPeer<{ authorized: true; binding?: BindingPin }>(row.peer_id, access.user.id, "contracts", {
      connection: row.remote_connection_id, action: "authorize", operation, arguments: args, callerScope,
      contract: selector, binding: sent,
      ...(prepared.remote.ownerFolderRevision ? { ownerFolderRevision: prepared.remote.ownerFolderRevision } : {}),
    }, 120000, signal);
    if (response?.authorized !== true || (sent && !isDeepStrictEqual(response.binding, sent)))
      throw new HttpError(502, "invalid_contract_response");
  } else {
    const { conn, definition } = prepared.local;
    const op = bindLegacyOperation(definition, operation)?.handler;
    if (!op?.authorize) throw new HttpError(502, "invalid_contract_response");
    validate(view.inputConstraints, args);
    prepared.check();
    await op.authorize(args, { connection: conn, signal, callerScope });
  }
  prepared.check();
}
export async function callContract(
  access: WebSocketAccess,
  ref: string,
  input: any,
  signal: AbortSignal,
  caller: Caller | undefined,
  auth: Pick<ContractCollectors, "state" | "pauseAuthentication">,
  forwardedScope?: string,
  expected?: BindingPin,
): Promise<{ status: 200 | 202; result: any }> {
  const row = getConnectionRow(access.user.id, ref);
  access.check(row.id);
  return withContractBinding(row, check =>
    callContractOnBinding(access, row, input, signal, caller, auth, forwardedScope, expected, check));
}

async function callContractOnBinding(
  access: WebSocketAccess, row: ReturnType<typeof getConnectionRow>, input: any, signal: AbortSignal,
  caller: Caller | undefined, auth: Pick<ContractCollectors, "state" | "pauseAuthentication">,
  forwardedScope: string | undefined, expected: BindingPin | undefined, checkBinding: () => void,
): Promise<{ status: 200 | 202; result: any }> {
  const binding = typeof input?.operation === "string" && selectOperation(input.operation, input.contract);
  if (!binding) throw badRequest("Operation required");
  const descriptor = binding.operation;
  const readOnly = descriptor.effect === "read";
  const filesystem = descriptor.policy === "filesystem-v1";
  const durable = descriptor.effect === "durable";
  if (Buffer.byteLength(JSON.stringify(input)) > 1024 * 1024)
    throw new HttpError(413, "body_too_large");
  const prepared = await prepareBinding(access, row, signal, checkBinding, caller, input.operation, input.contract, expected?.route);
  const op = prepared.view.operations.find((o) => o.name === input.operation);
  if (!op || op.readOnly !== readOnly || op.category !== descriptor.category)
    throw new HttpError(502, "invalid_contract_response");
  const pin = bindingPin(op, binding.contract.selector, prepared.route);
  assertBinding(expected, pin);
  const args = input.arguments ?? {};
  validate(descriptor.inputSchema, args);
  validate(op.inputConstraints, args);
  if (filesystem) filesystemValue(input.operation, args);
  const scope = filesystem ? filesystemScope(access, row.id, forwardedScope) : "";
  const key = filesystem && durable && typeof input.idempotencyKey === "string"
    ? sha256(JSON.stringify([scope, input.idempotencyKey])) : input.idempotencyKey;
  const checkAccess = () => authorizeFilesystem(access, row.id, input.operation, args, signal, forwardedScope, input.contract, pin);
  if (filesystem) await checkAccess();
  prepared.check();
  const store = new ContractStore(db);
  let publication: ReturnType<typeof beginFolderPublication> | undefined;
  const reservePublication = () => {
    const live = proveFolderAccess(access, row.id, args.rootId, true);
    publication = beginFolderPublication(row.id, live, access.principal, input.operation, durable ? key : undefined);
  };
  if (!readOnly) {
    if (auth.state(row.id).status === "auth_required")
      throw new HttpError(409, "authentication_required");
    if (durable && typeof input.idempotencyKey !== "string")
      throw badRequest("Idempotency key required");
    if (filesystem && durable && (!input.idempotencyKey || input.idempotencyKey.length > 128))
      throw new HttpError(400, "invalid_idempotency_key");
    const intent = () => store.intent(row.id, key, {
      operation: input.operation,
      arguments: args,
    }, pin.bindingRevision ? sha256(JSON.stringify([
      pin.contract, pin.route, pin.bindingRevision, row.peer_id, row.remote_connection_id, descriptor.policy,
    ])) : undefined, prepared.local && prepared.folderProof ? reservePublication : undefined);
    let prior = durable ? intent() : null;
    if (prior?.kind === "existing" && prepared.local && prepared.folderProof && prior.proven) {
      await recoverFolderReceipt(row.id, key, prepared.check);
      prior = intent();
    }
    if (prior?.kind === "existing") {
      prepared.check();
      // Legacy describe and authorize do not attest current mutation authentication.
      if (pin.legacyOnly || !prior.proven)
        return { status: 202, result: { status: "uncertain" } };
      const outcome = prior.outcome;
      if (!outcome || typeof outcome !== "object" || Array.isArray(outcome))
        return { status: 202, result: { status: "uncertain" } };
      const previous = outcome as Record<string, unknown>;
      if (filesystem) {
        await checkAccess();
        if (previous.httpStatus) {
          const rejection = filesystemRejection({ ...previous, definitive: true });
          if (previous.status === "rejected" && rejection?.httpStatus === previous.httpStatus)
            throw rejectionError(rejection!);
          return { status: 202, result: { status: "uncertain" } };
        }
      }
      prepared.check();
      if (previous.status === "uncertain") return { status: filesystem || input.contract !== undefined ? 202 : 200, result: { status: "uncertain" } };
      try {
        const result = receipt(previous);
        validate(descriptor.outputSchema, result, true);
        if (prepared.local) {
          const handler = bindLegacyOperation(prepared.local.definition, input.operation)!.handler;
          validate(handler.outputSchema, result, true);
        }
        if (filesystem) filesystemValue(input.operation, result, true, args);
        return { status: 200, result };
      } catch {
        return { status: 202, result: { status: "uncertain" } };
      }
    }
  }
  let completed = false;
  let publicationAuthorized = false;
  let finishPublication: (() => unknown) | undefined = publication?.finish;
  const recordOutcome = (outcome: unknown) => {
    if (!finishPublication) {
      if (durable) store.receipt(row.id, key, outcome);
      return;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      if (durable) store.receipt(row.id, key, outcome);
      finishPublication();
      db.exec("COMMIT");
      finishPublication = undefined;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  try {
    let result: any,
      status: 200 | 202 = 200;
    let providerOutputSchema: Record<string, unknown> | undefined;
    if (prepared.remote) {
      prepared.check();
      const sent = prepared.remote.upgraded ? { ...pin, route: prepared.remote.route } : undefined;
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
          binding: sent,
          caller,
          ...(filesystem ? { callerScope: scope } : {}),
          ...(prepared.remote.ownerFolderRevision ? { ownerFolderRevision: prepared.remote.ownerFolderRevision } : {}),
        },
        120000,
        signal,
      );
      if (!response || ![200, 202].includes(response.status) || (sent && !isDeepStrictEqual(response.binding, sent)))
        throw new HttpError(502, "invalid_contract_response");
      result = response.result;
      status = response.status;
    } else {
      const { conn, definition } = prepared.local;
      const handler = bindLegacyOperation(definition, input.operation)!.handler;
      providerOutputSchema = handler.outputSchema;
      prepared.check();
      const upload = input.operation.startsWith("filesystem.uploads.");
      if (upload) plugins.retainUploadBinding(row.service_id);
      if (prepared.folderProof && !readOnly && !publication) {
        reservePublication();
        finishPublication = publication!.finish;
      }
      try {
        result = await handler.invoke(args, {
          connection: conn,
          signal,
          idempotencyKey: durable ? key : undefined,
          ...(publication ? { publicationId: publication.id } : {}),
          ...(filesystem ? { callerScope: scope } : {}),
          checkAccess: async () => {
            if (filesystem) await checkAccess();
            prepared.check();
            if (!publicationAuthorized) publication?.authorizeDispatch();
            publicationAuthorized = true;
          },
          request: async (request) => {
            prepared.check();
            return (await execute(access.user, row.id, request, signal, undefined, prepared.check)).response;
          },
        });
      } catch (error: any) {
        if (finishPublication) {
          const rejection = filesystemRejection(error);
          // A rejected publication can still own a private stage: preparation's
          // reply or discard may have failed. Retain the admission for verified
          // recovery even when the client outcome is already definitive.
          if (durable && (!publicationAuthorized || rejection))
            store.receipt(row.id, key, rejection ?? { status: "uncertain" });
        }
        throw error;
      } finally {
        if (upload) plugins.retainUploadBinding(row.service_id);
      }
    }
    completed = true;
    if (prepared.folderProof && input.operation === "filesystem.roots.list") {
      const proof = proveFolderAccess(access, row.id, undefined, false, true);
      validate(descriptor.outputSchema, result, true);
      result = { ...result, items: result.items.filter((item: any) => item.rootId === proof.rootId).map((item: any) => ({
        ...item, name: proof.label, mode: proof.mode,
        ...(proof.mode === "read-only" ? {
          operations: item.operations.filter((operation: string) => legacyOperation(operation)?.operation.effect === "read" && operation !== "filesystem.uploads.get"),
          capabilities: { ...item.capabilities, renameKinds: [], uploadDispositions: [] },
        } : {}),
      })) };
    }
    if (durable) result = receipt(result);
    if (filesystem) filesystemEnvelope({ status, result }, true);
    validate(descriptor.outputSchema, result, true);
    if (providerOutputSchema) validate(providerOutputSchema, result, true);
    if (filesystem) filesystemValue(input.operation, result, true, args);
    const managedPublication = !!finishPublication;
    if (managedPublication && !publicationAuthorized) throw new HttpError(502, "invalid_contract_response");
    if (managedPublication && result?.status === "uncertain") status = 202;
    if (managedPublication && status === 200) recordOutcome(result);
    if (filesystem) await checkAccess();
    prepared.check();
    if (!managedPublication && durable) store.receipt(row.id, key, result);
    return { status, result };
  } catch (error: any) {
    checkBinding();
    if (terminalAuthenticationError(error) || error?.status === 401)
      auth.pauseAuthentication(row.id);
    if (filesystem) {
      access.check(row.id);
      const rejection = filesystemRejection(error);
      if (rejection && !completed) {
        prepared.check();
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
    contract_missing: 409,
    contract_mismatch: 409,
    invalid_contract_selector: 400,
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
