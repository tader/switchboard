# Switchboard with Docker Compose

This bundle runs only the Switchboard application. It does not install an updater or require Docker socket access. Persistent application data is kept in the `app-data` volume.

Install Docker Engine with the Compose plugin, or Docker Desktop, then extract the versioned release bundle into a folder Docker can access. The release bundle includes a `.env` file with the matching image tag. Keep the bundle folder and its `.env` file together.

## Start

```sh
docker compose up -d
docker compose logs switchboard
```

By default, the console is available at `http://127.0.0.1:8770`. Open the one-time setup link in the application logs and create the first administrator password. Never share the setup link or logs containing it.

## Update

Edit `SWITCHBOARD_IMAGE` in `.env` to the version you want, then pull and recreate the application:

```sh
docker compose pull switchboard
docker compose up -d switchboard
```

For example, set `SWITCHBOARD_IMAGE=ghcr.io/tader/switchboard:1.2.3` to install version `1.2.3`. Check the [Switchboard releases](https://github.com/tader/switchboard/releases) for available versions; the web console does not check or install container updates. Keep a backup of the complete data volume before updating.

## Data and access

The Compose file publishes port 8770 on host loopback only. For remote access, configure a TLS reverse proxy and set `SWITCHBOARD_PUBLIC_URL` in `.env` to its HTTPS origin; do not expose the initial setup casually.

The named `app-data` volume contains the database, encryption key, installed plugins and plugin state. `docker compose down` preserves the volume. Do not use `docker compose down -v` unless you intend to delete the installation. Keep independent off-host backups.

## Activity output previews

The app prepares the separate `activity-previews` named volume at startup. Check **Admin → Activity retention** for availability and the retention period. The default is four hours. To test capture, make a new local request that returns JSON or plain text and open its entry in **Activity**.

When upgrading an older stack, keep your current `/data` mount. If you override the app's volume list, include `activity-previews:/activity-previews` alongside it. For example, an installation that already keeps its database in `./data` can use this override with the release bundle:

```yaml
services:
  switchboard:
    volumes: !override
      - ./data:/data
      - activity-previews:/activity-previews
```

Use a dedicated local Docker volume for previews. A missing mount, an unrecognized directory or a volume belonging to another installation leaves capture unavailable. If an older updater created an incompatible store, point only the preview mount at a fresh named volume. Keep the original data mount and encryption key.

Back up application data and exclude the preview volume. Stop Switchboard before restoring data. Ordinary restarts preserve unexpired previews. If the database and volume disagree after a restore or interrupted write, Switchboard discards old previews and resumes capture according to the saved setting. Request history stays in the database. Restoring both sides to the same old checkpoint is indistinguishable from a restart.
