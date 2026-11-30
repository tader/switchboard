---
title: Advanced updater setup
adminOnly: true
order: 21
---
# Advanced updater setup

Use this guide for a host-managed checkout, an existing custom Compose stack, or manual recovery. For the standard Compose bundle and macOS app, start with [Server updates](/docs/guides/managed-upgrades).

## Host launcher requirements

Version checks work with existing checkout, Compose and custom starts. Managed upgrades are optional. Keep using your existing start command if you prefer manual updates.

To adopt host-managed upgrades, use a compatible release with the Server updates page and gated startup support. The [complete Compose bundle](/docs/guides/managed-upgrades#docker-compose) does not need host build tools. For a host-managed checkout, install Node 24.10 or newer, Git and npm on the host. Compose mode also requires Docker Engine 25 or newer and Docker Compose v2 with `config --format json`, `--no-deps`, and `--pull never` support. The application container must have no Docker socket or Docker control access. The updater runs on the host as the owner of the instance and connects **outbound** to the application's authenticated updater API. It opens no network listener.

Use a dedicated updater credential, created through one-time enrollment. A general administrator API token cannot authenticate the updater. Only full-access administrators can check, enroll or request upgrades; scoped tokens, MCP credentials and peer credentials cannot manage upgrades.

Create a settings file outside your application and persistent data directories. Restrict it to its owner (`chmod 600`). Use absolute paths. Preserve any encryption key supplied through the environment in this settings file's `env` or in the host service's stable environment. Never put credentials in your source checkout, public issue reports or command output.

```json
{
  "instance": "primary",
  "mode": "checkout",
  "dataDir": "/srv/switchboard-data",
  "stateDir": "/srv/switchboard-updater",
  "appUrl": "http://127.0.0.1:8770",
  "initialRelease": "/srv/switchboard",
  "env": {
    "SWITCHBOARD_HOST": "127.0.0.1",
    "SWITCHBOARD_PORT": "8770",
    "SWITCHBOARD_PUBLIC_URL": "https://switchboard.example.com"
  }
}
```

`dataDir` is the full persistent state: database, encryption key, installed extensions, extension state and browser profiles. Persistent state must fit within this directory; external symbolic links are refused. The updater state directory holds the launcher, immutable releases, recovery journal and owner-only full backups. It must be separate from both data and code. Allow disk space for preparation, a full backup, and failed-candidate diagnostics. Keep independent off-host backups as well.

`appUrl` must reach the instance directly during gated startup, including while `/readyz` reports 503. A proxy that hides unhealthy containers is unsuitable. Use a host loopback port mapping for Compose, or a private direct HTTPS endpoint. Loopback HTTP is accepted; remote HTTP is refused.

From the compatible source checkout, install the external launcher:

```sh
node updater/main.ts setup /srv/switchboard-updater-settings.json
```

In **Admin → Server updates**, choose **Create enrollment code**, then enroll the installed launcher. Codes expire in ten minutes and work once. The command stores the dedicated credential in the owner-only settings file. Avoid retaining the code in shell history.

```sh
node /srv/switchboard-updater/launcher/main.ts enroll /srv/switchboard-updater-settings.json ONE_TIME_CODE
```

For a checkout, stop your existing application and disable its previous automatic restart service before launching the managed process. This is an explicit adoption step; the launcher will not stop an unmanaged server. Your original checkout and local changes are preserved. Future targets are fetched into separate release directories, installed and built before cutover.

```sh
node /srv/switchboard-updater/launcher/main.ts launch /srv/switchboard-updater-settings.json
```

The launcher owns application starts and stops after adoption. The instance also takes an OS-released database lock to prevent concurrent servers from using its data. Do not run the old start command against that data while managed operation is enabled.

## Existing host-managed Compose installations

Use `"mode": "compose"` and a fixed Compose project/service. `env` is for checkout starts; Compose retains its existing service environment and `.env` resolution. Add:

```json
{
  "files": ["/srv/switchboard/compose.yaml"],
  "project": "switchboard",
  "service": "switchboard",
  "directory": "/srv/switchboard",
  "sourceBuild": false
}
```

Place that object under the `compose` key in settings. For a bind mount, `dataDir` must exactly match the host directory mounted writable at `/data`. For a named volume, set `dataDir` to `/data` and add `"dataVolume": "switchboard_data"` inside `compose`, using the exact Docker volume name (including any project prefix). The controller verifies this against the resolved Compose configuration. Compose backups use the immutable previous image as an isolated helper without networking or application environment variables.

Use a host directory shared with Docker for `stateDir`; helper containers must be able to mount its backup and rehearsal directories.

Only one replica of the configured service is supported. Application state belongs in the configured data mount. The one supported additional writable mount is a dedicated Activity preview volume at `/activity-previews`, outside application data and updater snapshots. Set `compose.previewVolume` to its exact volume name. Capture requires distinct default-local named data, updater-state and preview volumes with no driver options; backing mountpoints are inspected for overlap. Bind-mounted installations can continue without capture. Other writable mounts, Docker socket access and privileged application containers are refused. Read-only configuration mounts, networks, labels and unrelated services are retained.

For the distributed Compose bundle, use the matching updater image and `./switchboard up`. The wrapper validates and migrates retained settings, provisions a private store, and activates capture before opening the app. Do not add capture environment flags by hand. The retention page reports whether the connected server can capture output. Reinstall checkout launchers with the matching `setup` command so their preview control and shared storage modules are available.

Preview store identities and a restore fence are retained in updater state, independently of application backups. Do not remove that control record when changing preview configuration. Restore retires previously bound stores even if the current volume setting is missing or changed. An unrelated nonempty directory is never adopted, and unknown files are preserved during cleanup. Keep updater state stable outside the release tree.

Changing or removing the last preview volume also discards retained previews in the previous store. Keep the old volume available until activation completes. If it cannot be retired, activation remains closed; restore access and retry `./switchboard up`. A fresh installation without a preview mount can start without capture. Startup and restart resolve interrupted upgrade journals under the controller lock before opening the application. A recovery-required journal keeps the application stopped until explicit owner recovery.

Set `sourceBuild` to `true` to build pinned source locally instead of pulling a prebuilt image. A source-built Compose upgrade does not depend on a published remote image. Preparation builds or pulls while the old service continues serving. Cutover uses an immutable image override saved in the updater state directory; it never runs `compose down`, rebuilds during outage, or recreates other services.

Start the enrolled controller with:

```sh
node /srv/switchboard-updater/launcher/main.ts run /srv/switchboard-updater-settings.json
```

For future manual Compose commands, include the generated override after your original files, or Compose may switch back to the original image:

```sh
docker compose --project-directory /srv/switchboard -p switchboard -f /srv/switchboard/compose.yaml -f /srv/switchboard-updater/active-compose.json ps
```

## Keep the launcher running

On Linux, a user systemd service can supervise the launcher. Replace the executable and settings paths with your absolute paths; use `run` instead of `launch` for Compose. Enable user lingering if the service must run after logout. `KillMode=process` lets the application survive a controller restart; the data lock and recovery journal prevent concurrent starts.

```ini
[Unit]
Description=Switchboard managed launcher

[Service]
Type=simple
ExecStart=/usr/bin/node /srv/switchboard-updater/launcher/main.ts launch /srv/switchboard-updater-settings.json
Restart=on-failure
RestartSec=5
KillMode=process
UMask=0077
Environment=PATH=/usr/local/bin:/usr/bin:/bin

[Install]
WantedBy=default.target
```

Save as `~/.config/systemd/user/switchboard-updater.service`, then run `systemctl --user daemon-reload` and `systemctl --user enable --now switchboard-updater`.

On macOS, a LaunchAgent runs while its owner is logged in. Save an owner-readable plist in `~/Library/LaunchAgents/`, with absolute paths and the Node executable returned by `command -v node`. Do not use shell substitutions inside the plist. Use `run` for Compose.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.switchboard.updater</string>
  <key>ProgramArguments</key><array>
    <string>/opt/homebrew/bin/node</string>
    <string>/srv/switchboard-updater/launcher/main.ts</string>
    <string>launch</string>
    <string>/srv/switchboard-updater-settings.json</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>Umask</key><integer>63</integer>
</dict></plist>
```

Adjust the service PATH so Git, npm and Docker (Compose mode) are available. `setup` installs the launcher files; registering either host service is a separate manual step.

Load it with `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.switchboard.updater.plist`. LaunchAgent jobs are per-user; unattended operation after logout needs an appropriately configured system service.

## What happens during an upgrade

1. The controller journals the selected exact commit or digest outside code and backups, prepares the release, and rehearses database migrations on a disposable online database copy. The rehearsal never loads extensions, decrypts credentials or contacts providers.
2. Cancellation is accepted until cutover. Preparation may finish before cancellation takes effect; no deployment follows a cancelled job.
3. Cutover blocks new service requests, pauses core collectors and peer activity, and waits up to 30 seconds for finite requests while their extension resources remain loaded. It then disconnects long-lived streams and sockets, disposes extensions and releases browser profiles. The old process stops entirely before a full persistent-data snapshot is taken. Arbitrary extension-owned producers have no separate pause contract and may continue until disposal; extensions must stop their own workers and release resources when disposed.
4. Backup time is part of the outage. Its duration depends on your data size and storage; there is no fixed downtime promise.
5. The candidate runs migrations and exposes authenticated staged readiness while normal requests and extensions remain gated. `/healthz` reports process liveness; `/readyz` only succeeds after normal operation opens.
6. After staged readiness, the controller durably records the irreversible opening boundary, then permits extension initialization, background work and normal requests. The Server updates page reconnects and shows the result and measured durations. Requests to providers are never automatically replayed.

The 30-second limit applies to finite-request draining, not arbitrary extension cleanup. The updater bounds its drain API wait to 60 seconds and then attempts to stop the old service. Checkout mode waits up to 45 seconds after SIGTERM and refuses backup or candidate start if the process is still alive. Compose uses a 45-second stop timeout (Docker may forcibly stop the container after it expires) and verifies that the service is stopped. A cleanup error leaves the checkout process gated with its data lease held; a stalled cleanup or uncertain stop requires owner recovery. No snapshot is accepted while the old service is still running. Detached workers outside the application’s managed lifecycle remain the responsibility of their trusted extension.

## Waiting for updater

1. Cancel the queued upgrade. A queued cancellation takes effect immediately, even if the updater is unavailable. During preparation, **Cancellation requested** remains visible until the updater confirms it; the server will not be restarted for that upgrade.
2. In the Compose directory, run `docker compose ps updater` and `docker compose logs --tail 80 updater`. Empty logs alone do not prove that the configuration is valid. An enrolled updater can still be unable to read its Compose files or access the configured data mount.
3. Check that the updater can read every configured Compose file, the bundle’s `.env` file and any referenced files. Mount the actual bundle directory, including `compose.yaml`, at the same absolute path inside the updater. A mistyped bind source can create an empty directory instead.
4. Match the storage settings to the application’s `/data` mount. The supplied examples use named volumes. A custom bind-mount installation must use the exact host data path and expose its updater state directory at the same absolute host path: Docker helper containers resolve bind sources on the Docker host. Do not configure named-volume settings for bind-mounted data.
5. After correcting settings or mounts, recreate only the updater with `docker compose up -d --no-deps updater`. Refresh **Server updates**, check that it is connected, then request a new upgrade. A cancelled or failed upgrade is not resumed automatically.

If validation fails before preparation, the page reports that the installation could not be validated and the server was left running. The updater records the local diagnostic in `last-preflight-error.json` in its owner-only state directory. Check that file locally; Compose files, settings and diagnostics may contain private information. Polling errors are logged without subprocess output.

## Recovery

Completed job records remain under `history/`; `last-success.json` identifies the last successful upgrade and its backup. The owner-only `journal.json` identifies the previous and candidate releases, job phase, backup and whether normal operation may have opened. Retain the previous release/image and last successful backup. After a successful API-driven desktop upgrade on macOS or Windows, the updater can remove obsolete prepared runtimes and recorded snapshots. It keeps the running supervisor’s runtime, the active release and its immediate rollback release and snapshot.

If startup fails **before** the opening boundary, the controller stops the candidate, preserves failed data, restores the matching full snapshot and previous release/image, checks staged readiness and opens the old release. Old binaries refuse a database schema newer than they support.

A controller restart resumes recovery from the journal and does not replay a deployment. Interrupted preparation is marked failed and can be requested again as a new job. If the journal says `opening` or `recovery-required`, automatic restoration is disabled: the application or an extension may already have written data or performed external actions. A failed rollback also requires owner recovery. The UI deliberately shows only scrubbed diagnostics; inspect local settings, disk space and the journal as the instance owner. Subprocess output is withheld because it may contain secrets.

For explicit recovery:

1. Stop the controller's host service and all application processes/containers for this instance. Prevent automatic restarts. Confirm they have released the data directory.
2. Save a separate owner-only copy of the current data and journal before changing anything. Decide whether preserving current writes or restoring the snapshot is appropriate. Restoration after opening can discard writes. External side effects cannot be undone.
3. Select a release/image matching the chosen database schema. Restore the **entire** matching snapshot, including `secret.key`, extension state and browser profiles, if restoring. Never combine a database from one backup with a key from another.
4. For checkout mode, update the owner-only `current.json` release pointer. For Compose, keep the matching generated image override. Remove a stale `.server-lock` metadata file only after confirming no server remains; the separate SQLite lease prevents concurrent use.
5. Verify readiness with the selected release. After recording your recovery decision separately, archive the old journal and remove its active copy before starting a fresh controller. Enroll again if the restored data predates enrollment. Check the Server updates page before requesting another upgrade.

You can disconnect the updater credential from the Server updates page while no upgrade is active. This does not stop the application. Disable the host service as well to stop polling.

Reference: [Docker Compose service recreation](https://docs.docker.com/reference/cli/docker/compose/up/), [Docker startup health probes](https://docs.docker.com/reference/dockerfile/#healthcheck), [Node SQLite backup](https://nodejs.org/api/sqlite.html#sqlitebackupsource-destination-options), [systemd services](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html), [systemd process lifetime settings](https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html), and [Apple launchd jobs](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html).
