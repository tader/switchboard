# Activity output implementation and verification

> Historical verification record. The Compose rehearsals below cover the former updater. The current app provisions its own preview volume and checks it against the database on startup.

The shared Activity detail adds an on-demand selected-field JSON preview and an admin-only retention route. The default is four hours; request retention is independent. Read and status endpoints enforce full access, ownership, ready metadata, generation and deadline. Status returns no payload. A client renews every five seconds and anchors a maximum 15-second display grant to monotonic request-send time.

Encrypted files and temporary files live in an isolated private root. Audit metadata, settings and transactional unlink queues remain in SQLite; database payloads never contain preview JSON or ciphertext. Each encrypted envelope binds owner, audit ID, capture ID and generation. In-flight capture also binds a per-request nonce and policy revision. A private marker binds each store to the installation, canonical location and random store ID. Cleanup removes only that store’s regular files and preserves unknown files. Updater state retains store history and an independent restore epoch, outside application backups. Restore advances that fence and retires previously bound stores before replacing data, even when current preview settings are missing or changed; interruption tombstones are reconciled before opening storage.

## Verification performed

- Server TypeScript check and production web build.
- Full core suite: 291 tests pass, including proxy, HTTP MCP, native MCP, peers, WebSocket, security boundaries, gated startup and controller-death recovery.
- New synthetic output tests cover exact four-hour and one-hour deadlines before sweeping, shortening/increasing, zero/re-enable, independent unlimited request retention, encryption, restart, parent/user deletion queues, legacy/missing/unavailable states, scope/owner/session/token authorization, selected/unknown/nested fields, credential echoes, UTF-8 lengths, exact 16 KiB input/output boundaries, oversize, malformed/interrupted/cancelled streams, upstream errors/redirects, final 401 retry, all HTTP response consumers, policy fencing and numeric audit-ID reuse.
- Migrated an archived previous core revision (0dbe759) against synthetic data: legacy audit rows survive without preview backfill.
- Actual managed Compose containers: exact additional writable named volume, private encrypted capture, scan of snapshot files including database sidecars for exact ciphertext and payload, backup preserving the live file, generation retirement, restore and refusal to revive restored metadata. Backup/rehearsal helpers retain their original data/state-only mounts.
- Checkout snapshot/rollback tests verify exclusion and retirement before restart. State-injection tests cover interrupted retirement and old metadata/ciphertext restoration across generation and numeric-ID reuse.
- Headless system Chrome: real shared UI with synthetic data; reveal is on demand, client/connection-filtered Activity URLs, Enter/Space, Hide, Escape and focus return; legacy/omitted/expired states; failed load/Retry; close during a held reveal and late-response disposal; failed/hung status checks; page-hide clearing; two clients shorten and disable storage; Cancel-first confirmation and form validation. Inspected light desktop, dark 320 CSS px and 200% equivalent viewport/DPR captures. Measured new heading/helper text contrast against rendered dialog backgrounds.

The UI helper remains reproducible with scripts/rehearse-activity-output-ui.mjs (caller supplies Playwright and Chrome). The Compose helper was removed with Compose updater support.

## Dependencies and limits

The original implementation used a matching core, checkout launcher or Compose updater, and a plugin with an audited optional projection declaration. Reinstall checkout launchers so the shared storage module is present.

Native runtime capture is explicitly disabled: native installer backup/restore paths have not integrated generation retirement. No macOS or Windows installer source was changed, and native installer snapshots/embedded-host behavior were not runtime-verified. The shared UI was verified in macOS Chrome. Manual, unmanaged filesystem restores are outside the managed restore contract; keep capture disabled unless the writer is stopped and its isolated generation is retired before replacement.

The interrupted-restore checks use durable-state injection plus the existing real controller-death rehearsal, rather than power-loss testing at every filesystem instruction. Platform power-loss behavior, Windows ACL provisioning and non-Chrome browsers remain unverified. No live upstream credentials or real user payloads were used.

## Review regression verification

- Retention submissions and writes reject unloaded or pending state. HTTP writes require the opaque policy revision loaded by GET and compare it within the settings transaction. That token includes the policy value and external restore epoch, so numeric revision reuse after restore cannot authorize a stale form. Browser checks cover Enter after a failed GET, forced submit while GET/PUT is pending, a second admin increasing retention, and a change made while the first admin’s confirmation is open. Conflicts preserve the draft, reload the current policy, and require another explicit confirmation.
- The display-grant helper rejects renewal if either earlier deadline has elapsed. Controlled-clock tests execute the deferred network callback before overdue timers on resume; only a fresh reveal may start another grant. Existing browser failure, page-hide and hung-check paths still pass.
- Admin availability is server-derived. API tests cover desktop user agents against a capable server and missing server provisioning/restore support. Chrome renders the unavailable notice at 320 CSS px.
- Unknown nonempty roots cannot be adopted. Markers are checked before cleanup/retirement; only regular files in the store-specific namespace are removed. Sentinel files/directories survive first-open refusal, periodic cleanup and rollback. Relocation or mismatched instance identity refuses access.
- The minute-timer callback retries a failed store open while keeping reads closed, queues physical removals while offline and drains them when storage returns, without explicit reinitialization or a process restart.
- The actual released Compose wrapper’s image path passes fresh up/enrollment/capture, metadata-only backup, restore with missing and changed preview settings, retained-settings migration, and sentinel preservation. An actual default-local volume configured with bind driver options to alias application data is rejected before database replacement; the database hash is unchanged.
- The older managed-upgrade rehearsal was fixed to include shared source and rerun successfully for both bind/source and volume/image modes, covering migration rehearsal, pre-open rollback, successful upgrade and persistent data. The distributed source wrapper variant itself was not rerun in this follow-up.

These are local regression results for re-review, not independent Designer or Architect approval. The release remains gated on both reviews.

## Ordinary store switching and wrapper journal recovery

Ordinary Compose activation now physically retires each previously live verified store before enabling a different store. Each retirement is acknowledged durably only after deletion succeeds in that store. A retirement failure blocks activation; the old binding remains pending for the next attempt. Already retired stores do not need to be available on every subsequent healthy restart. The application's current-root unlink queue is never the authority for acknowledging deletion in a detached store.

The wrapper no longer starts application containers from a saved override before controller recovery. Up and restart call activation under the controller lease. Pre-open journals follow the existing rollback/recovery decision; recovery-required or uncertain opening keeps the app stopped. Healthy activation creates containers without executing app code, validates configuration, and only then opens the selected image. Ungated controller starts also reject unresolved journals. Backup/restore wrappers only restart the updater after their controller-owned application start.

Regression coverage includes temporary prior-volume inspection failure and successful retry, physical deletion in the previous volume with sentinel preservation during normal up, and disable after switching. The Docker wrapper rehearsal stages an extension that would write a probe file if a candidate were opened: pre-open recovery rolls back without that file in preserved failed data, and a recovery-required journal remains stopped despite a saved ungated override. Unit tests also cover an uncertain opening journal and healthy activation order. The requester’s merge and release authorization remains conditional on independent technical approval.

## Last-store detachment

Selecting no preview store is treated as a transition away from every previously live binding. It runs the same verified retirement and durable acknowledgment as a named-volume replacement. Failed retirement keeps activation closed and the old binding pending; successful retry removes owned ciphertext and preserves unrelated files. After all recorded stores have acknowledged physical deletion, a stopped-writer metadata helper expires output dispositions and clears the now-satisfied output/unlink rows, so disable does not remain pending merely because the preview mount was removed. Request entries and retention policy remain intact.

New Compose settings no longer assume a preview mount: the existing validated configuration discovery enables it only when present. Fresh startup without a store succeeds without capture or a deletion claim. Unit tests cover an unavailable historical store, successful retry and fresh no-store startup. The real wrapper rehearsal covers both a fresh installation without a mount and removal of the last live mount, including failed ownership-marker access, closed activation, repair/retry, ciphertext deletion, sentinel preservation, expired output metadata and a successful subsequent disable. Previously approved journal recovery and named-volume replacement checks are retained in that rehearsal.

## CI polling rehearsal startup

The amd64 job in CI run 45866296372 failed because the polling rehearsal still used bare Compose up. The bundle intentionally starts the application gated, and readiness returns 503 until controller activation opens it. Waiting longer cannot resolve that state. Both managed-upgrade variants passed in the same job.

The polling rehearsal now copies and invokes the released wrapper for initial startup, preserving controller recovery and storage validation before readiness. With matching local application/updater images, all four real-Docker polling checks pass: missing Compose file, mismatched data volume, journalled preparation failure without cutover, and queued cancellation while the updater is stopped. Disposable containers and volumes are removed afterward. This changes only the rehearsal; production code and the approved web tree are unchanged. Hosted amd64 CI still needs to run on the updated head.
