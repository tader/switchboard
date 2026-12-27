---
title: Upgrade plugins safely
adminOnly: true
order: 21
---
# Upgrade plugins safely

If you already updated and a connection stopped working, keep the connection, old files and any earlier backup. Make a fresh backup before attempting recovery. A new sign-in cannot restore local records or a paired device’s history.

## Review connection impact

Choose an update in [Plugins](/admin/plugins). Expand **Affected users** for each service to see who may need to sign in again. Counts cover local connections, including those using affected dependencies. Check shared connections on their source instance. Switchboard cannot predict whether a remote service will accept a saved session.

Select **Review permissions** to continue. If an update is blocked, finish pending migrations on the current release or resolve the source or storage issue first. You can update unaffected plugins separately. If a connection changes during review, start a new preview.

Before replacing executable plugins, Switchboard creates a recovery snapshot in `upgrade-backups` under the data directory. It contains the instance database, installed plugins, legacy plugin data and persistent storage. It excludes the encryption key, private storage, cache, external files and separate host approvals. Keep your own full backup. Stop external writers before updating. Linked files, insufficient space or changing files can prevent a snapshot. Allow space for the snapshot and a restore copy. Keep the backup ID shown after updating. Snapshots remain on disk until the administrator removes them.

For a supported automatic local migration, approving the update lets the isolated importer read a copy of each affected database. Switchboard stages and checks the results before switching the connections together. It keeps the original files. If conversion fails, the update rolls back. Check the original database and read the plugin instructions before trying again.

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

## Rehearse a group of offline transfers

For compatible database-only transfers, prepare a local JSON array. Each entry has a `connection` ID and a `transition` object containing the independently reviewed policy for that connection. Each connection must pass its own checks before the group can start. Finish any prerequisite sign-in and sharing steps first. Use the individual command for operations that also import local storage.

With Switchboard stopped, run the following against the intended data directory.

```sh
node server/plugins/migrate-host.ts REVIEWED_FILE --group
```

This tests the writes in a transaction and rolls them back. Compare the returned connections and commits with your review. Repeat with `--apply REVIEW_CODE` to create a snapshot and commit the group together. If any transfer fails, the group is rolled back. Protect the file and preview as you would other account metadata.

## Restore an automatic snapshot

Stop Switchboard and use the original key, data directory and matching server version. The backup ID is also the name of the snapshot directory under `upgrade-backups`.

```sh
node server/plugins/upgrade-backup.ts BACKUP_ID
```

The command verifies integrity and prepares a test copy. To replace the **entire instance database** and the included directories, repeat with `--apply`. This affects every user and displaces later changes, including changes to access rights. The displaced files remain in a separate `before-restore-` directory. Check permissions and reconcile private storage and external programs before reopening access. Use your full independent backup if you also need to restore excluded data.

## Verify or roll back

Check the restored records, account bindings and access levels. After a successful rehearsal, take a fresh stopped backup of production and repeat the steps there with new previews. Restart and try a read-only request before enabling writes or background activity. Check saved calls and confirm that restricted clients still have only their intended access.

If verification fails, stop the server. Preserve the failed state separately and restore the matching server version, configuration, key and complete data backup together. Restoring a backup loses later local changes and cannot reverse actions at external services.
