import { peerEventCategories } from "./peer-view.ts";
import { randomUUID } from "node:crypto";
import { db } from "../db.ts";
import { getPeer, requestPeer } from "../peers.ts";
import { peerRoute } from "../peer-protocol.ts";
import { sha256 } from "../crypto.ts";
import { HttpError } from "../http.ts";
import type { WebSocketAccess } from "../websocket-access.ts";
import type { Caller } from "../audit.ts";
import type { PushSource } from "./push.ts";
import { ContractStore } from "./store.ts";
import { negotiatePeer } from "./negotiation.ts";
interface Lease {
  user: any;
  activeForMs: number;
  pollForMs: number;
}
interface Checkpoint {
  instance: string;
  connection: string;
  id: string;
  cursor: number;
  generation: string;
}
function caller(connection: string): Caller {
  return {
    source: "call",
    tokenId: "contract-relay:" + connection,
    tokenName: "Contract relay",
    ip: null,
    userAgent: null,
  };
}
function parsed(
  raw: string | undefined,
  instance: string,
  connection: string,
): Checkpoint | undefined {
  try {
    const p = raw ? JSON.parse(raw) : null;
    if (
      p &&
      p.instance === instance &&
      p.connection === connection &&
      typeof p.id === "string" &&
      p.id.length <= 100 &&
      Number.isSafeInteger(p.cursor) &&
      p.cursor >= 0 &&
      typeof p.generation === "string" &&
      p.generation.length <= 100
    )
      return p;
  } catch {}
}
export function peerContractSource(
  connection: string,
  row: any,
  lease: () => Lease,
): PushSource {
  return {
    check() {
      lease();
    },
    watch: (_checkpoint, publish, signal) =>
      peerRoute.exit(async () => {
        const relayUser = lease().user;
        const owner = getPeer(row.peer_id).remoteInstanceId;
        if (typeof owner !== "string") throw new HttpError(503, "peer_offline");
        const rpc = (action: string, data: any = {}, abort = signal) => {
          checkBinding();
          const current = lease();
          return requestPeer<any>(
            row.peer_id,
            current.user.id,
            "contracts",
            {
              connection: row.remote_connection_id,
              action,
              caller: caller(connection),
              ...data,
            },
            30000,
            abort,
          );
        };
        const { view: description, check: checkBinding } = await negotiatePeer({
          user: relayUser, check: () => { lease(); },
        }, row, signal, caller(connection));
        const categories = peerEventCategories(description);
        if (
          !categories.length ||
          (description.changes.native !== true && description.changes.reconciliation !== true)
        )
          throw Object.assign(Error("watch_not_supported"), { code: "watch_not_supported" });
        let state = parsed(_checkpoint, owner, row.remote_connection_id);
        let nextRenew = 0;
        async function open(resync: boolean) {
          const previous = state;
          const sub = await rpc("open", {
            clientKey: sha256(JSON.stringify(["relay", connection])),
          });
          if (typeof sub.id !== "string" || !Number.isSafeInteger(sub.cursor))
            throw new HttpError(502, "invalid_contract_response");
          state = {
            instance: owner,
            connection: row.remote_connection_id,
            id: sub.id,
            cursor: resync || !previous ? sub.cursor : previous.cursor,
            generation:
              resync || !previous ? randomUUID() : previous.generation,
          };
          nextRenew = 0;
          await publish({
            events:
              resync || !previous
                ? categories.map((category) => ({
                    sourceId: `peer:${state!.generation}:resync:${category}`,
                    event: {
                      category,
                      type: "resync.required",
                      resourceType: "scope",
                    },
                  }))
                : [],
            checkpoint: JSON.stringify(state),
          });
        }
        try {
          if (!state) await open(true);
          while (!signal.aborted) {
            try {
              if (Date.now() >= nextRenew) {
                const activity = lease();
                await rpc("activity", {
                  id: state!.id,
                  activeForMs: activity.activeForMs,
                  pollForMs: activity.pollForMs,
                });
                nextRenew = Date.now() + 20000;
              }
              const page = await rpc("read", {
                id: state!.id,
                cursor: state!.cursor,
              });
              checkBinding();
              if (
                !Array.isArray(page.events) ||
                !Number.isSafeInteger(page.cursor) ||
                page.cursor < state!.cursor
              )
                throw new HttpError(502, "invalid_contract_response");
              if (page.events.length || page.cursor !== state!.cursor) {
                const next = { ...state!, cursor: page.cursor };
                await publish({
                  events: page.events
                    .filter((event: any) => categories.includes(event?.category))
                    .map((event: any) => {
                      if (typeof event.id !== "string" || !/^\d+$/.test(event.id))
                        throw new HttpError(502, "invalid_contract_response");
                      return {
                        sourceId: `peer:${state!.generation}:${event.id}`,
                        event,
                      };
                    }),
                  checkpoint: JSON.stringify(next),
                });
                state = next;
              }
              if (page.source?.status === "auth_required")
                throw Object.assign(Error("authentication_required"), {
                  code:
                    page.source.error === "access_revoked"
                      ? "access_revoked"
                      : "authentication_required",
                });
            } catch (error: any) {
              if (signal.aborted) throw error;
              if (error?.code === "subscription_not_found") {
                await open(false);
                continue;
              }
              if (error?.code === "invalid_cursor") {
                try {
                  await rpc("close", { id: state!.id });
                } catch {}
                await open(true);
                continue;
              }
              throw error;
            }
          }
        } finally {
          if (state) {
            try {
              await requestPeer(
                row.peer_id,
                relayUser.id,
                "contracts",
                {
                  connection: row.remote_connection_id,
                  action: "close",
                  id: state.id,
                  caller: caller(connection),
                },
                2500,
                AbortSignal.timeout(2500),
              );
            } catch {}
          }
        }
      }),
  };
}
export async function refreshPeerContract(
  connection: string,
  row: any,
  access: Pick<WebSocketAccess, "user" | "check">,
  signal: AbortSignal,
) {
  const identity = {
    ...caller(connection),
    tokenId: "contract-refresh:" + randomUUID(),
  };
  const rpc = (action: string, input: any = {}, abort = signal) =>
    requestPeer<any>(
      row.peer_id,
      access.user.id,
      "contracts",
      {
        connection: row.remote_connection_id,
        action,
        caller: identity,
        ...input,
      },
      120000,
      abort,
    );
  const { view: descriptor, check } = await negotiatePeer(access, row, signal, identity);
  const categories = peerEventCategories(descriptor);
  if (descriptor.changes.reconciliation !== true || !categories.length)
    throw new HttpError(501, "collector_not_supported");
  check();
  const sub = await rpc("open", { clientKey: "refresh:" + randomUUID() });
  try {
    await rpc("activity", { id: sub.id, activeForMs: 0, pollForMs: 30000 });
    const result = await rpc("refresh", { id: sub.id });
    check();
    if (result.status === "completed") {
      const id = "peer-refresh:" + randomUUID();
      new ContractStore(db).append(
        connection,
        categories.map((category) => ({
          sourceId: id + ":" + category,
          event: { category, type: "invalidated", resourceType: "scope" },
        })),
        id,
      );
    }
    return result;
  } finally {
    try {
      await rpc("close", { id: sub.id }, AbortSignal.timeout(2500));
    } catch {}
  }
}
