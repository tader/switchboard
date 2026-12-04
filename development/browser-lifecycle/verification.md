# Authentication browser lifecycle verification

The browser owner used to turn every browser exit into a successful helper exit.
The profile lease then reported every helper termination as a closed sign-in
window. Before this change, two disposable-profile regressions reproduced
`browser_closed` for a pending startup command and `Authentication browser
closed` for an event-only lease. Both now report `browser_start_failed`, and
plugin work cannot start until `Browser.getVersion` succeeds.

The owner sends sanitized spawn failure and exit code/signal records over its
existing private IPC channel. CDP retains one terminal error for pending calls,
future calls and lease event waits. IPC disconnection identifies owner loss;
the resolving `exit` promise still serves process cleanup. Unused inherited
owner pipe handles are closed on POSIX so a live browser dropping control is
observable. EOF has a five-second grace period for a browser to finish profile
writes and report its exit before it becomes a control-loss error. Cancellation
and deadlines can interrupt that wait. Completed results settle before cleanup;
the lease aborts its operation signal and reaps the browser before releasing
its profile lock.

## Automated verification

On macOS 27.2 arm64 with Node 24.22.3:

- TypeScript check passed.
- 33 browser/owner/lease/profile-lock/profile tests passed with concurrency 1.
- Regressions exercise the real helper: early exit with a pending command,
  startup gating before an event wait, normal and delayed exit, nonzero exit,
  signal termination, control EOF, IPC loss, immediate retry, cancellation,
  deadlines, completed results, and failed legacy reconnect preserving encrypted
  previous credentials and the same connection/profile identity.
- Owner IPC tests cover spawn failure and exit details; the existing hard-killed
  parent/TERM-resistant browser reaping test also passed.
- Existing profile tests cover reuse, independent profile identity, migration,
  ownership, cancellation, deletion and expiry.

The full suite at concurrency 2 reported 302 passes, two failures, one cancelled
test and one Windows-only skip (306 total). Failures involved credential-peer
startup, the managed-upgrade rehearsal deadline, and a metadata certificate
assertion. The timed-out upgrade test retained its process after cancellation;
that specific test process was terminated to finish collecting the run. These
areas are outside the browser implementation. Credential-peer and metadata
certificate tests subsequently passed in isolation on both the changed source
and a clean HEAD snapshot (three tests per run). The upgrade rehearsal timed
out in an initial isolated rerun, then passed alone with `--test-force-exit` on
both the clean snapshot and the changed source (one test per run). Thus all four
checks from the failing/cancelled files passed separately; the full suite was
not rerun after that. An earlier default-concurrency run under Node 26.8.1 also had
multiple startup/time-limit failures and was interrupted.

## Desktop rehearsal

`scripts/rehearse-authentication-browser.ts` exercises an installed Chrome or
Edge, using only temporary profiles and a synthetic persistent cookie for
`fixture.invalid`. It removes its temporary data in `finally`. It never signs
in to a service or reads a real profile. Set `SWITCHBOARD_TEST_BROWSER` to the
browser executable and run with Node 24; add `--visible` for a visible window.

Visible Chrome 158.0.8127.88 on macOS 27.2 arm64 / Node 24.22.3:

- Managed profile: completed result, normal browser closure, immediate retry,
  persisted synthetic cookie, busy-profile rejection without disturbing the
  original owner, early launch failure, and subsequent retry passed.
- Legacy directory: completed result and persisted synthetic cookie across
  closure/retry were observed in one run. Repeated runs also encountered an
  initial-control timeout or early browser exit on a later launch. The complete
  legacy rehearsal did not pass consistently; its busy-profile and launch-failure
  phases remain unverified on this desktop. The deterministic legacy reconnect
  regression passes, including preservation of previous credentials.
- Node 26.8.1 visible Chrome and headless Edge attempts timed out before initial
  control readiness. They are not successful desktop verification.

No inference about the affected host's exact failure follows from these tests.
Live provider sign-in and packaged desktop behavior still require verification
on that host. Windows native behavior was not run locally; existing Windows
browser CI remains relevant. The shebang-based lease fixture is POSIX-only;
owner protocol and CDP unit checks do not require an installed browser.

## Error copy and recovery review

Using flawless-ui-ux, reviewed the four terminal messages and the existing
connection dialog's source behavior. Startup failure asks the user to close
windows using the profile and retry; normal closure, unexpected exit and lost
control have distinct wording and a retry instruction. Messages contain no raw
browser output, executable paths, profile paths or account details.

The poll error returns to the form with the existing selection and values,
shows the message as React text in the existing alert, and keeps Continue
available. The lease is cleaned up before retry. This is a source/state review;
no claim of rendered-dialog, keyboard or screen-reader verification is made.

## Independent-review corrections

The review found that CDP could kill its owner three seconds into cleanup, while
that owner still needed time to escalate against a TERM-resistant browser. A new
real-helper regression reproduced the live browser PID after lease settlement.

Core now requests owner shutdown over private IPC as soon as a terminal control
failure is recorded. Cleanup never kills the managed owner on a competing timer:
the owner signals its browser, escalates after two seconds, reaps it, and only
then exits. The profile lease waits for that exit. Healthy shutdown retains a
grace period for profile writes. IPC disconnection still starts owner cleanup.
The direct injected-child path retains its own escalation behavior.

This protocol also avoids signalling the Windows owner with SIGTERM, which can
terminate it without running a handler. Windows relay input EOF/errors and output
errors now request owner-driven cleanup. The Windows x64/ARM workflow runs the
owner and CDP unit tests, and its installed-browser rehearsal now closes the
control relay, checks browser PID exit, then immediately reopens the same profile.
These native Windows checks remain pending; they were not run on this Mac.

On macOS 27.2 arm64 / Node 24.22.3, all 35 focused tests passed. New checks prove:

- A ready browser can drop control, ignore SIGTERM and still be reaped before its
  failed profile lease settles. Immediate reuse of the original profile succeeds.
- The IPC shutdown protocol reaps the browser before owner exit and permits a
  second launch on the same disposable profile. This check is portable to Windows.

A combined visible Chrome for Testing 159.0.8154.6 fixture also verified browser
PID exit and immediate managed/legacy profile reuse with a persisted synthetic
cookie. That fixture used `--password-store=basic --use-mock-keychain` only for
its disposable profiles. Standard installed-browser launches still showed startup
or control timeouts; the controlled result does not diagnose that desktop issue.
No production browser arguments or profile encryption settings changed. The
capture-specific fixture and evidence live in the owning plugin repository.

The follow-up full suite (`--test-concurrency=2 --test-force-exit`) reported 308
passes, four failures and one Windows-only skip out of 313 tests. Failing files
were `contracts-peer`, `managed-upgrades-rehearsal`, `peer-github` and `peer`:
peer/server readiness timed out, or the rehearsal child reached its spawn timeout
(SIGTERM instead of its expected deliberate SIGKILL). Isolated rerun outcomes
are recorded with the handoff; this full run is not a green suite result.

The isolated follow-up passed the upgrade rehearsal, GitHub-peer and classic-peer
checks. The contracts-peer file first timed out waiting for its passive relay;
both its tests then passed alone on the changed code and on the clean pre-PR
snapshot. Thus all five tests in the four failing files passed separately; the
full suite was not rerun. After the final Windows relay changes, all 11 owner/CDP
tests passed again locally. Native Windows execution still belongs to CI/re-review.

## Allowlisted terminal diagnostics

The first terminal error now retains a frozen `browserFailure` record containing
only `exitCode`, `signal`, `ready` and `expectedShutdown`. Exit codes accept signed
or unsigned 32-bit integers; signals must match a fixed process-signal allowlist.
Absent or rejected values become null. Readiness means the initial
`Browser.getVersion` completed. Expected shutdown means a programmatic close or
owner stop was requested before this first failure; it does not infer user intent.
Cleanup cannot replace this snapshot with its own exit or signal. Control loss
without a preceding exit record therefore keeps null exit fields.

The optional browser `failure` promise is now part of the plugin contract. It
resolves before pending calls reject and before cleanup starts, allowing a caller
to associate this error with its active operation. Existing generic error codes,
messages, lease ordering and cleanup behavior are unchanged. Core adds no log or
browser-output collection. No stderr, CDP payloads, URLs, paths or credentials are
included in the new record.

All 38 focused browser/owner/lease/profile tests passed on Node 24. New assertions
cover startup exit, ready signal termination, explicit shutdown, invalid IPC
fields, Windows-sized exit codes, immutable first-error metadata and secret
sentinel exclusion. Real-helper event-only lease regressions assert exit/signal
metadata and still immediately reuse the same disposable profile after cleanup.
Native Windows execution and independent review remain required before packaging
another diagnostic release.

The diagnostic-patch full suite reported 313 passes, one failure, one cancelled
test and one Windows-only skip (316 total). Metadata certificate inspection
received no expected certificate error code; the upgrade rehearsal exceeded its
35-second test deadline. All three tests in those two files passed in one isolated
serial rerun on the changed source. The full suite was not repeated; it is not
reported as green. No active installation or existing browser profile was used.
