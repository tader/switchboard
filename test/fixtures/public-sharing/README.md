# Frozen bridge/core compatibility fixtures

These MIT-licensed source snapshots exercise the actual historical bridge and
core implementations without requiring Git history, GitHub access or an old
Node installation during a test. They contain only tracked `server/`, `updater/`,
`shared/`, `plugins/`, `package.json` and `LICENSE`; dependencies and the running
Node executable are supplied in the isolated test directory.

- `baseline-runtime.tar.gz`: baseline `3c63556` (full revision in `manifest.json`).
- `v1-runtime.tar.gz`: superseded draft v1 `8751a97502ce986e7333d265a662eb40fad1e254`.

Reproduce each snapshot from its recorded revision:

```sh
git archive --format=tar.gz --output=<archive> <revision> server updater shared plugins package.json LICENSE
```

The manifest records each revision and archive SHA-256. The compatibility test
checks the digest before extracting, runs those frozen bridges with their own
Controller code, and selects either the frozen baseline core or the current
core as a prepared runtime. The current implementation is copied directly from
the checkout. No historical instructions or local deployment configuration are
included.

The matrix covers current bridge/baseline core, baseline bridge/current core,
v1 bridge/current core, and current bridge/current core. In particular, a v1
bridge's correlated response from a v2 core is not evidence that the bridge
supports priority Stop.
