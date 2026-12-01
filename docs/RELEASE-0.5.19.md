# BetterSync 0.5.19 (prerelease)

- Attachment checkpoints yield to Obsidian without running nested sync work. Small Markdown changes wait for the regular sync cycle instead of interrupting an active transfer.
- Before installing a chunked download, BetterSync checks the current authenticated manifest for that file. If the revision changed, the staged bytes are not installed and the regular sync cycle handles the new revision. Transfer checkpoints, integrity checks and conflict preservation remain in place.
- No schema change. Existing schema-5 installations keep their database and recovery code.

Physical-device acceptance remains open. The iPad throughput improvement is an estimate, not a measured result for this release.

For BRAT, select tag `0.5.19`. For manual installation, use the standalone assets or the ZIP. Keep existing settings and sync state.
