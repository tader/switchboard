#!/usr/bin/env bash
set -euo pipefail
name="switchboard-smoke-${GITHUB_RUN_ID:-local}-$$"
image="${SMOKE_IMAGE:-switchboard:smoke}"
volume="$name-data"
previews="$name-activity-previews"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; docker volume rm "$volume" "$previews" >/dev/null 2>&1 || true; }
trap cleanup EXIT
start() {
  docker run -d --network none --name "$name" -v "$volume:/data" "$@" "$image" >/dev/null
  for attempt in {1..60}; do
    if docker exec "$name" node -e "fetch('http://127.0.0.1:8770/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then return; fi
    sleep 1
  done
  echo "Switchboard did not become ready" >&2
  exit 1
}
# Start with only app data, then add preview storage to that same installation.
start
docker exec "$name" sh -c 'test -s /data/switchboard.db && test "$(id -u)" = 0 && test "$(stat -c %U /data/switchboard.db)" = node'
docker logs "$name" 2>&1 | docker exec -i -u node "$name" node --input-type=module -e '
  import fs from "node:fs";
  const token = fs.readFileSync(0, "utf8").match(/\/invite#(\S+)/)?.[1];
  const response = await fetch("http://127.0.0.1:8770/api/auth/invite", {
    method: "POST", headers: {"content-type": "application/json"},
    body: JSON.stringify({ token, password: crypto.randomUUID() }),
  });
  if (!response.ok) throw Error("Smoke setup failed");
  fs.writeFileSync("/data/smoke-session", response.headers.get("set-cookie").split(";")[0], { mode: 0o600 });
'
docker rm -f "$name" >/dev/null
# Two different container paths can point at the same underlying data.
docker run --rm --network none -v "$volume:/data" -v "$volume:/activity-previews" \
  -e SWITCHBOARD_ACTIVITY_PREVIEW_ROOT=/activity-previews "$image" \
  node -e 'if (process.env.SWITCHBOARD_ACTIVITY_PREVIEW_ROOT) process.exit(1)'
start -v "$previews:/activity-previews" -e SWITCHBOARD_ACTIVITY_PREVIEW_ROOT=/activity-previews
docker exec -u node "$name" node --input-type=module -e '
  import fs from "node:fs";
  import assert from "node:assert/strict";
  const root = "/activity-previews";
  assert.equal(fs.statSync(root).mode & 0o777, 0o700);
  assert.equal(fs.statSync(root).uid, process.getuid());
  fs.accessSync(root, fs.constants.W_OK);
  const marker = JSON.parse(fs.readFileSync(root + "/generation.json"));
  assert.ok(marker.checkpoint && !marker.retiring);
  const cookie = fs.readFileSync("/data/smoke-session", "utf8");
  const response = await fetch("http://127.0.0.1:8770/api/admin/activity-retention", { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).capture, { available: true, reason: "ready" });
'
