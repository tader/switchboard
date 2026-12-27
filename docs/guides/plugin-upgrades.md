---
title: Upgrade plugins safely
adminOnly: true
order: 21
---
# Upgrade plugins safely

If you already updated and a connection stopped working, keep the connection, old files and any earlier backup. Make a fresh backup before attempting recovery. A new sign-in cannot restore local records or a paired device’s history.

## Before approving an update

1. Expand each row marked **Migration notice**. Check the source, version and permissions. Read the plugin’s upgrade instructions for the exact release. Record both release commits and the repository folder while the old version is available.
2. Check which connections share an account or depend on a sign-in connection. Record their owners, access levels and any saved calls you need to verify. Keep the existing application settings. Schedule downtime if an offline conversion is needed.
3. Stop Switchboard and back up the entire data directory, including the database, secret key, plugins, profiles and plugin data. Include separately mounted storage, external keys, configuration and the previous server version. Protect this backup as carefully as the running instance.
4. Restore to a separate directory and verify the copy before changing production. Keep the test instance disconnected from external services and production volumes. Never run two instances against the same directory or let a copied device session connect to its service.

## Choose a recovery path

| Existing connection | What to do |
| --- | --- |
| Local database with a documented importer | Keep the original database and connection. Use the local conversion below. |
| Compatible session, linked device or shared account | Check the plugin’s supported transitions. Review the sign-in source first, then each dependent connection. Keep original program profiles and write receipts. |
| Fresh authorization required | Follow the plugin guide. Use the original account when switching methods. If a separate connection is required, keep the old one until you have checked saved calls, client access and sharing. |

If the source changed, the release lacks instructions or a required account cannot be verified, stop and ask the maintainer before transferring credentials. Approving permissions does not transfer a session. A green network rating does not guarantee data compatibility.

## Rehearse offline conversion

Apply the reviewed plugin update on the copy, then stop Switchboard. Run the matching server version against the copy with its original key. For Docker, use a one-off container with the copied volumes and the migration command in place of server startup. Verify the mounted paths first.

For a supported local database, replace the two identifiers and preview the conversion.

```sh
node server/plugins/migrate-local.ts PLUGIN_ID CONNECTION_ID
```

For host-managed credentials, use a transition file independently checked against the old and new releases, account, permission declaration and destinations. Never put secrets in this file. See [the transition file requirements](https://github.com/tader/switchboard/blob/main/docs/plugins.md#preserve-sign-ins-during-an-upgrade) and check the instructions for your installed version.

```sh
node server/plugins/migrate-host.ts REVIEWED_FILE CONNECTION_ID
```

Check the preview against the intended connection and releases. Repeat the same command with `--apply REVIEW_CODE` using the returned review value. Preview each connection separately. If a check fails, keep the original and investigate before continuing. Never edit the database to force a match.

## Verify or roll back

Check the restored records, account bindings and access levels. After a successful rehearsal, take a fresh stopped backup of production and repeat the steps there with new previews. Restart and try a read-only request before enabling writes or background activity. Check saved calls and confirm that restricted clients still have only their intended access.

If verification fails, stop the server. Preserve the failed state separately and restore the matching server version, configuration, key and complete data backup together. Restoring a backup loses later local changes and cannot reverse actions at external services.
