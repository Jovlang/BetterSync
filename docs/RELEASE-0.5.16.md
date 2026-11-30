# BetterSync 0.5.16

BetterSync now serializes checkpoint state once and reuses it for the snapshot and its SHA-256 digest. The writer still checks the persisted primary and backup. Existing 0.5.x vaults use the same checkpoint format and sync protocol.

On Windows, with a 410 KB synthetic checkpoint and real filesystem writes, median save time fell from 13.1–13.2 ms to 8.8–10.3 ms across three runs per version. End-to-end sync latency and physical iPhone performance remain unmeasured.

PR #5 passed 245 automated tests and the isolated CouchDB integration suite. Full physical-device acceptance remains open.

In BRAT, select the `0.5.16` prerelease of `Jovlang/BetterSync`. For manual installation, use `main.js` and `manifest.json` from this release.
