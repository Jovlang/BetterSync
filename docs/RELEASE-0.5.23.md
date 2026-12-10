# BetterSync 0.5.23 (prerelease)

- Interrupted uploads and downloads retry automatically, including after restarting Obsidian. Sync activity shows that BetterSync will retry rather than asking you to select **Retry**.
- Repeated interruptions back off without blocking unrelated files. Older transfers paused because of an interruption are retried automatically. Errors that need attention and mass-deletion review still surface.
- No database schema change. Keep your existing settings, sync state, database, and recovery code.

Automated verification passed, including three-client simulations. Real-device acceptance remains open.

For BRAT, select tag `0.5.23` for `Jovlang/BetterSync`. For manual installation use the standalone `main.js` and `manifest.json` or the ZIP.
