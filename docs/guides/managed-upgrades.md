---
title: Update Switchboard
adminOnly: true
order: 20
---
# Update Switchboard

Switchboard updates are performed outside the web console. Use the instructions for the platform that runs your server. Before applying [plugin updates](/admin/plugins), check [how to preserve connections and local data](/docs/guides/plugin-upgrades).

Docker Compose installations are updated manually by changing `SWITCHBOARD_IMAGE` in `.env`; they do not use a server updater. See [Docker Compose updates](#docker-compose).

## Choose your setup

- **Docker Compose:** [Update the image tag in `.env`](#docker-compose).
- **macOS:** Use [Switchboard for macOS](https://github.com/tader/switchboard-macos) to manage and update its local server.
- **Windows:** Use [Switchboard for Windows](https://github.com/tader/switchboard-windows) to manage and update its local server.
- **Git checkout:** [Update the source checkout](#git-checkout) and restart the server.

Keep an independent backup of your server data before changing how an existing installation starts. Retain its database, encryption key, installed extensions, extension state and browser profiles together.

## Docker Compose

The Compose release bundle contains the application and a version-pinned `.env`. To install a newer version, change the image tag in that file and recreate the application:

```dotenv
SWITCHBOARD_IMAGE=ghcr.io/tader/switchboard:1.2.3
```

```sh
docker compose pull switchboard
docker compose up -d switchboard
```

Choose a published version from [Switchboard releases](https://github.com/tader/switchboard/releases), then update `SWITCHBOARD_IMAGE` in `.env` from the Docker host. The web console does not check or install container updates. The Compose stack only needs Docker Compose and the application image; do not mount the Docker socket for Switchboard.

The default Compose file stores application data in the `app-data` volume. `docker compose down` preserves data; do not use `docker compose down -v` unless you intend to delete the installation. Keep independent off-host backups.

The bundle uses a separate named volume for Activity output previews. When upgrading an older installation, keep the same `/data` mount, including an existing host directory. If you override the volume list, include `activity-previews:/activity-previews`. Check [Activity retention](/admin/activity-retention) after recreating the container.

Exclude the preview volume from backups. Stop the app before restoring application data. Normal restarts preserve unexpired previews. If the database and preview volume no longer match, Switchboard discards the old previews and resumes capture according to the saved retention setting.

## macOS

[Switchboard for macOS](https://github.com/tader/switchboard-macos) manages a local server from the menu bar, including initial setup, start/stop, login startup and server upgrades. It downloads its own prepared runtime, so the app does not need a separate Node, Git or npm installation.

> [!NOTE]
> Check the app repository for current release availability and installation instructions.

With a compatible app build:

1. Open **Switchboard** and review its settings. The default data folder is `~/.switchboard`; the default address is `127.0.0.1:8770`.
2. Choose **Set Up Switchboard**. The app downloads the runtime and opens administrator setup in your default browser.
3. Create your administrator password in the browser. The app pairs the updater automatically; no enrollment code needs to be copied.
4. Open **Updates** in the app to check for and install server releases. The web console does not check or install server updates.
5. Optionally enable **Open app at login** and **Start server when the app opens** in the app's Settings.

To adopt existing compatible data, stop the previous server and disable its old automatic launcher before selecting that data folder in the app. Closing Settings keeps the server running; **Quit** stops the app's server and updater.

## Windows

[Switchboard for Windows](https://github.com/tader/switchboard-windows) manages the local server from the system tray. Use the manager's **Updates** action to check for and install server releases. The web console does not check or install server updates.

## Git checkout

For a source checkout, update the code and dependencies on the host. Back up your data and stop the server first; keep any local changes before updating.

From the checkout directory, fast-forward to the desired revision, reinstall dependencies, rebuild the web app, then start the server using your normal command:

```sh
git pull --ff-only
npm ci
npm --prefix web ci
npm --prefix web run build
```

Do not run the server and update commands concurrently against the same checkout.
