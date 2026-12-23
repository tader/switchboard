import spec from "./filesystem-v1.json" with { type: "json" };
import { HttpError } from "../http.ts";
export const FILESYSTEM_REVISION = spec.revision;
export const FILESYSTEM_REQUEST_BYTES = 1024 * 1024;
export const FILESYSTEM_RESPONSE_BYTES = 1024 * 1024;
export const FILESYSTEM_DATA_BYTES = 512 * 1024;
export const FILESYSTEM_CHUNK = "filesystem.uploads.chunk";
export const filesystemOperations = Object.fromEntries(
  Object.entries(spec.operations).map(([name, op]) => [name, {
    inputSchema: { ...op.input, definitions: spec.definitions },
    outputSchema: { ...op.output, definitions: spec.definitions },
  }]),
);
export const filesystemErrors: Record<string, number> = {
  invalid_arguments: 400, invalid_path: 400,
  permission_denied: 403, read_only: 403, operation_not_available: 403,
  not_found: 404, conflict: 409, directory_not_empty: 409,
  stale_version: 409, stale_cursor: 409, ambiguous_name: 409, offset_conflict: 409,
  transfer_expired: 410, size_limit: 413, range_required: 413,
  invalid_range: 416, integrity_mismatch: 422, rate_limited: 429,
  operation_not_supported: 501, contract_peer_upgrade_required: 501,
  source_unavailable: 503, peer_offline: 503, storage_exhausted: 507,
};
/** Only this allowlisted, explicit pre-effect rejection is safe to persist/replay.
 * Providers must not mark a timeout, cancelled dispatch or unknown outcome definitive. */
export function filesystemRejection(error: any) {
  const code = error?.code ?? error?.message;
  if (error?.definitive !== true || !Object.hasOwn(filesystemErrors, code)) return;
  return {
    status: "rejected" as const, code,
    httpStatus: filesystemErrors[code],
    ...(Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0
      ? { retryAfterMs: Math.min(86400000, Math.max(1000, Math.ceil(error.retryAfterMs))) } : {}),
    ...(typeof error.size === "string" && /^(0|[1-9][0-9]{0,19})$/.test(error.size)
      ? { size: error.size } : {}),
  };
}
export function rejectionError(value: NonNullable<ReturnType<typeof filesystemRejection>>) {
  return Object.assign(new HttpError(value.httpStatus, value.code), value, { status: value.httpStatus, definitive: true });
}
export function filesystemEnvelope(value: unknown, output = false) {
  if (Buffer.byteLength(JSON.stringify(value)) > (output ? FILESYSTEM_RESPONSE_BYTES : FILESYSTEM_REQUEST_BYTES))
    throw new HttpError(output ? 502 : 413, output ? "invalid_contract_response" : "body_too_large");
}
/** Semantic checks beyond draft-07. Run on both sides of every peer hop. */
export function filesystemValue(operation: string, value: any, output = false, args?: any) {
  const invalid = () => { throw new HttpError(output ? 502 : 400, output ? "invalid_contract_response" : "invalid_contract_arguments"); };
  const literalUtf8 = (name: string) => {
    for (const character of name) {
      const point = character.codePointAt(0)!;
      if (point >= 0xd800 && point <= 0xdfff) invalid();
    }
  };
  const literalPath = (path: string[]) => {
    for (const name of path) literalUtf8(name);
  };
  for (const path of [value?.path, value?.source, value?.destination]) {
    if (Array.isArray(path)) literalPath(path);
  }
  if (output && operation === "filesystem.entries.list") {
    for (const item of value.items) {
      literalPath(item.path);
      literalUtf8(item.name);
      if (item.path.length !== args.path.length + 1 ||
          !args.path.every((name: string, index: number) => item.path[index] === name) ||
          item.name !== item.path.at(-1)) invalid();
    }
  }
  if (typeof value?.data === "string") {
    const bytes = Buffer.from(value.data, "base64");
    if (bytes.length > FILESYSTEM_DATA_BYTES || bytes.toString("base64") !== value.data) invalid();
    if (output && operation === "filesystem.content.get") {
      const end = BigInt(value.offset) + BigInt(bytes.length), size = BigInt(value.size);
      if (value.byteCount !== bytes.length || end > size || value.eof !== (end === size)) invalid();
      if (args?.offset !== undefined && value.offset !== args.offset) invalid();
      if (args?.length !== undefined) {
        const remaining = size - BigInt(value.offset), requested = BigInt(args.length);
        if (BigInt(bytes.length) !== (requested < remaining ? requested : remaining)) invalid();
      }
      if (args?.version !== undefined && args.version !== value.version) invalid();
      if (args?.offset === undefined && (value.offset !== "0" || !value.eof)) invalid();
    }
  }
  if (output && operation === "filesystem.roots.list") {
    const ids = new Set<string>();
    for (const root of value.items) {
      if (ids.has(root.rootId)) invalid();
      ids.add(root.rootId);
      const has = (op: string) => root.operations.includes("filesystem." + op);
      if (!["roots.list", "entries.list", "entries.get", "content.get"].every(has)) invalid();
      if (root.mode === "read-only" && root.operations.some((n: string) => (!/\.(get|list)$/.test(n) && !["filesystem.jobs.submit", "filesystem.jobs.cancel"].includes(n)) || n === "filesystem.uploads.get")) invalid();
      const c = root.capabilities;
      if (has("directories.delete") && !c.emptyOnlyDelete) invalid();
      if (has("directories.create") && !c.persistentEmptyDirectories) invalid();
      if (has("entries.rename") !== (c.renameKinds.length > 0)) invalid();
      if (c.uploadDispositions.length && !["begin", "chunk", "get", "commit", "abort"].every(n => has("uploads." + n))) invalid();
      if (["begin", "chunk", "get", "commit", "abort"].some(n => has("uploads." + n)) && !c.uploadDispositions.length) invalid();
    }
  }
}
