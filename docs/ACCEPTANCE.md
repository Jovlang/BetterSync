# Real-device acceptance gate

**All rows are NOT RUN. A passing automated suite is not an MVP acceptance sign-off.**

Physical-device result reported by the user after the 0.5.0 release: **an 88 MB `.mov` synced successfully from iPhone to PC**. This confirms that transfer direction and representative file size. Exact byte count, independent SHA-256 comparison, device/OS versions, interruption/restart recovery and the reverse direction were not reported. The ten numbered scenarios below remain unaccepted.

Release is also **BLOCKED** by the observed iPhone freeze/restart loop after adding an approximately 88 MB MOV. The schema-5 implementation removes full ciphertext/multipart amplification and passes automated chunked-transfer tests, but this does not establish iPhone acceptance. Begin with the [schema-5 capability/reproduction checklist](CHUNKED-TRANSFER-VERIFICATION.md), using Obsidian 1.12.3+ and fresh test vaults/database. See [the original investigation](LARGE-ATTACHMENT-INVESTIGATION.md).

Schema-4 initial-sync acceptance is **BLOCKED** by one observed intermittent initial-materialization stall on Mac, not yet reproduced; platform specificity is unproven. Twelve of 18 Markdown files arrived before six Markdown files, five SVGs and one JPG remained incoming for minutes. Manual Retry completed the remaining entries. The same dataset completed on iPhone. The original exception was not captured. Full-tree byte equality and sufficient automatic-recovery evidence remain required. See [the investigation and repeated-run criteria](INITIAL-SYNC-INVESTIGATION.md). The numbered cross-device scenarios below remain unaccepted.

Use desktop (A), MacBook (B), and iPhone (C), all with the same build and a dedicated CouchDB database. Record Obsidian/plugin/OS versions and timestamps below. First initialize the populated test vault on A, then use empty vaults on B and C. Do not copy `data.json` between installations.

- Build commit: ____________________
- A OS / Obsidian: ____________________
- B OS / Obsidian: ____________________
- C iOS / Obsidian: ____________________
- CouchDB version: ____________________
- Tester / date: ____________________

| # | Scenario and steps | Required result | Actual result |
|---|---|---|---|
| 1 | A creates `test.md` containing distinctive text. | B and C receive the exact contents. | NOT RUN |
| 2 | B changes `test.md`. | A and C receive identical updated contents. | NOT RUN |
| 3 | C deletes `test.md`. | It disappears from A and B. No stale resurrection. | NOT RUN |
| 4 | A creates `old.md`, lets all clients sync, then renames it to `new.md`. | Old path disappears; new path and original contents appear on B/C. | NOT RUN |
| 5 | Disconnect B. A edits a note; confirm C receives it. Reconnect B. | B receives the change without reset or recovery. | NOT RUN |
| 6 | All clients share a note. Disconnect B. A edits; C receives A's version. B independently edits its old copy. Reconnect B. | Main file converges to A's version; B's version survives in an ordinary conflict note on all devices. Unrelated sync continues. | NOT RUN |
| 7 | A edits; await B/C. B edits; await A/C. C edits; await A/B. | Converges after each step, without unnecessary conflict copies. | NOT RUN |
| 8 | Stop CouchDB. Edit different notes on A and B. Restart CouchDB. | Local editing stays usable. All changes sync automatically after recovery. | NOT RUN |
| 9 | Restart all three Obsidian clients, including restarting iPhone. Include an unsynced local edit before shutdown. | Resumes automatically, preserves files and the pending edit, and shows no setup/recovery prompts. | NOT RUN |
| 10 | Restart CouchDB while all clients are running. | Temporary offline/error state, then automatic recovery with no user intervention. | NOT RUN |

Repeat the conflict scenario with A, B and C each taking the offline role. Confirm the same behavior on a fourth new, empty client if available.

## Additional checks before release

- [ ] Test connection from desktop and iPhone through the actual HTTPS reverse proxy.
- [ ] Upload confirmation, download confirmation and cancel produce the promised behavior.
- [ ] A populated client cannot ambiguously initialize against a populated server.
- [ ] Wrong credentials / missing database stop repeated retries and show understandable messages.
- [ ] Foreground return after iOS suspension catches up automatically.
- [ ] Edit the active note quickly while another device changes it; check pending editor buffers are preserved.
- [ ] Edit a note during a remote deletion; check contents, conflict copies and local trash. The Obsidian API lacks atomic compare-and-trash, so this is a known acceptance concern.
- [ ] Kill the app during incoming note writes, local upload and conflict-copy creation. Reopen and verify recovery.
- [ ] Unicode / spaces / nested folders / empty Markdown files work on all three filesystems.
- [ ] Rename `refile.md` to `Refile.md` and back on a case-insensitive device. Repeat with one device offline, then restart and rejoin. Verify exactly one note with the intended spelling and original contents on each device, no conflict copy for unchanged content, and no repeating uploads or downloads.
- [ ] Check that independently created case-only and Unicode-normalization filename collisions do not overwrite contents silently.
- [ ] Rename and delete whole folders; descendant notes converge.
- [ ] On a disposable vault with at least 10 synced files, remove a folder containing at least 90% of those files while one client is offline. Verify no outgoing tombstones after restart or a canceled review; unrelated updates must still sync. Restore the folder to clear the hold, then repeat and explicitly confirm the deletions. Verify only confirmed paths are removed from the other clients.
- [ ] Publish a new revision for a large file with the same bytes on two devices. Verify the receiving client advances its accepted revision without requesting chunks or changing the file timestamp. Repeat with a concurrent local edit and confirm the normal conflict copy is preserved.
- [ ] Interrupt a large upload and download, including repeated force-quits during transfer. On reopening Obsidian, verify pending transfers retry without selecting Retry, unrelated files continue syncing, and the final file and any conflict copies are correct.
- [ ] Attachments and Canvas synchronize; plugin settings and the active configuration folder remain local.
- [ ] With automatic link updates on, add a file node in Canvas and a Markdown embed pointing to the same attachment. Replace the attachment at the same path on another client, then delete it and recreate it. On desktop and iPhone, verify both targets keep their original path (unresolved while deleted) and never point into `.trash/bettersync`.
- [ ] Thousands of notes remain usable and startup/polling have acceptable cost on iPhone.
- [ ] Do not ship as a completed MVP until the ten numbered rows and data-preservation checks pass.

## Expanded file scope checks

In addition to all ten original acceptance scenarios, test attachments, Canvas and extensionless files on all three real clients. Confirm root and nested dotfiles/dot-directories, `.obsidian` and recovery `.trash` stay local, including after upgrading a vault that previously synchronized hidden paths. Create, rename and remove empty and populated directories; ensure a remote directory deletion cannot remove unsynced children. Exercise binary conflicts, offline deletes, crash replay and file/directory collisions. Test files just below, exactly at and above 209,715,200 bytes with appropriately configured server/proxy limits. Verify concurrent binary edits during incoming writes and measure iPhone memory behavior near the limit. These checks are not yet device-validated.

- [ ] Use a custom Obsidian configuration folder; confirm settings and credentials never upload and remote records cannot modify that folder.
- [ ] Validate the declared minimum Obsidian version (1.11.4), or raise it before release.
