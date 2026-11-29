# Implementation verification — 29 November 2026

Core baseline: `d1e089ff2db5aef6250082306a6745b0a1926cc5` (0.17.1). Host: macOS 27.2, Apple Silicon. Site implementation is isolated in `site/`; no product code changed. The approved design and architecture handoffs are recorded on TDR-27. For the subsequent independent-review corrections and stronger reflow/scrolling checks, see `review-fixes.md`.

## Completed checks

- Independent site build; registry validation tests; every internal link, image and fragment checked at domain root and `/switchboard/` project path. The snapshot has all 33 official entries from `452bca3c063ac7ff3dd8a8671c855ddf34360bf0`, with last-successful-check provenance. Invalid-auth refresh failed and left the snapshot byte-for-byte unchanged.
- Chrome: all 12 production routes at 320, 390, 768, 1024 and 1440 CSS px (60 route/width samples); no page overflow, missing images or browser script errors. Axe WCAG A/AA tagged checks at 320 and 1440 (24 audits) passed. Before the license page was added, all 11 core routes also passed the same 55 samples and 22 audits at domain root and project path; the final 12-route root build passed all 338 link/asset/anchor checks. These are selected automated checks, not a full accessibility conformance claim.
- Keyboard/pointer checks: skip link, mobile menu Enter/Escape and focus return, plugin search and no results, Clear search returning focus, query persistence through reload, copy status/focus, direct guides/anchors, 404, and the complete Home → macOS guide → GitHub → MCP → Authoring path. Authoring reflow with 200% text and text-spacing overrides passed. Wide and narrow home/guide captures were visually inspected. New mobile docs navigation collapses to a native disclosure after enhancement; without JS all navigation remains available.
- All 56 distinct external destinations responded successfully to HEAD requests, including release download links, curated repository/folder links and official reference pages. Release asset inventories were independently inspected through GitHub.
- Source first run: Node 24.22.3, fresh data folder, built console, initial administrator creation, signed-in console, actual public demo read. The exact manifest and JavaScript in the authoring article were loaded from the data directory, reloaded after a description edit and called successfully (`GET /posts/1`, HTTP 200, ID 1).
- Maintained GitHub plugin installation, PAT validation, `/user`, a public demo repository read and `/rate_limit` returned 200. The actual core quota was at least 5,000. A bootstrap GitHub credential was used after anonymous installation calls hit the shared IP quota. Credentials stayed in process memory/encrypted disposable instance data, were excluded from captures, and were removed with the demo instance.
- MCP: SDK 2.3.1 against the real `/mcp` endpoint, connection-scoped bearer token, `list_connections` included only the permitted GitHub connection, and `call` performed a successful read. The excluded demo connection was absent.
- Managed Compose: release 0.17.1 arm64 bundle, separate disposable project, default wrapper startup, healthy server, first administrator setup, authenticated `/api/me` and activity-retention API passed on Docker's Linux arm64 VM. Test containers, network and the three test-only volumes were removed afterward. Existing desktop installations were untouched.
- macOS 0.6.1 arm64 ZIP: downloaded asset digest matched GitHub's `e2fbe42242f1949a2bcb473beb4c83d1c9acb5c1745a610a146c87377ba708c5`; strict/deep code signature verification and Gatekeeper assessment passed. Core 0.17.1 runtime manifests for darwin arm64/x64 and win32 arm64/x64 were downloaded and inspected: matching version/revision, protocol 1 and corresponding archives. Windows 0.4.1 unsigned x64/ARM64 installers exist despite the stale README notice.
- Both new workflows parsed as valid YAML. CI build jobs cannot deploy. Manual publication remains disabled by its repository variable, typed confirmation and environment gate; hosting/DNS changes were not applied.

## Outstanding coverage and decisions

Mika owns independent review and routing of these checks before launch:

- Native macOS first setup/browser handoff, updater pairing and native setup screenshot on a separate installation; Intel native launch. The owner's running desktop app was not reconfigured. Signature checks do not prove first setup.
- Windows 11 x64 and ARM64 installation, runtime setup and native browser handoff: no Windows test host was used. PowerShell source instructions were source-reviewed only.
- Docker amd64 and updater enrollment/update/backup/recovery beyond initial setup. The enrollment instructions were checked against the maintained Compose guide; the trial stopped after first admin sign-in.
- A separately authorized private demo repository for GitHub Contents-read install preview. Public repository reads do not establish private access or fine-grained PAT organization/SSO behavior.
- Claude Code interactive OAuth browser consent and Activity inspection; the client recipe was checked against current official documentation, while protocol execution used the SDK bearer-token path.
- Safari/Firefox/Edge engines, VoiceOver/Safari, NVDA/Firefox, native 200% browser zoom, forced-colors behavior, clipboard-denial fallback and a complete manual WCAG review. Browser evidence covers Chrome and selected keyboard/spacing states only.
- MIT is now approved by Thomas and added in this PR. Confirm GitHub detects the root license after merge; plugin licensing is owned separately by TDR-28.
- Independent review, protected environment reviewers, enabling Actions-based Pages, deployment and external deep-route verification at `https://tader.github.io/switchboard/`, plus rollback verification. Thomas approved this default GitHub Pages target; custom domain/DNS work is superseded. Pages was not enabled during implementation; no live site is claimed.

The draft PR must stay out of automatic merging until Mika's independent review. PR auto-completion for this issue is disabled so an implementation merge cannot mark a still-unpublished website complete.
