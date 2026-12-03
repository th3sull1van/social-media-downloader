<div align="center">

<img src="assets/icons/icon128.png" width="128" alt="Social Media Downloader Icon">

# Social Media Downloader (SMD)

**A modular, high-fidelity Chrome extension to discover, resolve, multiplex, and package original full-resolution media from Instagram, Facebook, and Reddit with zero compression loss.**

<p align="center">
  <a href="README.md"><b>English</b></a> •
  <a href="README_pt-BR.md"><b>Português (Brasil)</b></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Version-1.3.0-10b981?style=for-the-badge" alt="Version 1.3.0">
  <img src="https://img.shields.io/badge/Manifest-V3-3b82f6?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Chrome Manifest V3">
  <img src="https://img.shields.io/badge/Runtime-Bun-f472b6?style=for-the-badge&logo=bun&logoColor=white" alt="Runtime Bun">
  <img src="https://img.shields.io/badge/License-MIT-6366f1?style=for-the-badge" alt="License MIT">
</p>

</div>

---

## Interface Preview (Darkroom Studio)

Built with a dedicated design token system (`src/core/ui/tokens.css`) and plugin-owned accent themes for **Instagram**, **Facebook**, and **Reddit**, supporting both **Dark** and **Light** modes, an expandable Popup (**4-column default** / **5-column expanded**), and a full-page **Shadow DOM overlay modal**.

### Popup — Per-Platform Themes (Dark & Expanded Views)
<p align="center">
  <img src="docs/assets/screenshots/popup-themes-dark.png" alt="Social Media Downloader Popup in Dark Mode across Instagram, Facebook and expanded Reddit views" width="100%">
</p>

### Popup — Light Mode & Idle State
<p align="center">
  <img src="docs/assets/screenshots/popup-themes-light.png" alt="Social Media Downloader Popup in Light Mode and Idle State" width="760">
</p>

### In-Page Overlay Modal (Instagram Dark & Reddit Light)
| Instagram (Dark Mode) | Reddit (Light Mode) |
| :---: | :---: |
| <img src="docs/assets/screenshots/overlay-instagram-dark.png" alt="In-page modal on Instagram in Dark Mode"> | <img src="docs/assets/screenshots/overlay-reddit-light.png" alt="In-page modal on Reddit in Light Mode"> |

---

## Key Architecture & Capabilities

- **Strict Core / Plugin Separation**:
  - Independent first-class platform plugins for **Instagram**, **Facebook**, and **Reddit**.
  - Generic Core owns download management, queue orchestration, ZIP packaging, filename sanitization, theming infrastructure, and localized UI.
  - Zero cross-plugin leakage or platform conditionals in Core infrastructure.

- **Darkroom Studio UI & Adaptive Platform Themes**:
  - Shared tokens + plugin-owned accent palettes (`InstagramTheme`, `FacebookTheme`, `RedditTheme`) with persisted Light/Dark preference.
  - Comfortable 4-column default Popup (`560×600px`) with one-click expand (`780×600px`, 5 columns), full-page Shadow DOM modal trigger, and post-only floating action pill.

- **Maximum Resolution & Authentic CDN Extraction**:
  - **Instagram**: GraphQL profile harvesting with Relay provider flags, full multi-slide carousel preservation, Reels, Stories, Highlights, and uncompressed avatar resolution.
  - **Facebook**: In-page navigation across photo tabs with progressive pagination, DOM harvesting, and CDN dimension parameter stripping while preserving signed URLs.
  - **Reddit**: Public JSON API multi-source discovery, direct uncompressed images, galleries, RedGifs video resolution, and cross-post deduplication.

- **Parallel In-Browser DASH Audio/Video Multiplexing**:
  - Reddit DASH videos with split video and audio tracks are probed via two-wave `HEAD` resolution, downloaded in parallel, and multiplexed directly inside the browser (`RedditVideoMuxer`), reusing the video buffer across audio fallbacks.
  - Generates ready-to-play single `.mp4` video files with synchronized audio and zero external server dependencies.

- **High-Speed OPFS ZIP Packaging, Multi-Part Splitting & Folder Downloads**:
  - Download media individually into cleanly organized directories (`Downloads/SMD/...`) or package batches into ZIP archives.
  - Zero-copy Transferable `MessagePort` (`2 MiB` chunks with transparent `512 KiB` Base64 fallback), single-write `OFFSCREEN_ADD_SINGLE_ENTRY`, `ReadableStream` chunk coalescing, single-write Central Directory + EOCD, slicing-by-4 CRC-32, parallel `<= 8 MiB` response prefetching under a `24 MiB` byte-budget semaphore, and concurrent deduplication.
  - **Automatic Multi-Part ZIP Splitting**: Batches exceeding the 1 GiB per-archive ceiling automatically split into `_part1.zip`, `_part2.zip`, … while reclaiming OPFS space between parts.
  - **External Download Manager Compatibility**: Uses an offscreen `<a download>` handoff tracked via `chrome.downloads.onCreated` (with automatic fallback to `chrome.downloads.download`) so Chromium populates `suggested_name` before `onDeterminingFilename` fires (preventing UUID renames by tools like IDM).

- **Security & Subframe Isolation**:
  - Content scripts and main-world bridges enforce top-window frame isolation (`window === window.top`) to avoid interference from third-party or internal iframes.
  - Comprehensive filename sanitization strips forbidden filesystem characters, reserved DOS names, zero-width tokens, and RTL directional overrides.

- **Comprehensive Localization (22 Locales)**:
  - 100% native Chrome i18n key and placeholder parity across 22 global languages: Arabic, Bengali, German, English, Spanish, French, Hindi, Indonesian, Italian, Japanese, Korean, Marathi, Portuguese (BR & PT), Russian, Tamil, Telugu, Turkish, Urdu, Vietnamese, Chinese (Simplified & Traditional).

---

## Supported Platform Plugins

| Platform | Capabilities & Media Types | Extraction Strategy | Architecture Guide |
| :--- | :--- | :--- | :--- |
| **Instagram** | Posts, multi-slide Carousels, Reels, Stories, Highlights, Avatars | GraphQL + CDN un-crop | [Instagram Architecture](docs/platforms/instagram/ARCHITECTURE.md) |
| **Facebook** | Photo Albums, Uploads, Photos of Target, Timeline, Avatars | In-page navigation + DOM/JSON harvest | [Facebook Architecture](docs/platforms/facebook/ARCHITECTURE.md) |
| **Reddit** | Images, Multi-image Galleries, DASH Videos (with Audio), RedGifs | Public JSON API + in-browser MP4 muxer | [Reddit Architecture](docs/platforms/reddit/ARCHITECTURE.md) |

---

## Adding a New Platform

New platforms plug into the same Core — no changes to download, queue, ZIP, or UI infrastructure required.

1. Create `src/plugins/<platform>/` implementing the platform plugin contract.
2. Register the plugin deterministically in the plugin registry.
3. Add compact extracted fixtures under `tests/fixtures/extracted/<platform>/` (and a sanitized source HAR under
   `tests/fixtures/har/<platform>/` when network-shape evidence is needed) plus contract tests under
   `tests/contracts/`.
4. Add platform docs under `docs/platforms/<platform>/` and localized strings under `_locales/`.
5. Declare only the host permissions the platform needs, with a documented purpose.

See the [plugin system guide](docs/architecture/plugin-system.md).

See [CHANGELOG.md](CHANGELOG.md) for release history.

---

## Download Structure & Organization

Individual downloads go to your browser's downloads directory under the `SMD` root; ZIP archive entries drop the `SMD/` prefix. Exact layout comes from each plugin's naming module:

```text
Downloads/
└── SMD/
    ├── Instagram/
    │   └── @username/
    │       ├── posts/                                  # timeline posts & reels (authentic CDN names, e.g. 714823214_..._n.jpg)
    │       ├── stories/                                # story_{postId}.jpg
    │       ├── highlights/{Highlight_Title}/           # highlight_{postId}.jpg
    │       └── profile_pic/                            # {username}_profile_pic.jpg
    ├── Facebook/
    │   └── {Target_Name}/                              # flat folder; authentic CDN names or {photoId}.jpg
    └── Reddit/
        └── u_{author}/r_{subreddit}/
            └── r_{subreddit}_u_{author}_{postId}_{mediaId}.mp4
```

Or packaged into timestamped ZIP archive(s) (automatically split into `_part1.zip`, `_part2.zip`, … when exceeding 1 GiB):
```text
Downloads/
├── instagram-@username-2026-12-03_15-30-00.zip
│   (or multi-part: instagram-@username-2026-12-03_15-30-00_part1.zip, _part2.zip, ...)
```

---

## Getting Started & Installation

1. **Download a release or clone the repository**:
   - Download and unzip the latest Chrome bundle from [GitHub Releases](https://github.com/th3sull1van/social-media-downloader/releases), **or** clone the repo:
   ```bash
   git clone https://github.com/th3sull1van/social-media-downloader.git
   ```
2. **Open Chrome Extensions Page**:
   - Navigate to `chrome://extensions/` in Google Chrome.
3. **Enable Developer Mode**:
   - Toggle the **Developer mode** switch in the upper-right corner.
4. **Load Unpacked Extension**:
   - Click **Load unpacked** and select the extracted folder (or repository root directory).
5. **Start Downloading**:
   - Visit any profile or post on Instagram, Facebook, or Reddit, and click the SMD icon or use the in-page overlay controls!

---

## Validation & Automated Testing Suite

The repository is guarded by a comprehensive automated test suite and strict architectural validation gates:

```bash
# Install dependencies
bun install

# Run the fast local validation gate (compact fixtures + public HAR inventory + tests + validators)
bun run validate:local

# Run CI validation gate
bun run validate

# Run raw HAR evidence validation explicitly when local captures are available
bun run validate:raw

# Run individual test checks
bun test
bun run typecheck
bun run check:manifest
bun run check:dependencies
bun run check:i18n
bun run check:har
bun run check:fixtures

# Optional process-isolated parallel suite runner
bun run test:parallel -- --jobs=4
```

---

## Privacy & Security

- **No data collection**: scanning, resolution, and packaging run entirely in your browser — no analytics, no telemetry, no external servers.
- **Minimal permissions**: each host permission backs a documented feature (see the [permissions guide](docs/architecture/permissions.md)).
- **No credential logging**: logs never include cookies, tokens, or session identifiers.

---

## License

MIT © [th3sull1van](https://github.com/th3sull1van)
