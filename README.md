# Sift

[![CI](https://github.com/ismimberkay/sift/actions/workflows/ci.yml/badge.svg)](https://github.com/ismimberkay/sift/actions/workflows/ci.yml)
[![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-3776AB?style=flat-square&logo=python&logoColor=white)](#installation--usage)
[![Local-First](https://img.shields.io/badge/Storage-Local--First-10B981?style=flat-square)](#data--privacy)
[![Version: v0.2.0](https://img.shields.io/badge/Version-v0.2.0-2563EB?style=flat-square)](https://github.com/ismimberkay/sift/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-475569?style=flat-square)](#license)

<p align="center">
  <a href="https://berkaymanci.cloud/"><img src="https://img.shields.io/badge/WEB-berkaymanci.cloud-0F172A?style=for-the-badge&labelColor=1E293B" alt="berkaymanci.cloud" /></a>
  <a href="mailto:contact@berkaymanci.cloud"><img src="https://img.shields.io/badge/MAIL-contact%40berkaymanci.cloud-2563EB?style=for-the-badge&labelColor=1E293B" alt="contact@berkaymanci.cloud" /></a>
</p>

**A local photo culling desktop app that sorts large folders, detects exact duplicates, and clusters bursts—so you can review thousands of photos without leaving your keyboard.**

Sift runs a local **FastAPI** server with **SQLite** storage and a vanilla **HTML/CSS/JavaScript** interface inside a native **pywebview** (Edge WebView2) desktop window, or in any browser at `127.0.0.1:8765`. Image decoding, EXIF parsing, BLAKE2b/SHA-256 hashing, 64-bit dHash burst clustering, and thumbnail generation all run locally with **Pillow**; no photo data leaves the machine.

> **Quick Start:** Download `Sift.exe` from [GitHub Releases](https://github.com/ismimberkay/sift/releases/latest) and double-click it on Windows 10/11, or run from source with `pip install -r requirements.txt` followed by `python desktop.py`.

---

## Quick Navigation

**For Users:** [Why This App?](#why-this-app) · [Installation & Usage](#installation--usage) · [Features](#features) · [Data & Privacy](#data--privacy) · [Known Limitations](#known-limitations)  
**For Developers:** [Development](#development) · [Features](#features) · [Known Limitations](#known-limitations) · [License](#license)

---

## Why This App?

* **Keyboard-first culling at scale:** Preloads the next 15 previews ahead in memory and queues batches of 60 from SQLite, letting you sort with `←` / `→` / `↓` and undo up to 200 steps with `Z` without touching the mouse.
* **Automatic duplicate and burst grouping:** Eliminates byte-identical copies via size, BLAKE2b quick hash, and SHA-256, and clusters burst shots taken within 20 seconds using 64-bit dHash so you can pick the sharpest frame with keys `1`–`8`.
* **Safe, reversible local workflow:** Marking a photo as Trash only updates `sift.db` until you confirm in the Trash view, which moves files to the OS Recycle Bin via `send2trash` instead of permanently deleting them.

---

## Installation & Usage

**Requirements:** Windows 10/11 (64-bit) with built-in Edge WebView2 Runtime for `Sift.exe` (no Python required). Running from source requires **Python 3.10+**, `fastapi`, `uvicorn`, `pillow`, `send2trash`, `pywebview`, and `pillow-heif` (optional at runtime for HEIC); `tkinter` is only needed for the Browse button in browser mode (`server.py`).

### Option 1: Standalone Windows Executable

1. Download `Sift.exe` from [GitHub Releases](https://github.com/ismimberkay/sift/releases/latest).
2. Double-click `Sift.exe` to open Sift in a native desktop window.

### Option 2: Run from Source

```bash
pip install -r requirements.txt
python desktop.py
```

To run in browser mode instead of a native window:

```bash
python server.py
```

Then open `http://127.0.0.1:8765`.

### Workflow

1. Click **Browse** to pick a folder (or paste a path and press **Scan**).
2. In **Sift**, press `←` / `D` (trash), `→` / `K` (keep), `↓` / `S` (skip), `Z` (undo), `Space` (Lightbox zoom/pan), or `I` / `↑` (metadata overlay).
3. Open **Bursts** to compare similar shots side by side and press `1`–`8` (or **Keep Best**) to keep one and trash the rest; use `K` (keep all), `D` (trash all), `S` (skip group), or `Z` (undo).
4. Open **Duplicates** to inspect SHA-256 matches and run **Trash All Duplicates (Keep First)**.
5. Open **Grid** to filter by status, search filenames/paths (250 ms debounce), sort, and bulk-apply decisions.
6. Open **Trash** and click **Move to Recycle Bin** to send marked files to the system trash.

---

## Features

| Area | Capability |
| :--- | :--- |
| **Background Scan** | Recursively indexes `.jpg`, `.jpeg`, `.png`, `.webp`, and `.heic` into `sift.db` (WAL mode) on a daemon thread with live stage progress (`scanning`, `quick_hash`, `sha256`, `burst_hash`, `done`). |
| **Sift View** | Single-photo keyboard triage (`←`/`D`, `→`/`K`, `↓`/`S`, `Z`, `Space`, `I`/`↑`) with 15-photo lookahead preloading and 200-step undo history. |
| **Burst Review** | Clusters photos within 20 s when 64-bit dHash Hamming distance is ≤ 10 from the group anchor (or ≤ 8 from the previous photo), capped at 8 photos per group, with `1`–`8` best-shot selection. |
| **Exact Duplicates** | Three-stage detection: file-size grouping, BLAKE2b quick hash on first/last 64 KB, and full SHA-256 verification, plus one-click **Trash All Duplicates (Keep First)**. |
| **Grid & Lightbox** | Status filters (`all`, `pending`, `keep`, `skip`, `trash`), 250 ms debounced search, 5 sort modes (`date_desc`, `date_asc`, `size_desc`, `size_asc`, `name_asc`), Shift-click bulk selection, and 1x/2x/3x zoom + drag pan. |
| **Metadata Overlay** | Displays filename, dimensions, formatted file size, EXIF `DateTimeOriginal` or `DateTime` (falling back to file `mtime`), and full path in Sift and Lightbox. |
| **Desktop & Caching** | Native **pywebview** window with automatic free-port fallback (prefers `8765`), disk thumbnail cache (420×420 JPEG q80 in `.sift_cache`), and 96-entry in-memory LRU preview cache (1800×1800 JPEG q86). |
| **Safe Deletion** | Moves trashed files to the OS Recycle Bin via `send2trash` and removes matching `.sift_cache` thumbnails. |

---

## Data & Privacy

All indexing, hashing, image rendering, and database writes happen locally on `127.0.0.1`. No photos, filenames, metadata, or telemetry are sent to external servers. Sift works completely offline with zero background network traffic; it contacts `api.github.com` only when you explicitly trigger a manual update check (and `index.html` links the optional Inter webfont stylesheet from Google Fonts, falling back cleanly to system fonts offline).

| Source | Data Provided | Cache TTL |
| :--- | :--- | :--- |
| **Local filesystem** | Image files, file size, `mtime`, EXIF dates/dimensions | Persisted in `sift.db` until rescanned or deleted |
| **`.sift_cache/`** | 420×420 JPEG thumbnails (`{photo_id}_{mtime}.jpg`) | Disk-persisted; deleted when emptied from Trash (`Cache-Control: max-age=86400`) |
| **In-memory LRU** | 1800×1800 JPEG previews (`maxsize=96`) | Process lifetime (`Cache-Control: max-age=86400`) |
| **GitHub Releases API** (`api.github.com/repos/ismimberkay/sift/releases/latest`) | Latest release tag and notes only on manual update check (`8 s` timeout, `512 KB` response cap; release URLs allowlisted to `https://github.com/ismimberkay/sift/releases/*`) | None (fetched on demand only) |

| Permission | Why it is needed |
| :--- | :--- |
| **Read access to target folder** | Scan image files, read EXIF metadata, compute hashes, and render previews. |
| **Write access to data directory** | Store `sift.db` and `.sift_cache` in `%LOCALAPPDATA%\Sift` (`Sift.exe`) or the project root (source mode). |
| **OS trash / Recycle Bin access** | Move confirmed Trash items to the system Recycle Bin via `send2trash`. |

---

## Development

<details>
<summary><strong>Building Sift.exe (Windows)</strong></summary>

Install `pyinstaller` in your virtual environment and run:

```bash
pip install pyinstaller
pyinstaller --noconfirm --clean --onefile --windowed --name Sift --icon "static/sift.ico" --add-data "static;static" --collect-submodules uvicorn --collect-all webview --collect-all pythonnet --collect-all clr_loader --collect-all pillow_heif desktop.py
```

The standalone binary is written to `dist/Sift.exe`.

</details>

<details>
<summary><strong>Project Structure</strong></summary>

```text
sift/
├── desktop.py          # pywebview native window launcher & free-port uvicorn runner
├── server.py           # FastAPI endpoints, thumbnail/preview cache, OS trash & folder picker
├── scanner.py          # Recursive scan, BLAKE2b/SHA-256 duplicates, EXIF & 64-bit dHash bursts
├── db.py               # SQLite schema (WAL mode), queries, sorting, stats & burst/dup groups
├── requirements.txt    # Python runtime dependencies
└── static/
    ├── index.html      # Single-page UI markup (Sift, Bursts, Duplicates, Grid, Trash, Lightbox)
    ├── app.js          # Queue preloading, keyboard shortcuts, undo stack & API client
    ├── styles.css      # Dark glassmorphic UI styles
    └── sift.ico        # Multi-size application & window icon
```

</details>

---

## Known Limitations

* **Single active scan:** Only one scan runs at a time; a second `POST /api/scan` returns HTTP 409 until the active scan finishes.
* **Manual burst selection:** Burst "best" shot selection is manual; there is no automated sharpness or face scoring.
* **Optional HEIC decoding:** HEIC thumbnails and previews depend on `pillow-heif`; without it, HEIC rendering fails.
* **Browser-mode folder picker:** In browser mode (`server.py`), the Browse button returns an empty path if `tkinter` is unavailable or the dialog is cancelled.
* **Local-only server:** The server has no authentication and binds only to `127.0.0.1`; do not expose it to untrusted networks.
* **Stale cache cleanup:** Cached thumbnails in `.sift_cache` are only deleted when files are removed through the Trash view; files deleted outside Sift can leave stale cache entries.
* **Disk-bound large scans:** Very large folders depend on local disk I/O for hashing and EXIF extraction; scan progress updates at most every 100 items per stage.

---

## License

MIT — see [LICENSE](LICENSE).
