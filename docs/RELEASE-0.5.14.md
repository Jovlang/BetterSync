# BetterSync 0.5.14 — Explain case-only sync waits

- Sync Activity names the queued incoming path when a local item with different capitalization blocks it. The explanation says that BetterSync checks again automatically and clears when the spelling no longer blocks the change.
- The safety check still prevents overwriting the existing item; this release changes reporting, not rename or conflict resolution.

Regression coverage exercises a three-client rename on a case-insensitive adapter, including restart while the change is waiting. Physical-device acceptance remains open.

Requires Obsidian 1.12.3+. In BRAT, select the `0.5.14` prerelease for `Jovlang/BetterSync`. Standalone `manifest.json` and `main.js` are included, along with `bettersync-0.5.14.zip` for manual installation. Keep your existing configuration, sync state, and database.
