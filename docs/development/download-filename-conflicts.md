# Download Filename Conflicts (external download managers)

## Symptom

Files land in the Downloads folder with opaque names such as
`fd96ab8a-e504-4378-8492-c1153f59876a` — a bare UUID with no extension — and
without the `SMD/<target>/` subfolder that the extension requested. ZIP mode
reports the existing `filenameOverriddenWarning`; individual ("In Folders") mode
used to fail silently.

## Cause

A competing browser download manager — most often the **IDM Integration Module**
Chrome extension — registers `chrome.downloads.onDeterminingFilename` and
suggests its own name. When the extension downloads a `blob:` URL (generated
artifacts, and every item while deduplication is enabled), the foreign manager
cannot read the blob contents, so it derives the name from the opaque blob id
instead of the requested `filename` option.

Observed evidence (Chrome `History` database, `downloads` +
`downloads_url_chains` tables):

| Field | Value |
|---|---|
| `by_ext_name` | `Social Media Downloader - Instagram, Facebook & Reddit` |
| URL scheme | `blob:` |
| `target_path` | `C:\Users\<user>\Downloads\<uuid>` (no `SMD` folder, no extension) |
| `mime_type` | `application/octet-stream` |

Historically the same conflict renamed packaged ZIPs (see the
`filenameOverriddenWarning` string), which is why the extension deliberately does
**not** register `onDeterminingFilename` itself: competing suggestions conflict
and the other manager wins.

## Mitigation (v1.3.0+)

For `blob:` downloads (ZIP archives and generated/deduplicated blobs),
`DownloadManager.downloadBlobUrl` now triggers an offscreen `<a download="...">`
element (`OFFSCREEN_TRIGGER_ANCHOR_DOWNLOAD` in `src/offscreen/offscreen.js`)
and captures the created download via `chrome.downloads.onCreated`. Because
Blink sets `DownloadUrlParameters.suggested_name` **before**
`onDeterminingFilename` fires, both Chrome and competing managers such as IDM
receive the real basename (e.g. `instagram-@user-2026-12-03_part1.zip`) rather
than the opaque blob UUID. If the offscreen anchor path is unavailable, the
manager falls back automatically to `chrome.downloads.download`.

## Detection

`DownloadManager.verifyDownloadedFilename` runs after each browser download
(ZIP and individual) and compares the reported basename case-insensitively with
the requested one (ignoring Chrome's `uniquify` suffix `name (1).jpg`). When
the filename observed during completion differs from the expected name, it
reconfirms via `chrome.downloads.search` after completion so temporary
`.crdownload` names never produce false positives. On a confirmed mismatch it
logs a warning and sets `job.filenameOverridden`, which the popup and in-page
modal render as `filenameOverriddenWarning`.

## Workaround

Disable the foreign manager's browser capture while downloading from this
extension:

- **IDM:** Options → General → uncheck *Capture downloads from Google Chrome*
  (or exit the IDM tray agent). Alternatively exclude the extension's downloads
  in IDM's capture rules.
- Then re-run the download; names and `SMD/<target>/` folders are preserved.

Disabling deduplication also restores readable (CDN-derived) names for direct
URLs, because the browser then downloads `https:` URLs instead of `blob:` URLs —
but the extension's own naming is still the only way to get
`SMD/<target>/<nicename>.<ext>`.
