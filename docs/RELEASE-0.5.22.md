# BetterSync 0.5.22 (prerelease)

- BetterSync can accept a new revision of a chunked file without downloading its chunks when the local file matches the authenticated manifest. The local file and its modification time stay unchanged.
- Detected local changes and interrupted transfers still use the normal conflict or recovery paths. Small files are already included inline and are verified as before.
- No database schema change. Keep your existing settings, sync state, database and recovery code.

Automated verification passed, including three-client simulations. Real-device acceptance remains open.

For BRAT, select tag `0.5.22` for `Jovlang/BetterSync`. For manual installation use the standalone `main.js` and `manifest.json` or the ZIP.
