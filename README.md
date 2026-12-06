# BetterSync

Small Obsidian plugin for synchronizing vault files and directories through one self-hosted CouchDB database. Designed for desktop, laptop and phone, with no master client and no device registry.

**Status: 0.5.22 schema-5 prerelease; full device acceptance remains open.** Chunked revisions can reuse verified local bytes instead of downloading them again. Existing 0.5.x installations keep their database; older schema-4 installations still require a fresh test vault and database. See [release notes](docs/RELEASE-0.5.22.md) and [remaining device checks](docs/CHUNKED-TRANSFER-VERIFICATION.md).

## Install the test build

1. Use a disposable test vault and a dedicated, empty CouchDB database.
2. Install `Jovlang/BetterSync` via BRAT using the `0.5.22` prerelease tag, or copy the release's `main.js` and `manifest.json` into `<vault>/.obsidian/plugins/bettersync/` on each device and reload Obsidian. Enable BetterSync under Community plugins.
3. Use Obsidian 1.12.3 or later (public binary append support is required). Enter the HTTPS server URL, database, username and password. Test the connection, select **Set up encryption**, save the recovery code outside the vault, then enable Sync. On other devices, enter the same recovery code.
4. On the device containing your notes, confirm **Upload**. Start the other devices with empty vaults and confirm **Download**.
5. Run [the three-device acceptance checklist](docs/ACCEPTANCE.md).

There is deliberately no first-time merge of two populated vaults. Canceling the transfer confirmation does not transfer notes; an already confirmed encryption setup may have created the database configuration. Retry can reopen the setup prompt. Resume after a confirmed setup is automatic.

On iPhone, place the plugin files in the vault's plugin folder using a Mac/PC or an iOS file-management method that can access `.obsidian`; do not copy another installation's `data.json`. Community-plugin installation from an archive is not an App Store installation.

## Daily use

**Open release blocker:** an approximately 88 MB MOV caused a repeated freeze/restart loop on iPhone. The identified whole-ciphertext/multipart allocation path is removed in this preview. One whole source read remains because the portable Obsidian API has no range reader; actual mobile memory and responsiveness still require measurement. See [the investigation](docs/LARGE-ATTACHMENT-INVESTIGATION.md). Physical-iPhone acceptance is outstanding.

Create, edit, delete or rename files and directories normally. Sync runs roughly every three seconds while Obsidian is running. iOS can suspend the app in the background; sync resumes when the app returns to the foreground. Local editing works without the server.

A concurrent edit preserves the local text in a normal `*.sync-conflict-<client>-<content>.md` file and converges the main path to the server version. Conflict copies also sync to the other devices. They can be compared, edited or removed normally. Deletion against a newer edit keeps the newer remote note; an offline edit against a deletion becomes a conflict copy, leaving the original path deleted.

Regular non-dotfiles (including attachments and Canvas) and directories (including empty ones) synchronize. Any file or directory whose name starts with `.` is excluded at every depth, as is the active Obsidian configuration folder when it has a custom non-dot name. This includes `.obsidian`, the local recovery directory `.trash`, and files such as `.env` or `folder/.secret`. The fixed per-file limit is 200 MiB (209,715,200 bytes); larger files stay local and report a sync error. Settings, plugins, themes and other dotfiles stay local. Remote file deletion uses the vault's local trash; empty directory tombstones remove only the empty directory itself.

The normal states are **Synced**, **Syncing…**, **Offline**, **Conflict** and **Sync error**. Use **Retry** after fixing a connection problem. Connection errors stop automatic aggressive retries; temporary failures are retried. The Conflict indication stays visible for the current plugin session after a conflict occurs; conflict copies remain ordinary files after restart.

Open **Sync activity** from the status bar, BetterSync settings, or the command palette to see the files currently syncing, transfer progress when available, and unresolved failures with retry guidance. The latest 50 activity entries are kept in memory only on this device and cleared when the plugin reloads.

An attachment interrupted during a risky read or local write, or repeatedly failing, pauses with **Sync error** while other files continue. A checkpointed network interruption gets one automatic startup recovery attempt; another interruption pauses it. Its local file remains untouched by the pause. Use **Retry** to attempt it again; reopening the app or restoring connectivity does not clear a safety pause. Network failures, including timeouts, retry automatically with bounded backoff. A native HTTP request that is still settling retains its slot; BetterSync does not start duplicate requests.

### Mass deletion protection

If a scan finds at least 90% of your previously synced local files missing (with at least 10 known files), BetterSync holds outgoing deletions. New and modified files can still upload, and incoming sync continues. The hold survives restart. Check that the vault storage is available, then use **Retry** in **Sync activity** to review the number of missing files and folders. **Keep paused** sends nothing; **Sync deletions** approves only the reviewed paths and revisions. Restoring all missing items releases the hold. An incomplete inventory never authorizes outgoing deletions.

### Local sync progress

BetterSync migrates older embedded progress out of `data.json` after verifying the new snapshot; this does not change the CouchDB schema. `data.json` keeps settings, secret references, encryption setup and a small reference to local sync progress. Frequent saves touch only `sync-state.json` and its previous verified snapshot, `sync-state.backup.json`, in the same plugin directory. Do not commit or copy any of these files between installations.

Obsidian's portable adapter does not guarantee atomic replacement or power-loss durability. If the current snapshot is missing or damaged, BetterSync pauses rather than using an older checkpoint or assuming an empty baseline. Keep both files and the vault contents for recovery; do not replace the current snapshot with the backup blindly. Older plugin builds cannot read the split progress after migration.

If `data.json` is unreadable or invalid, or is missing while either local progress file remains, BetterSync pauses before setup or sync. Preserve all local recovery files. If you have a known-good configuration backup from this same installation, restore it before reloading BetterSync; do not copy configuration from another device or delete progress files to bypass the warning.

## Server requirements

Use a dedicated CouchDB 3.x database exposed through valid HTTPS, with a database user permitted to read and write notes. Schema 5 stores files up to 64 KiB inline and larger files in independently encrypted 256 KiB chunks, publishing their encrypted manifest last. Filenames, paths, modification times, hashes, exact plaintext sizes and ordered chunk associations are encrypted. Normal chunk JSON requests are below 384 KiB; there is no whole-file multipart request. Downloads append to a private local stage and verify size/hash before recoverable installation. If a chunked revision matches a verified local file, BetterSync can advance its baseline without fetching chunks or rewriting the file. Inline data and interrupted stages still follow their normal verification and recovery paths. The 200 MiB protocol limit remains; it is not demonstrated iPhone capacity. See [the protocol](docs/PROTOCOL.md). Create the database outside this plugin; BetterSync does not create databases, configure CouchDB, or change permissions. The URL can include a reverse-proxy subpath.

This preview retains old and abandoned remote chunks. There is no automatic garbage collection: pending/offline clients can still need them. Storage can therefore grow after edits/deletions. Do not manually delete chunk documents. Schema-4 databases and recovery codes are refused rather than migrated; keep the old installation intact while testing a fresh schema-5 vault/database.

This protocol is independent of LiveSync: **do not point it at a LiveSync database** or run another sync engine against the same test vault. Ordinary CouchDB compaction is fine. Do not purge notes or remove BetterSync's deletion-marker documents: offline clients need those markers.

This development build enables draft end-to-end encryption after explicit setup. Recovery keys use Obsidian SecretStorage. Database passwords migrate to SecretStorage after verified write/readback; plugin data stores a secret reference. Use Show recovery code in settings to retrieve the vault key explicitly. Use a database-scoped account, protect the server, and do not commit or copy `data.json`.

E2EE remains experimental. Schema-5 setup, immutable chunks, journals, restart recovery and the existing serial engine are covered by automated tests. Legacy codecs remain under `src/legacy` solely for regression tests and are absent from the plugin bundle. The layout remains provisional pending physical-iPhone measurements. See [the implementation plan](docs/CHUNKED-TRANSFER-PLAN.md) and [verification record](docs/CHUNKED-TRANSFER-VERIFICATION.md).

## Development

See [reproducible synthetic testing](docs/TESTING.md) for the self-contained disposable CouchDB configuration. No personal infrastructure is required.

Node.js 22+:

```sh
npm ci
npm run verify
```

This runs strict TypeScript checks, the automated tests and the browser-targeted build. The output `main.js` imports Obsidian and has one guarded, lazy `node:fs/promises` import for an empty-directory deletion regression in Obsidian's desktop filesystem adapter; mobile remains on the portable adapter path. `@noble/hashes` provides platform-independent SHA-256. There is no PouchDB or second local database.

GitHub Actions additionally starts a disposable CouchDB service and runs:

```sh
BETTERSYNC_TEST_SERVER=http://localhost:5984 npm run test:integration
```

The integration test expects an isolated test server with the test-only account defined in the workflow. It creates and removes its own timestamped database. It uses three real engine instances and real CouchDB HTTP, with simulated vaults. **The original protocol test passed in [GitHub Actions](https://github.com/Jovlang/BetterSync/actions/runs/41327984653).** The attachment-protocol wire test also passed locally against an isolated CouchDB 3.5 container on 3 November 2026, including restore and deletion after compaction. It is separate from the manual Obsidian acceptance gate.

## Source layout

- `main.ts`, `settings.ts`: lifecycle, tiny settings UI, connection test and initial confirmation.
- `sync-engine.ts`: one serial sync loop, event queue, conflict detection, retries and checkpointing.
- `couch-client.ts`: HTTP, authentication, revision preconditions and changes-feed validation.
- `vault-client.ts`: Obsidian APIs, parent directories, guarded writes and trash.
- `local-state.ts`: per-install identity, persisted baselines and serial saves.
- `conflict-handler.ts`: deterministic, non-overwriting conflict copies.
- `paths.ts`, `http.ts`, `types.ts`: path safety, hashing, request timeout and contracts.

See [the implementation contract](docs/SPEC.md), [protocol and crash handling](docs/PROTOCOL.md), [acceptance checklist](docs/ACCEPTANCE.md), and [verification record](docs/VERIFICATION.md).

## Repository and builds

Source: [Jovlang/BetterSync](https://github.com/Jovlang/BetterSync).

The GitHub Actions workflow builds an installable `bettersync-plugin` artifact containing `main.js` and `manifest.json`. Download it from a successful workflow run and place those files in the vault plugin folder described above.

## License

BetterSync is licensed under GPL-3.0-only. See [LICENSE](LICENSE). Bundled third-party notices are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
