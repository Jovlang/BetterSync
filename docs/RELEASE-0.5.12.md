# BetterSync 0.5.12 — Case-only rename convergence

Renames such as `refile.md` → `Refile.md` now distinguish the exact on-disk spelling from a case-insensitive filesystem lookup. A stale deletion for the old spelling will not trash the new spelling. If the new spelling arrives first, it stays queued until the old one is retired.

Three-client automated tests cover both note event orders, restart and offline rejoin, preservation of edits to the old spelling, and chunked attachment renames. This fix does not manually purge existing records or guarantee recovery from every already-divergent vault. Physical desktop, MacBook, and iPhone acceptance remains open.

Requires Obsidian 1.12.3+. For BRAT, use the `0.5.12` prerelease tag for `Jovlang/BetterSync`; `manifest.json` and `main.js` are attached separately. For manual installation, use those files or `bettersync-0.5.12.zip`. Keep your existing settings, sync state, and database.
