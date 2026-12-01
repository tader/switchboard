# Verification

Validated against baseline core commit `3c63556`, before desktop integration.

- Node 24.23.0 full suite: 335 tests, 322 passed, 13 platform/feature skips, zero
  failures. The five public-ingress tests use real loopback TLS and include a
  forked production core, PKCE, scoped API/MCP, plugin callback isolation and
  late completion, streaming rotation, and authenticated WebSocket retirement.
- Server TypeScript and production Web App build pass.
- Chrome browser checks on the built app, using synthetic public-origin requests
  forwarded to the real loopback TLS listener: admin login works locally and
  publicly; public update navigation is absent while local navigation remains.
  Inspected wide/light (1440×900) and narrow/dark (390×844) screenshots; no
  horizontal overflow. All temporary servers/browser processes were stopped.
- Upgrade rehearsal: seeded a scratch database with the baseline source, then
  opened it with this change. Password, connection data, a local browser session,
  scoped general API token, MCP token and pending local flow remained usable.
  New public context refused the old local session and MCP grant while retaining
  the general token's connection scope.
- Older baseline core: missing sharing capability and unsupported sharing action
  leave local readiness and private bootstrap usable.

The manager's external HTTPS verifier and helper/provider lifecycle are desktop
consumer responsibilities described in `contract-v1.md`. Fixtures do not prove
Cloudflare edge transport behavior or either desktop's native integration.
No tunnel or public ingress was created. Those tests remain gated on desktop
implementation and authorization for live exposure.

Review should focus on authority admission, request-local canonical URLs,
origin/generation binding, late asynchronous completion, private invite/updater
boundaries and teardown of established streams/upgrades. The PR stays draft
until that review and the desktop contract handoff are accepted.
