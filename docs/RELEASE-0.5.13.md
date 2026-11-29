# BetterSync 0.5.13 â€” Automatic timeout recovery

- Attachment timeouts retry automatically with bounded backoff instead of requiring manual Retry. Unrelated files can still sync while a download waits.
- Startup connection failures and timed-out sync checks retry automatically. Obsidian's native requests retain their slots until they settle, so retries do not duplicate outstanding requests.
- Existing timeout-only pauses clear on startup. Safety pauses for interrupted local work still require Retry.

Automated tests cover recovery across three simulated clients, including an attachment download, unrelated note sync, and a timed-out sync check. Physical mobile acceptance remains open.

Requires Obsidian 1.12.3+. In BRAT, select the `0.5.13` prerelease for `Jovlang/BetterSync`. The release includes standalone `manifest.json` and `main.js` plus `bettersync-0.5.13.zip` for manual installation. Keep your existing configuration, sync state, and database.
