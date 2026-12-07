import { legacyOperation } from "./registry.ts";
import { CONTRACT_BINDINGS_FEATURE, FILESYSTEM_PEER_FEATURE, OWNER_FOLDER_GRANTS_FEATURE } from "../peer-protocol.ts";
import { folderPeerGrantRevision, managedFolder, proveFolderAccess } from "../folder-root-access.ts";
import { receivedFolderBinding, receivedFolderLabel, receivedFolderPeerRevision } from "../received-folder-grants.ts";
import { peerConnection } from "../peers.ts";
import { getConnectionRow } from "../connections.ts";
import { refreshPeerContract } from "./relay.ts";
import { config } from "../config.ts";
import { db } from "../db.ts";
import type { WebSocketAccess } from "../websocket-access.ts";
import type { Caller } from "../audit.ts";
import { record } from "../audit.ts";
import { HttpError, badRequest } from "../http.ts";
import { onConnectionChange } from "../connection-events.ts";
import { onAccessChange } from "../access-events.ts";
import { onPeersChanged } from "../peer-settings.ts";
import { ContractStore, ACTIVITY_LEASE, IDLE_GRACE } from "./store.ts";
import { authorizeFilesystem, callContract, contractFailure, describeContract } from "./engine.ts";
import { bindActivity, collectors, pushSources } from "./service.ts";
function owned(access: WebSocketAccess, id: unknown, connection: string) {
  if (typeof id !== "string") throw badRequest("Subscription required");
  const store = new ContractStore(db);
  const s = store.subscription(access.user.id, id);
  const row = db
    .prepare("SELECT principal FROM contract_subscription_access WHERE id=?")
    .get(id) as any;
  if (
    row?.principal !== access.principal ||
    s.connections.length !== 1 ||
    s.connections[0] !== connection
  )
    throw new HttpError(404, "subscription_not_found");
  access.check(connection);
  return s;
}
export async function handleContractPeer(
  access: WebSocketAccess,
  connection: string,
  payload: any,
  signal: AbortSignal,
  caller: Caller,
  features: readonly string[],
  operationName: string | undefined,
) {
  if (!config.sharedContracts)
    throw new HttpError(501, "contract_peer_upgrade_required");
  const store = new ContractStore(db);
  access.check(connection);
  try {
    const row = getConnectionRow(access.user.id, connection);
    const managed = row.peer_id
      ? peerConnection(row.user_id, row.peer_id, row.remote_connection_id).ownerFolderGrant === true
      : !!managedFolder(connection);
    if (managed) {
      if (!["folder-metadata", "describe", "authorize", "call"].includes(payload.action))
        throw new HttpError(403, "operation_not_available");
      if (!access.peerId || !access.ownerFolderEdge || !features.includes(OWNER_FOLDER_GRANTS_FEATURE) ||
          !features.includes(CONTRACT_BINDINGS_FEATURE)) throw new HttpError(501, "contract_peer_upgrade_required");
      const revision = row.peer_id
        ? receivedFolderPeerRevision(row.id, access.peerId, receivedFolderBinding(peerConnection(row.user_id, row.peer_id, row.remote_connection_id)))
        : folderPeerGrantRevision(connection, access.peerId);
      if (!revision || ((row.peer_id || payload.action === "folder-metadata" || payload.ownerFolderRevision !== undefined) &&
          payload.ownerFolderRevision !== revision)) throw new HttpError(403, "operation_not_available");
      if (payload.action === "folder-metadata") {
        const upstream = row.peer_id ? await receivedFolderLabel(access, row, signal) : undefined;
        const label = row.peer_id ? (upstream?.current() ? upstream.label : undefined)
          : proveFolderAccess(access, connection, undefined, false, true).label;
        if (!label || signal.aborted) throw new HttpError(403, "operation_not_available");
        return { revision, label };
      }
    } else if (payload.action === "folder-metadata") {
      throw new HttpError(403, "operation_not_available");
    }
    const upgraded = features.includes(CONTRACT_BINDINGS_FEATURE);
    if (!upgraded && (payload.binding !== undefined || payload.bindingRoute !== undefined ||
        payload.contract !== undefined || payload.input?.contract !== undefined))
      throw new HttpError(501, "contract_peer_upgrade_required");
    if (upgraded && ["authorize", "call"].includes(payload.action) && !payload.binding)
      throw new HttpError(409, "contract_missing");
    switch (payload.action) {
      case "authorize":
        await authorizeFilesystem(access, connection, operationName!, payload.arguments, signal, payload.callerScope, payload.contract, payload.binding);
        return { authorized: true, binding: payload.binding };
      case "describe": {
        const view = await describeContract(
          access,
          connection,
          signal,
          caller,
          operationName,
          payload.contract,
          payload.bindingRoute,
        );
        const operation = typeof operationName === "string" && legacyOperation(operationName)?.operation;
        if (operation && operation.effect !== "read" && collectors().state(connection).status === "auth_required")
          throw new HttpError(409, "authentication_required");
        if (upgraded) return view;
        const operations = view.operations
          .filter(op => op.category !== "filesystem" || features.includes(FILESYSTEM_PEER_FEATURE))
          .map(({ contract: _, legacyOnly: _legacy, bindingRevision: _revision, ...op }) => op);
        const { filesystem, ...rest } = view;
        return { ...rest, operations, ...(operations.some(op => op.category === "filesystem") ? { filesystem } : {}) };
      }
      case "call": {
        const started = Date.now();
        let status = 500;
        try {
          const r = await callContract(
            access,
            connection,
            { ...payload.input, operation: operationName },
            signal,
            caller,
            collectors(),
            payload.callerScope,
            payload.binding,
          );
          status = r.status;
          return { ...r, binding: payload.binding };
        } catch (error) {
          status = contractFailure(error).status;
          throw error;
        } finally {
          record({
            userId: access.user.id,
            caller,
            connection: {
              id: connection,
              name: connection,
              serviceId: "contracts",
            },
            method: "CONTRACT",
            status,
            durationMs: Date.now() - started,
          });
        }
      }
      case "open": {
        if (
          typeof payload.clientKey !== "string" ||
          !payload.clientKey ||
          payload.clientKey.length > 128
        )
          throw badRequest("Client key required");
        const existing = db
          .prepare(
            "SELECT id FROM contract_subscription_access WHERE principal=? AND client_key=?",
          )
          .get(access.principal, payload.clientKey) as any;
        if (existing) {
          owned(access, existing.id, connection);
          return { id: existing.id, cursor: store.head() };
        }
        const sub = store.create(access.user.id, [connection]);
        bindActivity(access.user.id, sub.id, access.principal);
        db.prepare(
          "UPDATE contract_subscription_access SET client_key=? WHERE id=?",
        ).run(payload.clientKey, sub.id);
        return sub;
      }
      case "refresh": {
        owned(access, payload.id, connection);
        const row = getConnectionRow(access.user.id, connection);
        return row.peer_id
          ? refreshPeerContract(connection, row, access, signal)
          : collectors().refresh(connection, true);
      }
      case "activity": {
        const s = owned(access, payload.id, connection);
        const active = payload.activeForMs,
          poll = payload.pollForMs;
        if (
          !Number.isFinite(active) ||
          !Number.isFinite(poll) ||
          active < 0 ||
          active > ACTIVITY_LEASE ||
          poll < active ||
          poll > ACTIVITY_LEASE + IDLE_GRACE
        )
          throw badRequest("Invalid activity lease");
        db.prepare(
          "UPDATE contract_subscriptions SET active_until=?,poll_until=? WHERE id=?",
        ).run(Date.now() + active, Date.now() + poll, s.id);
        bindActivity(access.user.id, s.id, access.principal);
        await pushSources().tick();
        return { saved: true };
      }
      case "close": {
        const s = owned(access, payload.id, connection);
        store.remove(access.user.id, s.id);
        await pushSources().tick();
        return { deleted: true };
      }
      case "read": {
        const s = owned(access, payload.id, connection);
        const cursor = payload.cursor;
        if (!Number.isSafeInteger(cursor)) throw badRequest("Invalid cursor");
        let wake!: () => void;
        const pending = new Promise<void>((r) => (wake = r));
        const off = store.onChange(() => wake()),
          accessOff = onAccessChange(() => wake()),
          peerOff = onPeersChanged(() => wake()),
          connOff = onConnectionChange(() => wake());
        const timer = setTimeout(() => wake(), 20000);
        const aborted = () => wake();
        signal.addEventListener("abort", aborted, { once: true });
        try {
          let page = store.read(access.user.id, s.id, cursor, 100);
          if (
            !page.events.length &&
            !signal.aborted &&
            collectors().state(connection).status !== "auth_required"
          ) {
            await pending;
            owned(access, s.id, connection);
            page = store.read(access.user.id, s.id, cursor, 100);
          }
          return { ...page, source: collectors().state(connection) };
        } finally {
          clearTimeout(timer);
          off();
          accessOff();
          peerOff();
          connOff();
          signal.removeEventListener("abort", aborted);
        }
      }
      default:
        throw badRequest("Unknown contract peer action");
    }
  } catch (error) {
    const f = contractFailure(error);
    throw Object.assign(new HttpError(f.status, f.code), {
      code: f.code,
      ...((error as any)?.definitive === true ? { definitive: true } : {}),
      ...(f.size ? { size: f.size } : {}),
      ...(f.retryAfterMs ? { retryAfterMs: f.retryAfterMs } : {}),
    });
  }
}
