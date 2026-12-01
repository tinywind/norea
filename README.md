<div align="center">
  <img src="public/app-icon.svg" alt="Norea logo" width="84" height="84" />
  <h1>Norea</h1>
  <p>
    <strong>One local-first reader for light novels, webtoons, manga, EPUB &amp; PDF — on Windows and Android.</strong>
  </p>
  <p>
    Built-in VPN Gate routing &middot; Per-novel reader controls &middot; Plain-file offline storage &middot; Optional self-hosted sync
  </p>
  <p>
    <a href="https://github.com/tinywind/norea/releases/tag/dev-0.2"><img src="https://img.shields.io/badge/prerelease-dev--0.2-5f8d72?style=flat-square" alt="dev-0.2 prerelease" /></a>
    <img src="https://img.shields.io/badge/platforms-Windows%20%7C%20Android-2b3137?style=flat-square" alt="Windows and Android" />
    <img src="https://img.shields.io/badge/stack-Tauri%202%20%2B%20Rust%20%2B%20React-2b3137?style=flat-square" alt="Tauri 2, Rust, and React" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2b3137?style=flat-square" alt="MIT License" /></a>
  </p>
  <p>
    <a href="https://github.com/tinywind/norea/releases/tag/dev-0.2"><strong>Download Latest Build</strong></a>
    &nbsp;&middot;&nbsp;
    <a href="#quick-start">Quick Start</a>
    &nbsp;&middot;&nbsp;
    <a href="https://github.com/tinywind/norea-plugins">Sample Plugins</a>
    &nbsp;&middot;&nbsp;
    <a href="https://github.com/tinywind/norea-content-server">Content Server</a>
    &nbsp;&middot;&nbsp;
    <a href="#documentation">Docs</a>
  </p>
</div>

<br />

<table>
  <tr>
    <td align="center" width="33%">
      <img src="docs/screenshots/library.png" alt="Norea cover grid library with categories, unread counts, and offline badges" />
      <br />
      <strong>Cover-First Library</strong>
      <br />
      <sub>Custom categories, unread counts, Continue Reading, and offline download badges.</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/reader-novel.png" alt="Norea paged novel reader showing The Great Gatsby in dark mode" />
      <br />
      <strong>Novel &amp; EPUB Reader</strong>
      <br />
      <sub>Scroll, paged, or desktop two-page spread with bookmarks and chapter TOC.</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/reader-webtoon.png" alt="Norea vertical scroll webtoon reader showing Pepper&Carrot Episode 1" />
      <br />
      <strong>Webtoon &amp; Comic Reader</strong>
      <br />
      <sub>Smooth vertical scroll and page view for webtoons, comics, and manga.</sub>
    </td>
  </tr>
</table>

---

## What Sets Norea Apart

Most readers force you to split novels, comics, and local files across separate apps, trap your chapters inside opaque databases, or rely on system-wide VPNs just to reach blocked sources. Norea brings everything into one fast native app built with **Tauri 2 + Rust**:

- **Built-in VPN Gate Finder & App-Only OpenVPN** — Discover live public [VPN Gate](https://www.vpngate.net/) relays right inside Norea by country, ping, and speed (or import your own `.ovpn` profiles), test relays, and route **only Norea's source traffic and downloads** through the tunnel without affecting the rest of your device.
- **Every Format in One Library** — Read light novels, webtoons, manga, and locally imported **EPUB, PDF, Markdown, HTML, and plain text** files side by side on Windows and Android.
- **Deep Reader Modals & 9 App Themes** — Adjust font size, line height, margins, 5 reading themes, and `Scroll / Paged / Two-page` layouts globally or **per novel**; jump chapters from the in-reader TOC modal; switch between 9 curated app themes (`Moss`, `Midnight Dusk`, `Catppuccin`, `AMOLED black`, and more) with 75%–150% UI scaling.
- **Powerful Filtering, Offline Goals & Media Repair** — Slice large libraries by unread, downloaded, local, needs-repair, status, source, and searchable tags. Set per-work download goals, auto-remove finished chapters, and detect/repair chapters with missing images.
- **Built-in Site Browser & Work Migration** — Clear Cloudflare checks or site logins in Norea's persistent in-app browser, and migrate or merge works between sources while preserving downloaded chapters and reading progress.
- **Own Your Files + Optional Self-Hosted Sync** — Downloaded chapters, covers, and `novel.json` metadata stay as ordinary readable files on disk so your library can always be rebuilt without contacting source sites. Pair Windows and Android with the optional [Norea Content Server](https://github.com/tinywind/norea-content-server) when you want accountless cross-device sync.

> Inspired by [lnreader/lnreader](https://github.com/lnreader/lnreader), built from scratch with its own Rust persistence engine, plain-file storage layout, plugin contract, and sync architecture.

---

## Feature Tour

### 1. Organize, Filter & Browse Without Friction

Filter massive libraries down in two taps across status, source, repair state, and tags; browse installed plugin repositories with live in-library and category badges; and manage offline chapter downloads from a clean work detail screen.

<table>
  <tr>
    <td align="center" width="33%">
      <img src="docs/screenshots/library-filters.png" alt="Library View options modal showing unread, downloaded, local, needs repair, status, source, and tag filters" />
      <br />
      <strong>Multi-Facet Library Filters</strong>
      <br />
      <sub>Filter by unread, downloaded, local files, needs repair, status, source, and searchable tags; switch grid/list layouts.</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/browse.png" alt="Plugin source catalog showing Standard Ebooks cover grid with in-library hearts and category labels" />
      <br />
      <strong>Plugin Source Discovery</strong>
      <br />
      <sub>Browse and search installed sources with live library hearts, category tags, quick-add, and built-in site browser.</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/novel-detail.png" alt="Work detail screen showing cover, tags, Continue chapter button, Up next cue, and downloaded chapter status" />
      <br />
      <strong>Work Details &amp; Chapter Control</strong>
      <br />
      <sub>One-tap resume, "Up next" indicator, batch or per-chapter downloads, custom metadata/covers, and source migration.</sub>
    </td>
  </tr>
</table>

### 2. Reader Modals & Complete Visual Personalization

Tune your reading surface right on top of the page without losing your place, jump across chapters or bookmarks in-reader, and personalize the entire app with curated palettes, true AMOLED black, and scalable UI density.

<table>
  <tr>
    <td align="center" width="33%">
      <img src="docs/screenshots/reader-settings.png" alt="Reader appearance modal with per-novel toggle, font size, five reading themes, scroll/paged/two-page modes, line height, and margins" />
      <br />
      <strong>In-Reader Appearance Modal</strong>
      <br />
      <sub>5 reading themes, Scroll / Paged / Two-page modes, typography, margins, auto-scroll, and per-novel overrides.</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/reader-chapters.png" alt="In-reader Chapters drawer showing current chapter highlight, full table of contents, and bookmarked chapter state" />
      <br />
      <strong>In-Reader Chapters Modal</strong>
      <br />
      <sub>Jump to any chapter, track read progress, and bookmark chapters without leaving the reading view.</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/appearance.png" alt="App Appearance settings showing 9 color theme cards, AMOLED black toggle, UI scale, and Android view size sliders" />
      <br />
      <strong>9 App Themes &amp; UI Scaling</strong>
      <br />
      <sub>Moss, Midnight Dusk, Teal Turquoise, Catppuccin, AMOLED black, and 75%&ndash;150% UI scaling.</sub>
    </td>
  </tr>
</table>

### 3. Built-in VPN Gate, Offline Storage & Self-Hosted Sync

Reach restricted sources cleanly with app-scoped OpenVPN tunnels, keep offline storage healthy with automatic missing-image detection and read-chapter cleanup, and sync across Windows and Android on your own terms.

<table>
  <tr>
    <td align="center" width="33%">
      <img src="docs/screenshots/vpn-gate.png" alt="Built-in VPN Gate server finder showing live public relays with country flags, ping, speed, preferred stars, and one-tap connect" />
      <br />
      <strong>Built-in VPN Gate Finder</strong>
      <br />
      <sub>Filter live public relays by country, protocol, ping &amp; speed, mark preferred servers, or import custom <code>.ovpn</code> profiles.</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/downloads-storage.png" alt="Downloads Storage tab showing per-title storage size, Missing images repair filter, and auto-remove read chapters" />
      <br />
      <strong>Storage Manager &amp; Media Repair</strong>
      <br />
      <sub>Inspect per-title disk usage, flag and repair chapters with missing images, and auto-clean finished chapters.</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/backup-sync.png" alt="Backup and sync settings showing portable backups, automatic backups, Content Server sync, and reading state sharing" />
      <br />
      <strong>Backups &amp; Self-Hosted Sync</strong>
      <br />
      <sub>Portable backups, scheduled auto-backups, Content Server sync, and opt-in cross-device reading-state sharing.</sub>
    </td>
  </tr>
</table>

### Complete Capability Overview

| Category | Features |
| --- | --- |
| **Formats & Local Files** | Light novels (HTML/text), EPUB, PDF, Markdown, webtoons, manga, and local file import with custom covers and metadata overrides |
| **Library & Organization** | Comfortable / compact / covers-only / list views, custom categories, Continue Reading shelf, searchable History, batch selection, and multi-facet filters (unread, downloaded, local, needs repair, status, source, tags) |
| **Reader Experience** | Scroll, paged, and desktop two-page spread; 5 reading themes; font family, size, alignment, line height, and margins; auto-scroll; per-novel reader rules; bookmarks and in-reader chapter modal |
| **Appearance** | 9 built-in themes (`Moss`, `Midnight Dusk`, `Teal Turquoise`, `Yotsuba`, `Lavender`, `Strawberry Daiquiri`, `Tako`, `Catppuccin`, `Yinyang`), light/dark/system mode, AMOLED black, and 75%&ndash;150% UI scaling |
| **Sources & Network** | Modular plugin repositories, multi-source search, update checks, built-in site browser for Cloudflare/login sessions, work merging & source migration, built-in VPN Gate server finder, custom `.ovpn` import, and VPN download workers |
| **Offline & Recovery** | Batch downloads, per-work download goals, finished-chapter auto-cleanup, missing-image detection & repair, human-readable folder layout, and disk-based index recovery |
| **Sync & Backups** | Portable local backups (manual & scheduled), optional Docker Content Server for chapter files, and separate opt-in reading-state sharing across devices without accounts |

---

## Quick Start

1. **Install Norea** from the [dev-0.2 prerelease](https://github.com/tinywind/norea/releases/tag/dev-0.2) (Windows installer or Android APK).
2. **Pick your storage folder** on first run (Android) — chapters, images, and covers are saved here as ordinary files you control.
3. **Add a plugin repository** during setup (or anytime under **Browse &rarr; Extensions**). To try public-domain books, webcomics, and sample plugins immediately, add [tinywind/norea-plugins](https://github.com/tinywind/norea-plugins):
   ```text
   https://raw.githubusercontent.com/tinywind/norea-plugins/dist/0.2/.dist/plugins.json
   ```
4. **Install sources** or **import local files** (EPUB, PDF, Markdown, HTML, TXT) directly into your library.
5. **Download chapters & start reading** — customize themes, filters, download goals, or VPN routing whenever you need them.

> Only install and use sources you are permitted to access.

---

## Supported Builds

Tester builds are published automatically from the `0.2` branch in the [dev-0.2 prerelease](https://github.com/tinywind/norea/releases/tag/dev-0.2).

| Platform | Architecture | Package |
| --- | --- | --- |
| **Windows** | x64 | NSIS installer (`.exe`) or MSI |
| **Windows** | ARM64 | NSIS installer (`.exe`) or MSI |
| **Android** | ARM64 (phones &amp; tablets) | `norea-arm64.apk` |
| **Android** | x86_64 (emulators / WSA / Waydroid) | `norea-x86_64.apk` |

<details>
<summary><strong>Platform &amp; build notes</strong></summary>

- **Supported targets**: Windows desktop and Android sideload APKs. Linux, macOS, and iOS builds are not published.
- **Android diagnostics**: Current `0.2` Android APKs are built with tracing enabled (`android:debuggable="true"`) for device diagnostics and upgrade over matching signed builds without clearing app data.
- **Protected sites &amp; background tasks**: Sites with anti-bot challenges or logins may require opening Norea's in-app site browser once before automated fetches succeed. Android background task scheduling varies by firmware.
- **Updates**: Check and install updates manually from **Settings &rarr; About**.

</details>

---

## Optional Self-Hosted Content Server

Use Norea completely offline, or pair your Windows PC and Android devices with the optional [Norea Content Server](https://github.com/tinywind/norea-content-server) on a home server, NAS, or VPS. Norea stays fully usable offline whenever the server is unavailable.

Content files and personal reading state are synchronized independently:

- **Content sync** — Keeps a secondary copy of work metadata, covers, and downloaded chapter files across devices (manual, periodic, or on change), and lets you browse your server library under **Browse &rarr; Server**.
- **Reading state sharing** *(opt-in per server)* — Merges categories, reading progress, bookmarks, resume positions, and remote chapter compositions across admitted devices. Library shelf membership and locally imported works remain device-local.

Devices register with per-server device keys — no account or password is required inside the app.

### Quick Docker Setup

```bash
docker volume create norea-content-data
docker run -d --name norea-content-server --restart unless-stopped \
  -p 0.0.0.0:8080:8787 \
  -v norea-content-data:/data \
  tinywind0/norea-content-server:0.2
```

Open the admin console at `http://localhost:8080/admin/`. First startup creates the admin credential inside the volume:

```bash
docker exec norea-content-server cat /data/admin-password.hash
```

Expose the server only on a trusted network or behind appropriate access controls. See [content synchronization](docs/content-sync.md), [user-state synchronization](docs/user-state.md), and the [server repository](https://github.com/tinywind/norea-content-server) for full deployment and security details.

---

## Local-First Storage & Portable Backups

- **Readable on-disk layout**: Downloaded chapters, media, covers, and `novel.json` metadata are stored as plain files in your content folder. SQLite is a rebuildable cache, not a single point of failure — if app data is cleared, Norea can recover your downloaded works straight from disk without contacting source sites. See [docs/filesystem-metadata-v1.md](docs/filesystem-metadata-v1.md).
- **Portable backups**: Export or schedule automatic backups under **Settings &rarr; Backup &amp; sync**. Backups store your library, categories, progress, installed sources, source settings, and download metadata while leaving bulky chapter bodies in your content folder to be re-indexed on restore. Device keys, VPN credentials, and server tokens are excluded, and restoring never silently overwrites shared server state.

---

## Documentation

- [Content sync](docs/content-sync.md) — Self-hosted Content Server setup and sync modes
- [Shared user changes](docs/user-state.md) — Cross-device categories, progress, bookmarks, and conflict rules
- [Filesystem metadata](docs/filesystem-metadata-v1.md) — On-disk folder layout and index recovery contract
- [Plugin contract](docs/plugins/contract.md) — Source plugin runtime API and compatibility
- [Shared site browser](docs/shared-site-browser.md) — Persistent site WebView profile and VPN routing policy
- [Release and data compatibility](docs/release-compatibility.md) — Migration and upgrade guarantees
- [Development guide](docs/development.md) — Building, testing, and contributing locally

---

## License

MIT. Third-party notices are listed in [public/THIRD_PARTY_NOTICES.md](public/THIRD_PARTY_NOTICES.md).
Screenshots use public-domain works from [Standard Ebooks](https://standardebooks.org/) and *Pepper&amp;Carrot* by David Revoy ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)).
