import { receivedFolderAuthority, receivedFolderBinding } from "../received-folder-grants.ts";
import { isDeepStrictEqual } from "node:util";
import { sha256 } from "../crypto.ts";
import { HttpError } from "../http.ts";
import { pinContractPeer, requestPeer } from "../peers.ts";
import { CONTRACT_BINDINGS_FEATURE, FILESYSTEM_PEER_FEATURE, OWNER_FOLDER_GRANTS_FEATURE } from "../peer-protocol.ts";
import type { Caller } from "../audit.ts";
import type { WebSocketAccess } from "../websocket-access.ts";
import type { ContractView, OperationView } from "./engine.ts";
import { filesystemEnvelope } from "./filesystem-schema.ts";
import { normalizePeerContract } from "./peer-view.ts";
import { contractDescriptor, legacyOperation, resolveContract, type ContractSelector } from "./registry.ts";

export interface BindingPin {
  contract: ContractSelector;
  legacyOnly: boolean;
  route: string[];
  bindingRevision?: string;
}

export function selectOperation(operation: string, selector: unknown) {
  const alias = legacyOperation(operation);
  if (selector === undefined) return alias;
  if (!selector || typeof selector !== "object")
    throw new HttpError(400, "invalid_contract_selector");
  const { id, major, revision, digest } = selector as ContractSelector;
  if (typeof id !== "string" || !Number.isSafeInteger(major) || major < 1 ||
      !Number.isSafeInteger(revision) || revision < 1 || typeof digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(digest))
    throw new HttpError(400, "invalid_contract_selector");
  if (!contractDescriptor(id)) throw new HttpError(409, "contract_missing");
  const contract = resolveContract({ id, major, revision, digest });
  const selected = contract?.operations.find(candidate => candidate.name === operation);
  if (!contract || !selected) throw new HttpError(409, "contract_mismatch");
  return { contract, operation: selected };
}

const filesystemRequired = [
  "filesystem.roots.list", "filesystem.entries.list", "filesystem.entries.get", "filesystem.content.get",
];

function operationProof(op: OperationView, upgraded: boolean): boolean {
  const binding = legacyOperation(op.name);
  if (!binding || op.category !== binding.operation.category ||
      op.readOnly !== (binding.operation.effect === "read") ||
      !isDeepStrictEqual(op.inputSchema, binding.operation.inputSchema) ||
      !isDeepStrictEqual(op.outputSchema, binding.operation.outputSchema) ||
      !op.inputConstraints || typeof op.inputConstraints !== "object" || Array.isArray(op.inputConstraints))
    return false;
  const hasRevision = typeof op.bindingRevision === "string" && /^[a-f0-9]{64}$/.test(op.bindingRevision);
  return !upgraded || (op.legacyOnly === true
    ? op.contract === undefined && (op.bindingRevision === undefined || hasRevision)
    : op.legacyOnly === undefined && hasRevision && isDeepStrictEqual(op.contract, binding.contract.selector));
}

export async function negotiatePeer(
  access: Pick<WebSocketAccess, "user" | "check"> & Partial<Pick<WebSocketAccess, "principal" | "peerId" | "ownerFolderEdge">>, row: any, signal: AbortSignal, caller?: Caller,
  operation?: string, selector?: ContractSelector,
) {
  const peer = pinContractPeer(access.user.id, row.peer_id, row.remote_connection_id);
  const upgraded = peer.features.includes(CONTRACT_BINDINGS_FEATURE);
  const filesystem = peer.features.includes(FILESYSTEM_PEER_FEATURE);
  const route = peer.entry.route;
  if (!upgraded && (selector || route.length !== 1))
    throw new HttpError(501, "contract_peer_upgrade_required");
  if (operation?.startsWith("filesystem.") && !filesystem)
    throw new HttpError(501, "contract_peer_upgrade_required");

  const currentIncarnation = () => receivedFolderAuthority(access, row.id, receivedFolderBinding(peer.entry));
  const localIncarnation = peer.entry.ownerFolderGrant ? currentIncarnation() : undefined;
  if (peer.entry.ownerFolderGrant) {
    if (!upgraded || !peer.features.includes(OWNER_FOLDER_GRANTS_FEATURE))
      throw new HttpError(501, "contract_peer_upgrade_required");
    if (!localIncarnation)
      throw new HttpError(403, "operation_not_available");
  }
  const check = () => {
    access.check(row.id);
    peer.assertCurrent();
    if (peer.entry.ownerFolderGrant && currentIncarnation() !== localIncarnation)
      throw new HttpError(403, "operation_not_available");
    if (signal.aborted) throw new HttpError(499, "request_cancelled");
  };
  const rpc = (name?: string, contract?: ContractSelector) => requestPeer<ContractView>(
    row.peer_id, access.user.id, "contracts", {
      connection: row.remote_connection_id, action: "describe", operation: name, caller, contract,
      ...(upgraded ? { bindingRoute: route } : {}),
      ...(peer.entry.ownerFolderGrant ? { ownerFolderRevision: peer.entry.ownerFolderRevision } : {}),
    }, 120000, signal,
  );
  const description = async (name?: string, contract?: ContractSelector) => {
    check();
    const view = await rpc(name, contract);
    check();
    if (view?.version !== 1 || !Array.isArray(view.operations) || !view.changes)
      throw new HttpError(upgraded ? 502 : 501, upgraded ? "invalid_contract_response" : "contract_peer_upgrade_required");
    if (view.operations.some(op => op?.category === "filesystem")) filesystemEnvelope(view, true);
    return view;
  };
  const view = await description(upgraded ? operation : undefined, selector);
  if (peer.entry.ownerFolderGrant !== view.ownerFolderGrant)
    throw new HttpError(502, "invalid_contract_response");
  if (view.ownerFolderGrant === true) {
    if (view.ownerFolderRevision !== peer.entry.ownerFolderRevision)
      throw new HttpError(409, "contract_mismatch");
    if (!upgraded || !peer.features.includes(OWNER_FOLDER_GRANTS_FEATURE))
      throw new HttpError(501, "contract_peer_upgrade_required");
    if (!localIncarnation)
      throw new HttpError(403, "operation_not_available");
  }
  const fsEvidence = (proof: ContractView) => proof.filesystem?.version === 1 && proof.filesystem.revision === 1;
  const legacyProof = async (name: string) => {
    try {
      const proof = await description(name);
      const op = proof.operations.length === 1 ? proof.operations[0] : undefined;
      if (op?.name === name && operationProof(op, false) &&
          (op.category !== "filesystem" || fsEvidence(proof))) return op;
    } catch (error) {
      if (!(error instanceof HttpError) || ![403, 501].includes(error.status)) throw error;
      if (name === operation && error.status === 403) throw error;
    }
  };
  const candidates = view.operations.filter(op => op && (!operation || op.name === operation));
  const recognized = candidates.filter(op => operationProof(op, upgraded));
  if (new Set(recognized.map(op => op.name)).size !== recognized.length)
    throw new HttpError(502, "invalid_contract_response");
  const possibleFilesystem = filesystem && fsEvidence(view);
  const required = !upgraded && possibleFilesystem &&
    recognized.some(op => op.category === "filesystem") && filesystemRequired.every(name =>
      view.operations.some(op => op?.name === name && operationProof(op, false)));
  const proofs = new Map(await Promise.all((required ? filesystemRequired : []).map(async name =>
    [name, await legacyProof(name)] as const)));
  const fsCompatible = possibleFilesystem && (upgraded || filesystemRequired.every(name => proofs.get(name)));
  const eligible = recognized.filter(op => op.category !== "filesystem" || fsCompatible);
  if (upgraded && selector && eligible.some(op => op.legacyOnly))
    throw new HttpError(501, "contract_peer_upgrade_required");
  const operations = upgraded ? eligible : (await Promise.all(eligible.map(async op => {
    const proof = proofs.has(op.name) ? proofs.get(op.name) : await legacyProof(op.name);
    if (!proof) return;
    const { contract: _, bindingRevision: _revision, ...legacy } = proof;
    return {
      ...legacy,
      legacyOnly: true as const,
      ...(peer.entry.contractAuthRevision ? { bindingRevision: sha256(JSON.stringify([row.peer_id, row.remote_connection_id, route, peer.entry.contractAuthRevision])) } : {}),
    };
  }))).filter(op => op !== undefined);
  check();
  if (operation && operations.length !== 1) {
    const code = !upgraded ? "contract_peer_upgrade_required" :
      candidates.some(op => op.contract !== undefined) ? "contract_mismatch" : "contract_missing";
    throw new HttpError(upgraded ? 409 : 501, code);
  }
  const normalized = normalizePeerContract({ ...view, operations });
  return { view: normalized, check, route, upgraded, ownerFolderRevision: peer.entry.ownerFolderRevision,
    downstreamFolderRevision: access.peerId ? localIncarnation : undefined };
}
