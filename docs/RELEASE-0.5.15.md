# BetterSync 0.5.15

This schema-5 prerelease repairs missed revisions, improves recovery after interruptions and cuts wasted transfers during large imports. Existing 0.5.x installations can keep their vault, database and recovery code. Requires Obsidian 1.12.3 or later.

## Sync and recovery

- A newer incoming revision survives an older download finishing. Upgrading clients replay the changes feed once to recover revisions that 0.5.14 could miss. Local edits still go through ordinary conflict handling.
- Retry completes interrupted startup, including offline deletion detection and restarting the poll timer.
- An unreadable folder retains its last known state while unrelated files continue syncing.
- An idle poll with an unchanged checkpoint skips progress writes. Failed saves are retried.
- Sync Activity identifies the file, folder or spelling blocking an incoming path. Renaming one of the conflicting items allows both to sync.
- A deleted synced folder can remain on disk to hold a private dotfile. Its deletion settles across restarts, and adding visible content can recreate the synced folder.
- Startup and periodic cleanup reclaim abandoned download stages while preserving active downloads and recovery files.
- A bounded content check catches missed filesystem events even when size and modification time stay the same.
- A new client can upload to a vault containing only deletion markers, including intentionally recreating a previously deleted path.

## Large PDF and attachment imports

- Before resuming a queued chunked download, BetterSync checks the current authenticated manifest. If the file was deleted or replaced, the receiver skips the old chunks and handles the current revision.
- At upload checkpoints, BetterSync checks whether the source disappeared, changed size or changed modification time. It stops sending the obsolete version and reevaluates the path. The final content hash still catches edits that preserve size and timestamp.

## Verification and installation

The regression suite covers three-client convergence, restart and offline recovery, zero requests for obsolete chunks after resume, and cancellation of obsolete uploads. The changes passed all 244 automated tests and the CouchDB 3.5 integration suite. Full acceptance on physical desktop, MacBook and iPhone clients remains open.

Select the `0.5.15` prerelease for `Jovlang/BetterSync` in BRAT. For manual installation, use the standalone `main.js` and `manifest.json` or extract `bettersync-0.5.15.zip` into the plugin directory.
