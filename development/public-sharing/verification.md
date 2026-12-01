# Verification

## Updater overlap correction (TDR-70)

Normal sharing requests now wait for the active updater tick and exclude new
ticks through their IPC completion. Priority retirement remains independent.
The production pipe fixture holds a tick before recovery in both modes, then
verifies fresh proof and restored service after release. It also checks that
Stop acknowledges Off while a commit is waiting and cancels that queued commit.
The same regression fails against the original `e5d7156` bridge with the reported
sharing-unavailable error during recovery.

Node 24.23.0 full suite: 344 tests, 331 passed, 13 skipped, zero failures.
Server typecheck passes. These are local fixtures; no live tunnel was opened.
Desktop consumers need the updated bridge, with no wire-version change or
automatic mutation retry for idle polls. After actual core replacement they must
refresh capabilities/status and start a fresh generation, as the v2 contract
requires. Independent verification is required before Windows consumes this fix.

## Original ingress verification

Validated against baseline core commit `3c63556`, before desktop integration.

- Node 24.23.0 full suite: 344 tests, 331 passed, 13 platform/feature skips, zero
  failures. The public-sharing fixtures use real loopback TLS and include a
  forked production core, PKCE, scoped API/MCP, plugin callback isolation and
  late completion, streaming rotation, and authenticated WebSocket retirement.
- Focused production regressions: 29 passed. In addition to the original five
  ingress cases, the actual native newline bridge exercises a fixed Stable rule
  through Stop/Start and core restart, same-helper recovery in both modes, fresh
  proof cancellation, and priority Stop during an updater tick and rotation. A deliberately delayed
  pre-Stop Online status reply cannot restore URLs after the acknowledgement.
- Two production peer cores verify header filtering in the serialized frame,
  host/scope checks on absolute-URL proxy targets, JSON-envelope and raw-proxy
  rejection while SSE upstreams stay open, and direct Stable incremental SSE.
- Production reconnect/cancellation routes verify current-origin defaults after
  rotation, explicit manual overrides, and isolation of local/public flows.
- JSON/form OAuth redemption tests reject malformed/mismatched resources and
  preserve MCP-only consent. The production contracts event route returns the
  same authorized Instant error and keeps Stable streaming. Fresh and existing
  database bootstrap purposes remain private.
- Four historical bridge/core pairings run over real native pipes. Only the
  current v2 bridge and core affirm both priority-Stop capabilities and enable
  Start/autostart; all four preserve local readiness. The v1 bridge's correlated
  sharing response does not enable sharing without its own bridge capability.
- Stable endpoint tests preserve exact invalid-file bytes for falsey JSON,
  malformed JSON, schema errors and a file introduced during allocation. The
  recovery code survives both core IPC and the actual newline bridge. Valid
  formatting and the saved endpoint remain unchanged.
- Server TypeScript and production Web App build pass.
- Prior Chrome browser checks on the built app, using synthetic public-origin requests
  forwarded to the real loopback TLS listener: admin login works locally and
  publicly; public update navigation is absent while local navigation remains.
  Inspected wide/light (1440×900) and narrow/dark (390×844) screenshots; no
  horizontal overflow. All temporary servers/browser processes were stopped.
- Upgrade rehearsal: seeded a scratch database with the baseline source, then
  opened it with this change. Password, connection data, a local browser session,
  scoped general API token, MCP token and pending local flow remained usable.
  The v2 flow migration also preserves an explicit legacy redirect override.
  New public context refused the old local session and MCP grant while retaining
  the general token's connection scope.
- Older baseline core: missing sharing capability and unsupported sharing action
  leave local readiness and private bootstrap usable.

The manager's external HTTPS verifier and helper/provider lifecycle are desktop
consumer responsibilities described in `contract-v2.md`. Fixtures do not prove
Cloudflare edge transport behavior or either desktop's native integration.
No tunnel or public ingress was created. Those tests remain gated on desktop
implementation and authorization for live exposure.

Re-review should focus on the fixed Stable endpoint/TLS identity, retained-helper
proof renewal, priority Stop and queued-work fences, consent-bound token audiences,
pre-peer credential filtering, private bootstrap and origin-bound flow handling.
The draft v1 contract is superseded by v2; desktop integrations remain parked
until independent review accepts the revised commit. The current review also
checks independent bridge/core capability negotiation and strict endpoint-file
preservation. The PR stays draft
until that review and the desktop contract handoff are accepted.
