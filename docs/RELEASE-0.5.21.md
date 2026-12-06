# BetterSync 0.5.21 (prerelease)

- **Mass deletion protection:** If at least 90% of previously synced local files are missing and at least 10 files were known, BetterSync pauses outgoing deletions. Other uploads and incoming changes can continue.
- The hold survives restart. Check that the vault is available, then choose **Retry** in **Sync activity** to review the number of missing files and folders. Choose **Keep paused** or explicitly **Sync deletions**. Restoring all missing items clears the hold.
- No database schema change. Keep your existing settings, sync state, database and recovery code.

Automated verification passed, including three-client simulations. Real-device acceptance remains open.

For BRAT, select tag `0.5.21` for `Jovlang/BetterSync`. For manual installation use the standalone `main.js` and `manifest.json` or the ZIP.
