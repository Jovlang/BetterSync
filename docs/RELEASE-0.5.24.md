# BetterSync 0.5.24 (prerelease)

- Repeating an offline edit now creates a fresh conflict copy when the previous copy has sync history. A later edit or deletion of that previous copy can no longer erase the repeated edit.
- When Obsidian reports a rename, BetterSync waits for the new file to sync before deleting the old path on other devices. This also covers folder moves and restarts. If Obsidian was closed during a move, BetterSync can match unchanged files by content. It may miss a move if the file was also edited.
- If CouchDB temporarily fails to return one document, BetterSync retries that revision automatically while other files continue syncing. If a file was already blocked in an earlier build, select **Retry** in **Sync activity** to recheck quarantined records. This can replay the full changes feed.

Existing 0.5.x installations keep their settings, sync state, database, and recovery code. The database schema remains unchanged.

Automated verification passed, including three-client simulations and isolated CouchDB integration tests. Real desktop, MacBook, and iPhone acceptance remains open, including large-attachment testing on iPhone.

For BRAT, select tag `0.5.24` for `Jovlang/BetterSync`. For manual installation use the standalone `main.js` and `manifest.json` or the ZIP.
