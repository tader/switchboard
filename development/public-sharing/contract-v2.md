# Private public-sharing contract v2

The two desktop managers consume the same types in `shared/public-sharing.ts`.
Core manages origin admission and authentication; managers manage Cloudflare,
helper binaries, credentials, DNS, connector ownership, retry and UI state.
No Cloudflare credential enters core. No new HTTP management endpoint exists.

## Capability and IPC envelopes

The existing private Node IPC `local-manager` action `status` returns an optional
`sharing` object, including `protocol:2` and `priorityStop:true`. The bridge
independently attaches `sharingBridge:{protocol:2,priorityStop:true}` to its own
newline messages (`started`, `status`, correlated replies and errors). Core
never supplies this top-level bridge field; the bridge writes it after any
forwarded core fields.

Before **manual Start or saved autostart**, require affirmative support from
both processes. Use `supportsPublicSharing(snapshot.sharingBridge,
snapshot.sharing)` from `shared/public-sharing.ts`, and check readiness and the
selected mode in the core's advertised modes. Missing fields, non-boolean
flags, protocol mismatch, or an unknown bridge disable both Start and autostart
and clear Copy values while preserving local service. A `started` handshake
alone does not supply core support; wait for a fresh `status`. A core update
can replace the child while the original bridge remains running, so never
infer bridge support from `sharing.protocol` or a successful sharing reply.
The current bridge also checks fresh core capabilities before preparing a route
or renewing proof.

| Bridge | Core | Start / autostart | Local readiness |
| --- | --- | --- | --- |
| Current v2 | Baseline | Disabled | Available |
| Baseline | Current v2 | Disabled | Available |
| Superseded v1 | Current v2 | Disabled, even after correlated success | Available |
| Current v2 | Current v2 | Enabled after affirmative capability checks | Available |

Require an exact supported mode before activation. Protocol v1 is the
superseded draft and must not enable
public sharing. Missing capability, an unknown version, an unknown action,
a timeout or an IPC error leaves public sharing unavailable; local operation
continues. Do not retry using an HTTP management endpoint.

Native applications use the existing private newline-JSON pipe to
`updater/desktop.ts`:

```json
{"action":"public-sharing","requestId":"desktop-1","payload":{"protocol":2,"instance":"<status.sharing.instance>","operation":"status"}}
```

The reply is `{"event":"sharing-result","requestId":"desktop-1",...result}`,
or contains `error` without a result. The bridge forwards the payload to the
owned core's Node IPC as
`{kind:"local-manager",id:<integer>,action:"public-sharing",payload}`.
Core replies with the existing `{kind,id,result}` / `{kind,id,error}` envelope.
Normal requests are serialized; retirement bypasses the queue. IDs correlate messages; they are not credentials.

A normal sharing request waits for an active updater tick to finish. While the
request is waiting or its core IPC is in flight, the bridge starts no new tick.
An idle updater poll therefore does not produce a busy error or require a desktop
retry. Stop/revoke/suspend still bypass that wait and invalidate older queued and
in-flight requests. A tick that replaces the core can invalidate the supplied
instance; the bridge does not replay a mutation against a replacement process.
On an error, timeout or lost pipe, discard the unconfirmed result, obtain fresh
bridge/core capabilities and status, and reconcile the current generation before
retrying. Do not blindly replay prepare or commit. For a retained helper and
generation, use suspend/recover and fresh HTTPS proof as described below; after
core replacement, follow the fresh-generation Start path with its new instance.

Every payload includes `protocol:2` and the current core instance ID. Instance
IDs change on every core process start. Discard all in-flight results on restart,
Stop, helper replacement, mode switch or loss of the private pipe.

## Start transaction

1. Wait for local `ready:true` and `lifecycle:"open"`. The core must be an
   IPC-owned prepared runtime (`SWITCHBOARD_INSTALL_MODE=runtime`) with an
   enabled administrator who can sign in. Local setup/recovery stays private.
2. Send `prepare` with `mode:"instant"|"stable"`, and an installation-specific
   PEM `cert` and `key`. Retain the identity in the OS vault/private storage.
   Use a valid certificate whose SAN matches the chosen origin-server TLS name.
   Core binds **127.0.0.1 only** and returns
   `{generation,ingressUrl,fingerprint256,expiresAt}`. The generation is core
   assigned. Verify the returned fingerprint against the certificate you supplied.
   Instant gets an ephemeral listener. Stable persists an installation endpoint
   (port and certificate fingerprint) in private data-dir `public-ingress.json`.
   Every Stable preparation, Stop/Start and core restart reuses that endpoint.
   Its TLS identity stays in the manager vault; core persists no private key.
   The named provider service rule is configured once against this endpoint;
   subsequent starts need only the connector credential. Stable rotation shares
   this endpoint while each exact hostname has independent generation admission.
   Port conflict, corrupt metadata or changed certificate fails closed; core
   never silently allocates another Stable port. Allocation occurs only when
   the metadata path is absent. Any existing value that fails the schema
   (including JSON `null`, `false`, `0`, strings, arrays, missing/wrong fields,
   unknown fields or malformed JSON) returns
   `code:"stable_endpoint_recovery_required"` and preserves the file byte for
   byte. This recovery code is retained through core IPC and the newline bridge.
   Do not automatically delete, rewrite or retry allocation over the file.
   Exclusive creation also rejects a file introduced while allocation is pending.
   Valid metadata is reused without rewriting its formatting. Recover the endpoint/identity
   through local owner maintenance before starting again.
   No application traffic is admitted yet. Preparation and proof expire in
   60 seconds; failed preparation must stop the owned connector.
3. Launch only the verified helper, target this exact loopback HTTPS URL and
   validate its certificate with the installation CA/certificate and its TLS
   server name. Never use `noTLSVerify`. Preserve the original HTTP Host
   independently from the TLS name; do not rewrite it to localhost.
   Keep metrics private. Use only a fresh owned-child announcement for Instant,
   or the owned named-tunnel record for Stable. Never guess a metrics port.
4. Send `stage` with `generation` and `origin:"https://hostname"`. Origins
   must be lowercase ASCII DNS names without credentials, explicit ports,
   query, fragment, extra path, or trailing dot. Instant requires exactly one
   DNS label under `trycloudflare.com`. Reject conflicting announcements,
   stale children, and reuse of a retired Instant hostname (persist its digest
   in the manager). Stable ownership/domain verification belongs to the manager.
5. The reply contains `{generation,probeUrl,expectedResponse,expiresAt}`.
   Fetch **probeUrl over public HTTPS**, with normal edge certificate validation,
   redirects disabled, no cookies/bearer, a deadline shorter than expiresAt,
   a small bounded response and caching disabled. Require HTTP 200 and exact
   response bytes equal to `expectedResponse`. The random expected response
   is delivered only over private IPC and is never placed on the request.
   The probe endpoint admits only the staged authority/challenge; every other
   route remains closed. DNS, a Cloudflare error page, or helper readiness is
   insufficient evidence.
6. Recheck that this helper, selected mode, instance and generation are current.
   Send `commit` with `generation` and `proof:expectedResponse` **only after
   the HTTPS check succeeds**. This is the trusted manager's attestation; core
   does not itself fetch the external hostname. A local fixture below exercises
   the core boundary, not the manager's HTTPS verifier.
7. Core atomically commits the host and returns the status snapshot:
   `state:"online"`, `mode`, `generation`, and the three `urls` (Web UI ending
   in `/`, API ending in `/api`, MCP ending in `/mcp`). Verify public OAuth
   discovery matches the snapshot's issuer/resource before allowing Copy.
   If verification fails, revoke this generation and stop the connector.

Treat challenges, PEM keys and probe responses as private transient material:
never log them, pass them in argv/environment, or expose them to the clipboard.
At most one generation serves application traffic. A staged candidate can
coexist only with an active Stable generation for rotation.

## Stop, rotation and failures

Send `stop` (protocol and instance, no generation) for user Stop, mode switch
or owner shutdown. It fences queued work and invalidates **both** the active
route and every staged successor, including delayed proof/commit results.
The native bridge gives Stop priority over its normal newline queue and updater
ticks; the core gives retirement priority over its sharing work queue. A normal
bridge Stop/Quit also dispatches emergency retirement before waiting for updater
work. Busy status obtains live sharing state over private IPC and never replays
cached Online URLs. The bridge's internal `sharing-status` and
`public-sharing-stop` actions have no HTTP equivalents.

`revoke` with a staged generation cancels only that failed candidate, retaining
an active Stable link. Revoking the active generation has the same all-work
invalidation as Stop. Require an acknowledged Off snapshot before terminating
the owned connector or changing mode. Retirement destroys sockets, streams and
WebSocket upgrades, aborts in-flight public requests, expires pending flows for
normal resource cleanup, and deletes bound sessions, codes and grants. Unknown
or stale generations cannot commit or revoke replacements. A failed/timed-out
Stop is not an Off acknowledgement.

### Retained-helper recovery

On network loss immediately send `suspend` with the active generation. It closes
application traffic, existing streams and upgrades and clears proof/Copy values,
while retaining the same listener, hostname and helper generation in both
modes. Status is `state:"suspended"` with generation/mode and no URLs. The
manager owns loss detection; core cannot infer an external network outage.

Send `recover` with that same generation when retrying the retained helper.
This also suspends traffic if necessary and returns a fresh `probeUrl`,
`expectedResponse` and 60-second deadline on the **unchanged helper target**.
Use the same bounded certificate-verified external HTTPS check as Start and
then `commit` this fresh proof. Repeating Recover invalidates the previous
challenge; expiry leaves the route suspended. Recovery closes a pending Stable
rotation. Stop invalidates every recovery proof, so delayed success cannot
reopen sharing. A successful retained-helper recovery keeps the generation and
session binding; requests started before suspension remain aborted. If the
helper exits, Stop and follow the fresh-generation Start path instead.

For Instant regeneration and either mode switch, revoke the source and confirm
helper exit before preparing another generation. A fresh Instant hostname must
differ from every previously retired hostname remembered by the manager.
Stable rotation can prepare/prove a replacement while the active route still
works; commit retires the old core route atomically. Failure before commit
revokes only the candidate; after commit the old host remains denied even while
the manager retries DNS/rule cleanup. Stopped Stable reservations can start
again with their saved hostname and fresh core generation/session binding.
Status has no URLs when Off or suspended. Core restart, drain and owner loss
close all ingress; a staged Start expires closed while an expired recovery
proof leaves the retained route suspended. Core has no autostart setting:
managers default each mode's flag
off, start only the selected mode and require fresh proof after recovery.

If core disappears before a revoke reply, stop the owned helper and verify
closure before changing modes. Do not infer completion from an IPC timeout.
No code in this contract provisions a tunnel or authorizes external exposure.

## Authentication and transports

Request origin comes from the listener and committed exact Host/authority.
Forwarding headers cannot select identity, canonical URLs or local privileges.
Duplicate/wrong authorities, private updater/health/readiness routes and
unapproved upgrades are rejected before SPA fallback. Public cookies use
Secure, HttpOnly, SameSite=Lax and host-only `__Host-` naming. Local and public
sessions, OAuth codes and plugin flows are bound separately. Public generations
are included in the binding, so a stopped/restarted Stable origin requires a
fresh browser sign-in. Existing null bindings migrate logically to local;
general API tokens retain their connection scopes and survive hostname changes.
New OAuth grants bind to the issuing generation. Redemption derives its maximum
audience from stored consent and rejects malformed or mismatched resource values
in both JSON and form requests; MCP-only consent remains MCP-only.
Retiring a route cancels its pending sign-ins and rejects late completions.
Flows persist the exact resolved callback separately from the explicit user
override. Only the override is saved on a connection; the default reconnect
uses the current request origin. User cancellation checks origin/generation as
well as user ownership, while internal cleanup can release every expired flow.

The public Web UI hides server-update navigation. Initial setup and local
recovery invite lookup/redemption are refused publicly. Every bootstrap link
uses a private purpose, including recovery when an existing non-admin password
is present; ordinary authorized user invitations continue to work. `/api/info` supplies request-local
`publicUrl`, `callbackUrl` and `localManagement:false` remotely.

Instant supports current JSON POST MCP, including mixed JSON/SSE Accept headers.
After normal auth/ownership/scope checks, streaming event feeds and proxied SSE
return HTTP 409 with `code:"unsupported_transport"` and the message
“Live event streams require Stable Link or local access”. Proxied bodies are
cancelled before forwarding or buffering, including the JSON-envelope call API.
The same top-level error/message/code/transport shape is used by contracts and
proxy routes after authorization. Service header filtering removes Switchboard
cookies and bearer/header credentials **before the first peer serialization**,
with the existing upstream host and connection-scope checks retained. Proxy
absolute-URL targets are validated as proxy data rather than as local routes.
Instant's restrictive SSE policy follows peer hops and is decided at upstream
response headers before a peer buffers an open stream. Peers advertise
`http.transport-policy.v1`; an older peer returns prompt HTTP 501 with
`code:"peer_transport_upgrade_required"` for Instant calls rather than buffering
an unknown transport. Upgrade the peer or use Stable/local access.
Stable preserves incremental SSE on direct proxy and contract event routes.
Peer HTTP replies retain their existing bounded, buffered protocol. Both modes allow only the existing
authenticated raw application WebSocket proxy upgrade. Peer/control upgrades
remain private. Closing a generation closes established upgrades too.

## Local fixtures and consumer acceptance

Run with the project's Node 24 runtime and OpenSSL on PATH:

```sh
npm ci
npm run typecheck
node --test test/public-sharing-compatibility.test.ts test/public-ingress.test.ts test/public-sharing-bridge.test.ts test/public-proxy.test.ts test/contracts-api.test.ts
npm test
npm ci --prefix web
npm run build --prefix web
```

The fixture creates a throwaway certificate and database, connects to a real
loopback TLS listener with CA and server-name verification, and supplies a
synthetic Host. It covers staged admission/proof, instance and authority errors,
private route rejection, canonical discovery, bearer scopes, session and CSRF
isolation, PKCE redemption, origin-bound grants, Instant SSE cancellation,
Stable incremental delivery/rotation, stale completion and retirement.
Forked production cores additionally exercise real IPC, setup/readiness,
private recovery, local operation and owner-disconnect shutdown. The bridge
fixture drives the actual newline pipe through one unchanged fake provider rule
and certificate-verified Stable endpoint across Stop/Start and core restart,
using only a connector credential. It retains the helper for loss/recovery in
both modes and deliberately sends recovery while an updater tick is held. It
also holds a tick during Stop, rotation and queued-commit cancellation.
The proxy fixture runs two real peer cores, inspects serialized service headers,
leaves SSE upstreams open, tests scoped absolute-URL proxy requests and verifies
reconnect/manual overrides and origin-bound cancellation via production routes.
The contracts fixture checks the production event-route error and Stable stream.
The compatibility fixture runs all four pairings with frozen historical source
snapshots (provenance in `test/fixtures/public-sharing/README.md`) and proves that
only affirmative v2/v2 supports Start/autostart while every pairing keeps local
readiness. The metadata regressions check falsey JSON, malformed values, schema
errors, valid formatting preservation and a file-creation race, both in core
and through the production bridge recovery-error path.

Desktop consumers must additionally exercise their announcement parser,
public HTTPS verifier (redirect, TLS failure, wrong installation, late success),
helper installation/hash/version verification, vault handling, mode selection,
opt-in autostart and OS process supervision. Test actual Cloudflare HTTP,
WebSocket and Stable streaming separately on each OS when live exposure is
authorized. The core fixtures make no external ingress or Cloudflare requests.
