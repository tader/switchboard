---
title: Install with Docker Compose
route: docs/install/docker-compose/
description: Run Switchboard with the managed Compose release bundle.
---

# Install with Docker Compose

You need Docker Engine with the Compose plugin, or Docker Desktop, and a shell able to run the supplied wrapper. The bundle runs the server and a separate trusted updater. Only the updater has Docker socket access; protect the host and bundle configuration accordingly.

## Download a release bundle

Use the bundle matching your host architecture from [core releases](https://github.com/tader/switchboard/releases/latest). These examples pin **0.17.1**:

- [Linux amd64 / x64 bundle](https://github.com/tader/switchboard/releases/download/v0.17.1/switchboard-compose-0.17.1-x64.tar.gz)
- [Linux arm64 bundle](https://github.com/tader/switchboard/releases/download/v0.17.1/switchboard-compose-0.17.1-arm64.tar.gz)

Create a dedicated folder on a local filesystem shared with Docker. Extract the archive there and open the folder containing the `switchboard` wrapper. Keep the version-pinned `.env` included in the release.

## Start the stack

Edit `.env` if you need a different port or public URL. Defaults bind port 8770 to host loopback only. If you are working from a source bundle without `.env`, copy `.env.example` to `.env` first.

```sh
chmod 600 .env
./switchboard up
./switchboard status
./switchboard logs switchboard
```

Open the one-time setup link in the application logs. Create the first administrator username and password. The local console is at `http://127.0.0.1:8770`. Keep setup links private.

## Enroll the updater

After first sign-in, choose **Admin → Server updates → Create enrollment code**. Use the one-time code locally:

```sh
./switchboard enroll ONE_TIME_CODE
```

Expect `Updater enrolled.` and a connected updater on the Server updates page. The code expires after ten minutes. This is separate from creating the administrator account.

## Operate and recover

```sh
./switchboard status
./switchboard restart
./switchboard backup
./switchboard down
```

Always use the wrapper so the selected release is retained. `down` preserves named volumes; **do not use `down -v`** unless you intend to delete the installation. Keep independent off-host copies of both data and updater state. Backups contain secrets.

If startup fails, read `./switchboard logs --tail 100 updater` and `./switchboard logs switchboard`. Check Docker is running and the bundle folder is shared with Docker Desktop or Colima. Preserve both volumes while investigating recovery state. For remote access, configure a TLS reverse proxy and set `SWITCHBOARD_PUBLIC_URL` to its HTTPS origin; do not expose the initial loopback-only setup casually.

[Maintained Compose operations and recovery guide](https://github.com/tader/switchboard/blob/main/distribution/compose/README.md)

## Next: connect GitHub

[Install the GitHub plugin and verify access](/docs/github/).
