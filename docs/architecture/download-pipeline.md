# Download Pipeline

The download path is split cleanly: the **plugin owns resolution**, the **Core
owns execution**. Core deliberately has no knowledge of how media is resolved
(no RedGifs / DASH / CDN names in the download engine).

## Contract boundary

```text
MediaItem
   ↓  plugin.resolveMedia(item)  (if provided)
DownloadArtifact   (direct | generated)
   ↓  Core DownloadManager.execute(artifact)
DownloadJob
   ↓  queue / executor
Output (individual file or ZIP archive)
```

## Plugin resolution (ownership)

- `InstagramPlugin` / `FacebookPlugin` do not implement `resolveMedia`; their
  items are fetched directly from `item.downloadUrl || item.url`.
- `RedditPlugin` implements `resolveMedia`:
  - DASH videos (`metadata.baseUrl`) → muxed MP4 blob via `RedditVideoMuxer`.
  - RedGifs embeds (`sourceType === 'redgifs'`) → direct MP4 via `RedGifsResolver`.
  - everything else → `DirectArtifact` from `downloadUrl || url`.

The Core `DownloadManager` calls `plugin.resolveMedia()` **whenever the plugin
provides it** and then merely executes the returned artifact by `kind`. It never
inspects `metadata.isRedGifs` / `sourceType` / `baseUrl` to decide behavior.

## Core execution (`src/core/application/DownloadManager.js`)

- `downloadItem()`: resolve via plugin (if any) then execute the artifact:
  - `kind === 'direct'` → `chrome.downloads.download(url)`.
  - `kind === 'generated'` → create an offscreen blob URL, then hand off via `downloadBlobUrl()`.
  - otherwise → direct download of `downloadUrl || url`.
- `downloadBlobUrl()`: prefers an offscreen `<a download="...">` handoff (`OFFSCREEN_TRIGGER_ANCHOR_DOWNLOAD`) tracked via `chrome.downloads.onCreated` so Chromium populates `suggested_name` before `onDeterminingFilename` fires (preventing UUID renames by competing download managers such as IDM), falling back automatically to `chrome.downloads.download` when unavailable.
- `processZipDownload()`: streams each item into `ArchiveService` (offscreen OPFS ZIP) with per-item failure isolation:
  - Small/medium direct responses (`<= 8 MiB`) finish `arrayBuffer()` concurrently outside the ZIP entry lock under a `24 MiB` `ByteBudgetSemaphore`; larger streaming responses stream incrementally with `ReadableStream` chunk coalescing.
  - Deduplication runs up to `4` concurrent workers with per-signature coordination (`inFlightBySignature`) so distinct items overlap while identical concurrent copies wait on the first copy's outcome.
  - **Automatic multi-part ZIP splitting**: when an entry hits `size_limit` (1 GiB `MAX_ZIP_BYTES`) or `entry_limit` on a non-empty archive, `DownloadManager` finalizes and downloads the current part (`_part1.zip`, `_part2.zip`, …), awaits disk completion so OPFS space is reclaimed, opens a fresh OPFS session, and retries the item in the new part.
- `processIndividualDownloads()`: concurrency limits (`6` standard, `4` with deduplication), per-item progress (throttled at `60 ms` for intermediate updates), cancellation-aware worker pool. Browser downloads are counted only after a terminal `complete` state is observed. A batch with no successful or duplicate-skipped items and at least one failure ends as `FAILED`; mixed batches retain their completed/failed counters.
- Active job IDs are persisted in `core.active_job` (with compacted unaccounted-only `downloadLedger` and `150 ms` coalesced intermediate writes) and reconciled after a service-worker restart. In-progress ZIP sessions are failed rather than resumed; OPFS cleanup then removes their unpublished resources.
- Cancellation propagates from `CANCEL_DOWNLOAD` to the job status and is never reported as success (SPEC §40, AGENTS §96).
- Progress is reported by stage and normalized (SPEC §41, AGENTS §97).

## Offscreen packaging (`src/offscreen/offscreen.js`)

The service worker has no `URL.createObjectURL`; the offscreen document performs ZIP assembly and blob-URL creation (`reasons: ['BLOBS']`, ADR-007). OPFS is mandatory for ZIP packaging: there is no in-memory archive fallback.

- **Zero-copy `MessagePort` transport**: `ArchiveService` upgrades to a direct Transferable `ArrayBuffer` `MessagePort` (`2 MiB` chunks) with `offscreen.html`, transparently falling back to bounded `512 KiB` Base64 chunks over `chrome.runtime.sendMessage` when `MessagePort` is unavailable.
- **Single-write entries & trailer**: complete payloads `<= 2 MiB` use `OFFSCREEN_ADD_SINGLE_ENTRY` (1 OPFS write for local header + payload + data descriptor), and `finishZip()` writes the entire Central Directory + EOCD in 1 contiguous OPFS write.
- **CRC-32 & Base64**: both `ArchiveService` and `offscreen.js` use slicing-by-4 CRC-32 and prefer native `Uint8Array.prototype.toBase64`/`fromBase64` when available. Local headers use ZIP data descriptors, allowing CRC and sizes to be computed incrementally.

## Archive safety

Generic path uniquification and filename sanitization are owned by Core
(`FilenameService`, `uniquifyArchivePath`). ArchiveService consumes generic
`ArchiveEntry { path, binary }` and knows nothing about any platform (SPEC §44,
§166, AGENTS §49).
Collision suffixes apply to the final filename, including extensionless files
inside directories whose names contain periods.
