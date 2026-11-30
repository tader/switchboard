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
