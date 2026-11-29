---
title: Install on macOS
route: docs/install/macos/
description: Set up a local Switchboard server with the macOS menu bar app.
---

# Install on macOS

The menu bar app manages a local Switchboard server. You need **macOS 14 or later**, on Apple Silicon or Intel. Node, npm, Git and Xcode are not required.

## Download the app

Open the [macOS releases](https://github.com/tader/switchboard-macos/releases/latest). Release **0.6.1** provides signed and notarized ZIPs:

- [Apple Silicon (arm64)](https://github.com/tader/switchboard-macos/releases/download/switchboard-macos-v0.6.1/Switchboard-0.6.1-arm64.zip)
- [Intel (x86_64)](https://github.com/tader/switchboard-macos/releases/download/switchboard-macos-v0.6.1/Switchboard-0.6.1-x86_64.zip)

Extract the ZIP, move **Switchboard.app** to Applications, and open it. Use the published release ZIP rather than an unsigned development artifact.

## Set up your server

1. Choose **Set Up Switchboard**. Keep the recommended local folders and loopback network settings for a first installation.
2. The app downloads and verifies a compatible stable core runtime. Your browser opens the one-time administrator setup page.
3. Choose an administrator username and password in the browser. The app detects completion and pairs its updater automatically.
4. Open Switchboard from the menu bar. You should see Connections at `http://127.0.0.1:8770`.

Default data lives in `~/.switchboard`. Keep that folder and its encryption key backed up together. Use a separate empty data folder and unused port for a demo; stop an existing server before adopting its data.

## If setup does not finish

Use **Continue Account Setup** to reopen the account form. For an expired link on an older server, restart Switchboard to obtain a fresh one.

If setup stops while looking up server releases because GitHub's anonymous API limit is exhausted (HTTP 403 with no requests remaining), either wait for the limit to reset and retry **Set Up Switchboard**, or save an optional GitHub token in **Settings → Updates** and retry setup. This can happen even when all runtime assets are already published; it is separate from an incomplete release.

If a runtime is missing, wait for the core release assets to finish publishing, then retry. Under **Settings → Updates → Server**, use **Check for updates…** or **Advanced → Maintenance → Reinstall Selected Release**. Reinstallation preserves data; keep backups before recovery. An occupied port is a separate problem: choose a free port or stop the process you own that uses it. Do not delete ownership leases.

The optional GitHub token in **Settings → Updates** raises release-download limits. It does not create a GitHub service connection. After changing it, stop and start the server to apply its plugin-install fallback.

[Maintained macOS instructions](https://github.com/tader/switchboard-macos#readme)

## Next: connect GitHub

[Install the GitHub plugin and verify access](/docs/github/).
