# BetterSync 0.5.20 (prerelease)

- Fixed an issue where remote attachment replacements and deletions could retarget Canvas nodes and Markdown references to hidden BetterSync recovery files under `.trash/bettersync`. References now keep their original target. This does not repair references already rewritten by earlier builds.
- Crash recovery and preservation of concurrent edits remain in place. No database schema change; keep your existing settings, sync state, database and recovery code.

Automated verification passed. Real-device acceptance, including iPhone, remains open.

For BRAT, select tag `0.5.20` for `Jovlang/BetterSync`. For manual installation, use the standalone `main.js` and `manifest.json` or the ZIP.
