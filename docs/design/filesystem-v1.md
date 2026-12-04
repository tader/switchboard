# Filesystem v1 shared contract

The `filesystem` category uses the shared contract discovery and call routes,
with the same session, scoped-token and connection-sharing authorization as
other categories. Shared contracts require `SWITCHBOARD_SHARED_CONTRACTS=1`.
The normative draft-07 input/output snapshot is
`server/contracts/filesystem-v1.json` (major 1, revision 1); the wrapper is
`filesystem-schema.ts`. No provider or host path is part of the address.

## Discovery and compatibility

`GET /api/contracts/v1/connections?category=filesystem` returns eligible
connections and the union of their effective operations. Fetch
`GET /api/connections/:ref/contracts/v1` for canonical schemas intersected
with adapter constraints. Its `filesystem` field identifies `{version:1,
revision:1}`. Call `filesystem.roots.list` for each root's effective operations,
mode, semantics and limits. Entry restrictions can further reduce access.

Every root supports `roots.list`, `entries.list`, `entries.get` and
`content.get`. A read-only root exposes only those reads. Upload status is an
upload participant operation on a writable root, despite being classified as
read-only. Roots declare name comparison, real/virtual directories, persistent
empty directories, empty-only deletion, file/directory rename kinds and
atomicity, atomic replacement, version-pinned reads, create/replace upload
dispositions, resume lifetime, restart survival, decoded inline/chunk limits
and maximum object bytes. Advertise only guarantees the configured root can
actually enforce. Clients must test root operations, not infer them from the
connection union. Coverage explicitly reports an incomplete namespace.

Every peer hop must negotiate `contracts.filesystem.v1` in addition to
`contracts.v1`. The filesystem feature includes caller scoping, effect-free
policy preflight, definitive errors and staged chunk behavior. Old peers return
501 `contract_peer_upgrade_required` before filesystem dispatch. Ordinary
calendar, email and messaging use their existing feature and behavior.
Additive operations/constraints require schema and conformance revision updates;
providers pin both the snapshot digest and vector revision. Existing wire fields
remain stable within a major; a breaking change requires a separately negotiated
major. Unknown operations are never dynamically accepted.

## Addresses, pages and bytes

Calls use `POST /api/connections/:ref/contracts/v1/call`, for example:

```json
{"operation":"filesystem.content.get","arguments":{"rootId":"blog","path":["posts","welcome.md"],"offset":"0","length":4096}}
```

A root ID is opaque and connection-scoped. `path` is an array of literal name
segments; `[]` identifies the root. Reject empty/dot/dot-dot segments, slash,
backslash, control/NUL characters, colon/drive/device forms, and absolute paths.
There are at most 128 segments of at most 255 characters. Do not URL-decode or
normalize names. Preserve spelling, spaces, dotfiles, Unicode and literal `%`.
Providers may impose additional restrictions and must report ambiguous or
unrepresentable names, never collapse distinct entries silently. Root mutation,
cross-root rename, recursive delete and write-only access are outside v1.

Entries report `path`, display `name`, file/directory `kind` and nullable UTC
`modifiedAt`. Files require decimal `size`; directories omit it. Optional `id`
and `version` are opaque binding-scoped values. Versions are not content hashes.
Pages have at most 100 entries, `coverage`, and optional opaque `nextCursor`
(maximum 4096 characters). Cursors bind to the caller, query and root; stale or
changed queries require a fresh listing. A provider with an ambiguous tree may
return incomplete coverage or a lookup conflict.

Offsets, totals and sizes use canonical unsigned decimal strings of up to
20 digits. Ranged reads require both offset and integer length. At EOF return
zero bytes; beyond EOF return 416. Short reads occur only at EOF. Omitting both
requests a whole file. A file exceeding the decoded inline limit returns
413 `range_required`, including decimal `error.size`. Version-pinned reads must
return the requested revision or `stale_version`. Results include offset,
canonical base64 `data`, decoded `byteCount`, total `size`, `eof` and optional
version. Core checks byte counts, range boundaries, EOF and version consistency.

Decoded inline data and upload chunks have a 512 KiB canonical maximum (699,052
base64 characters); providers can lower their effective limits. Base64 must be
canonical, including padding. Core independently bounds the serialized call
input and result wrapper to 1 MiB, and discovery to 1 MiB. Peer transport also
bounds each complete serialized request and response frame independently to
2 MiB, including routing and caller metadata. A provider must bound its own
allocation, listing and transfer queues before constructing a result.

## Operations and effects

| Operation suffix | Semantics | Classification / retry |
| --- | --- | --- |
| `roots.list`, `entries.list`, `entries.get`, `content.get` | Discover roots; list immediate children; metadata; whole/range bytes | Read, no durable receipt |
| `files.create` | Exclusive file creation; occupied destination always conflicts | Visible write, keyed receipt |
| `files.replace` | Explicit whole-file create-or-replace, last write wins | Visible write, keyed receipt |
| `files.delete` | Delete a regular file | Visible write, keyed receipt |
| `directories.create`, `directories.delete` | One directory under existing parent; delete empty only | Visible write, keyed receipt |
| `entries.rename` | Same-root no-clobber move preserving kind; validate both endpoints | Visible write, keyed receipt |
| `files.append`, `files.writeAt` | Existing file only; append at EOF or preserve bytes outside a supplied range; no gaps/truncation | Visible write, keyed receipt |
| `uploads.begin`, `uploads.commit`, `uploads.abort` | Bind private stage; verify/publish; discard | Side effects, ordinary keyed receipts |
| `uploads.chunk` | Advance private stage using offset/hash duplicate handling | **Side effect**, sole durable-intent exemption |
| `uploads.get` | Authorized participant's state, next offset, limit and expiry | Read, no durable receipt |

Every filesystem operation must implement an effect-free `authorize(input,
context)` hook. Core invokes it before dispatch, on receipt replay, and from
`context.checkAccess()`. It checks root mode, entry policy, binding generation
and upload ownership; it must not require the old target to still exist merely
to replay an accepted deletion or require an expired/removed stage to replay an
accepted commit/abort. A fresh dispatch still validates session ownership and
state before effects. Core checks connection/token/peer grants at each
hop even for cached receipts. Context supplies an opaque core-derived
`callerScope`, stable across transport reconnects, and an asynchronous live
`checkAccess()`. Providers must call that immediately before effects, after
awaits, and enforce their own root policy and containment at actual access time.
A caller cannot provide either context value through public call arguments.

Core scopes transfer context and idempotency keys to the instance, connection,
authenticated principal and authenticated peer route. Peer forwarding uses
bounded opaque scopes rather than display names or truncated audit identities.
Different tokens/connections cannot borrow a receipt or upload ID. Replacing a
credential or session principal does not inherit another principal's uploads.
Provider storage must index transfer IDs by `callerScope` plus root and binding
generation. Neither a client nor a peer can choose an arbitrary host directory.

Visible writes require a caller-supplied nonempty `idempotencyKey` of at most
128 characters. Reuse with changed canonical arguments returns 409. Intent is
durably recorded before dispatch; accepted receipts retain only status,
resource ID, version and stable code. Replaying a successful commit cannot
publish again over a later edit. Begin receipts identify the transfer; query
`uploads.get` for current progress. Receipts never contain file bytes.

## Failures and unknown outcomes

Providers throw `{code, definitive:true}` only for a known **no-effect** failure.
Core allowlists the code, assigns its canonical HTTP status, sanitizes optional
retry timing to 1 second–24 hours and retains only this metadata. Definitive
write errors retain their HTTP status and metadata on replay and through peers.
Never attach provider exception text or host paths. A timeout/cancellation or
exception after a possibly dispatched effect must omit `definitive`.

| HTTP | Stable codes |
| --- | --- |
| 400 | `invalid_arguments`, `invalid_path` (core schema failures: `invalid_contract_arguments`) |
| 403 | `permission_denied`, `read_only`, `operation_not_available` |
| 404 | `not_found` |
| 409 | `conflict`, `directory_not_empty`, `stale_version`, `stale_cursor`, `ambiguous_name`, `offset_conflict`, `idempotency_conflict` |
| 410 | `transfer_expired` |
| 413 | `size_limit`, `range_required`, `body_too_large` |
| 416 | `invalid_range` |
| 422 | `integrity_mismatch` |
| 429 | `rate_limited` |
| 501 | `operation_not_supported`, `contract_peer_upgrade_required` |
| 503 | `source_unavailable`, `peer_offline` |
| 507 | `storage_exhausted` |

Definitive failures use `{"error":{"code":"conflict"}}` with optional
`retryAfterMs`/`size`. Unexpected read failures are sanitized. Invalid provider
output is 502 `invalid_contract_response`. Unknown mutations return
`202 {"status":"uncertain"}`; retries stay uncertain without redispatch.
Inspect destination/upload state before deciding how to continue. Chunk failures
can also be uncertain but create no durable intent; query upload status and
retry by offset and digest. Authorization is checked before any cached result
is disclosed. Mail/messaging keep their existing receipt/replay conventions.

## Transfer lifecycle

`uploads.begin` takes a client-generated random `transferId`, root, destination,
`disposition` (`create`/`replace`), decimal total `size` and lowercase hex SHA-256.
It returns an ordinary receipt with the ID as `resourceId`. `uploads.chunk`
takes root, transfer ID, decimal offset, base64 bytes and chunk SHA-256;
`uploads.get` reports `state`, `nextOffset`, `chunkBytes` and UTC `expiresAt`.
Commit/abort take root and transfer ID and return ordinary receipts.

Serialize all operations for an upload. Verify each digest, accept only the next
offset, finish staging the bytes before acknowledging, then update the rolling
hash. Retrying the identical latest chunk returns the same next offset without
appending again. A gap or different chunk at that offset is `offset_conflict`.
Short writes preserve the previous acknowledged offset or invalidate the session.
Status resolves a lost reply. Commit requires exact total length and whole-file
SHA-256, revalidates the final destination and current authorization, and publishes
using the discovered atomicity/disposition. Staging is invisible to ordinary
listing/reads. Abort removes staging; expiry returns 410. Disconnection preserves
staging until expiry. Restart survival is explicitly discovered, and may be false.

The production provider retains only the stage handle, binding/generation,
target/disposition, total/digest, next offset, rolling digest, last chunk identity
and expiry. Enforce quotas, cancellation and progress-refreshed idle expiry.
Restart cleanup verifies stage ownership; uncertain commits require destination
reconciliation. Ordinary begin/commit/abort receipts remain durable at every hop;
a 5 GiB transfer therefore avoids 10,240 chunk receipts per hop.

## Reusable verification

`test/conformance/filesystem.ts` exports a driver-based conformance runner. Supply
normal authenticated `describe()` and `call()` functions and disposable writable
and read-only roots. It discovers optional operations instead of assuming local
storage semantics. The full and restricted synthetic profiles in
`test/support/filesystem-provider.ts` exercise the same runner; they make no native
filesystem containment claims. The restricted profile omits published-file
append, offset writes, rename and persistent empty-directory operations.

Run `node --test test/contracts-filesystem*.test.ts` for schemas, direct API,
full/restricted profiles, receipt/transfer scoping, definitive/uncertain errors,
revocation and real two-hop peer checks. The snapshot digest and vector revision
are pinned in tests so adapter maintainers can detect drift. Native containment,
real-provider behavior and a resumed 5 GiB integrity-checked transfer remain
separate integration acceptance; the synthetic suite does not establish them.
