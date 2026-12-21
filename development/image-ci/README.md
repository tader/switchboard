# Image CI execution

The previous release-PR image job spent about seven minutes waiting on the global
`edge` concurrency group, followed by an eight-minute job. It repeated caller
unit checks, switched between isolated builders during Compose validation,
repeated platform builds for export, and built ARM64 through QEMU.

Architecture builds now run on native AMD64 and ARM64 runners. The application
image uses an architecture-scoped Actions cache, and container smoke checks run
on both architectures. The caller can mark an exact revision already validated;
standalone/release callers still run typechecking and unit tests. The source ref
resolves once to keep both architectures and publication on the same immutable
commit.

The required `image / build` job aggregates every architecture/test result and,
when publishing, assembles the application manifest from the tested digest sets.
Only tag publication is serialized. Older builds retain their immutable revision
tag but cannot move `edge` away from current main. Release-tag selection still
uses the existing stable-release validation. Registry exports reuse local tested
build graphs and do not repeat compilation or cache uploads.

Docker Compose deployments use the application image only and update by changing
the image tag in `.env`. The updater image and Compose-managed update rehearsals
have been removed. Manifest tests reject incomplete/malformed artifacts and
foreign tags before any registry operation. Workflow validation uses actionlint.
Hosted CI verifies native AMD64/ARM64 execution; actual release publishing
happens after approval.

PR unit checks, image builds and runtime packaging use the same `github.sha`
(including the tested merge commit for PR events). Non-stable publication passes
its GitHub token explicitly; authenticated current-main and stale-tag behavior
are exercised by the manifest tests.
