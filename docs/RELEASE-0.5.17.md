# BetterSync 0.5.17

Sync activity now offers a copyable diagnostic report for attachment transfers. It includes elapsed time, throughput, chunk-pair and HTTP timings, hashing, native file operations, checkpoints, yields and observed note delivery.

Binary installation skips an unused raw SHA-256 pass. Staged-file verification, the installed-file baseline digest, conflict handling and durable checkpoints are preserved.

Across three Linux runs with the same 83 MB file, median download time fell from 5.96 s to 5.30 s and median installation time fell from 2.11 s to 1.38 s. The benchmark used real filesystem operations and an in-memory HTTP server. Physical iPhone and iPad timings are still pending. See the [measurement report](attachment-device-measurements.md).

In BRAT, select version `0.5.17` of `Jovlang/BetterSync`. For manual installation, use the attached `main.js` and `manifest.json`.
