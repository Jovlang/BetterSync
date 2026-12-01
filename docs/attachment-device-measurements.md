# Attachment device measurements

## Linux control

The fixture contains exactly 83,000,000 bytes. Byte `i` is `(i*31+(i>>>8))&255`. Its SHA-256 is `053daad9a938f5bc10fd6d20ecf2d44dfb665a2968ea23a47c3165f496f49ae8`.

Run `npm run benchmark:chunks -- attachment`. For the baseline, run the same benchmark file against tag 0.5.16 (226065b). It uses the schema-5 engine, a filesystem-backed adapter, the production verified checkpoint writer, and an in-memory HTTP server with no injected latency. The sender queues a five-byte Markdown note after the second chunk PUT. The harness verifies the received attachment against the source SHA-256. Timings cover one engine tick in each direction.

Three alternating runs on Linux / Node 24.22.3 yielded the following results. Throughput uses decimal MB and the median elapsed time.

| Build | Upload seconds | Median MB/s | Download seconds | Median MB/s |
| --- | --- | ---: | --- | ---: |
| 0.5.16 | 8.770, 7.093, 8.118 | 10.22 | 5.958, 5.448, 6.193 | 13.93 |
| Diagnostic build | 7.327, 7.931, 7.376 | 11.25 | 5.308, 5.295, 5.164 | 15.68 |

The install stage dropped from a median 2.110 s to 1.385 s. The candidate removes one raw SHA-256 pass on a clean binary installation. It still reads both the stage and the installed file. The stage requires both the authenticated raw hash and the legacy baseline hash. Installation, conflict preservation and recovery require the baseline hash. Upload timings varied in both builds. The optimization changes the receiver.

Median candidate download measurements within the transfer attempt:

| Operation | Calls | Elapsed ms |
| --- | ---: | ---: |
| Chunk pairs | 159 | 920 |
| HTTP wait within pairs, overlapping requests counted once | 159 intervals | 9 |
| Base64 decode / decrypt, summed per chunk | 317 each | 705 / 660 |
| Incremental prefix hash | 317 | 476 |
| Stage raw / stage baseline / installed baseline hashes | 1 each | 677 / 1,151 / 1,126 |
| Native read / append / copy / stat | 2 / 318 / 1 / 8 | 306 / 277 / 31 / 1 |
| Checkpoint clone / JSON serialization | 89 each | 5 / 2 |
| Verified backup and primary writes, including readback | 178 | 111 |
| Actual timer waits | 383–395 | 451 |
| Preceding inventory | 1 | 0.20 |

The upload probe took a median 46 ms from local edit notification to acknowledged commit and local acceptance. These runs had zero retries. The HTTP stub, storage and timer behavior differ from Obsidian on physical devices. Which of those accounts for the reported iOS slowdown is still open.

## Physical comparison

Use the same extracted fixture on iPhone, iPad and desktop, on the same Wi-Fi and server. Use isolated test vaults. Seed one copy on the sender and use a fresh destination for each download so the installed-file fast path cannot satisfy a repeat. Rotate the sender for uploads. Keep Obsidian foregrounded and record the model, OS, Obsidian version, build, direction and whether this was setup or steady-state sync. Repeat three times per build and device. On stock 0.5.16 time the transfer externally. Use the same external start and finish points on the diagnostic build for the before/after comparison.

Open **Sync activity → Attachment diagnostics → Copy report** after the transfer. To measure responsiveness, edit a small Markdown note on the sender during transfer. The upload timer starts at the local vault event. Incoming note timing starts when a cooperative feed poll observes the revision. Measuring time from an edit on one physical device to visibility on another requires an external shared clock or recording.

Each report covers one attempt. Elapsed time includes cooperative work. Throughput counts the new contiguous plaintext bytes confirmed during that attempt. The preceding cycle scan is outside the attempt. The HTTP array records caller-visible latencies in completion order (up to 2,048). Pair timings cover the concurrent segment exactly once and stop before appending or checkpointing. Hash stages include their timer waits, and decryption includes key derivation. Nested and overlapping timings must not be added to obtain total elapsed time. Retry gap and backoff are observable across attempts in the same running engine. Reload clears in-memory samples. A missing timing means no sample. The report omits filenames, note contents, server details and keys.
