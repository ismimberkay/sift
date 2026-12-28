# Sift

[![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-3776AB?logo=python&logoColor=white)](#requirements)
[![Local-Only](https://img.shields.io/badge/Local--Only-127.0.0.1-10B981)](#features)
[![Release v0.2.0](https://img.shields.io/badge/Release-v0.2.0-2563EB)](#usage)

<p align="center">
  <a href="https://berkaymanci.cloud/"><img src="https://img.shields.io/badge/WEB-berkaymanci.cloud-0F172A?style=for-the-badge&labelColor=1E293B" alt="berkaymanci.cloud" /></a>
  <a href="mailto:contact@berkaymanci.cloud"><img src="https://img.shields.io/badge/MAIL-contact%40berkaymanci.cloud-2563EB?style=for-the-badge&labelColor=1E293B" alt="contact@berkaymanci.cloud" /></a>
</p>

**A local photo culling web app that sorts large folders, detects exact duplicates, and clusters bursts—so you can review thousands of photos without leaving your keyboard.**

Sift runs as a local **FastAPI** server with **SQLite** storage and a vanilla **HTML/CSS/JavaScript** interface, wrapped in a native **pywebview** desktop window (or served in a browser on `127.0.0.1:8765`). Image decoding, EXIF extraction, perceptual hashing, and thumbnails are computed locally with **Pillow**; no photo data leaves the machine.

> **Quick Start:** Download `Sift.exe` from [GitHub Releases](https://github.com/ismimberkay/sift/releases/latest) and run it directly on Windows, or run from source with `pip install -r requirements.txt` followed by `python desktop.py`.

---

## Features

* **Background folder scan:** Indexes `.jpg`, `.jpeg`, `.png`, `.webp`, and `.heic` files recursively into `sift.db` on a daemon thread, with a live progress pill for scanning, quick hashing, SHA-256 verification, burst hashing, and completion.
* **Keyboard-driven Sift view:** `←` / `D` trash, `→` / `K` keep, `↓` / `S` skip, `Z` undo, `Space` inspect, and `I` / `↑` toggle the metadata overlay.
* **Grid view:** Filter by all, pending, keep, skip, or trash; search filenames and paths (250 ms debounce); sort by newest, oldest, largest, smallest, or name A-Z; select and bulk-apply keep or trash.
* **Exact duplicate detection:** Size grouping, BLAKE2b quick hash on first and last 64 KB, and full SHA-256 verification, with a one-click "Trash All Duplicates (Keep First)" action.
* **Burst review:** Clusters photos taken within 20 seconds when the 64-bit dHash distance is at most 10 from the group anchor (or 8 from the previous photo), caps groups at 8 photos, and presents side-by-side previews with keys `1`-`8` to keep the best and trash the rest.
* **Burst shortcuts and undo:** `K` keep all, `D` trash all, `S` skip group, `Z` restore the previous group and statuses, `Space` open the current group in the Lightbox.
* **Metadata overlay:** Shows filename, dimensions, formatted size, capture date from EXIF `DateTimeOriginal` or `DateTime` (falling back to file mtime), and full path in Sift and Lightbox.
* **Native desktop window & folder picker:** `desktop.py` (and `Sift.exe`) opens Sift in a native **pywebview** window with an OS folder dialog; browser mode (`server.py`) falls back to tkinter for the Browse button.
* **Thumbnail cache:** Disk-cached thumbnails are stored in `.sift_cache` as `{photo_id}_{mtime}.jpg` (under `%LOCALAPPDATA%\Sift` in `Sift.exe`, or the project directory from source); previews use an in-memory LRU cache of 96 rendered images.
* **OS trash integration:** Emptying the Trash view moves files to the system Recycle Bin or trash via `send2trash` and removes their cached thumbnails.

---

## Usage

1. **Windows executable:** Download `Sift.exe` from [GitHub Releases](https://github.com/ismimberkay/sift/releases/latest) and double-click to launch.
2. **From source (desktop window):** Run `pip install -r requirements.txt`, then `python desktop.py`.
3. **From source (browser):** Run `python server.py` and open `http://127.0.0.1:8765`.
4. Paste a folder path and press Scan, or press Browse to pick a folder.
5. In Sift, sort photos with `←` / `→` / `↓` and inspect with `Space`; press `I` or `↑` for metadata.
6. Open Grid to filter, search, sort, and bulk-apply decisions.
7. Open Bursts to compare similar shots side by side and press `1`-`8` (or Keep Best) on the sharpest frame.
8. Open Duplicates to review SHA-256 matches and trash extra copies.
9. Open Trash and press Move to Recycle Bin to move marked files to the system trash.

---

## Requirements

* **Standalone binary:** Windows 10/11 (64-bit) with Edge WebView2 Runtime (built into Windows 10/11); no Python installation needed.
* **From source:** **Python 3.10 or newer** with `fastapi`, `uvicorn`, `pillow`, `send2trash`, `pywebview`, and `pillow-heif` (optional at runtime for HEIC files).
* **tkinter** is only needed when running browser mode (`server.py`) for the Browse folder picker.
* Write access to `%LOCALAPPDATA%\Sift` (`Sift.exe`) or the project folder (source mode) for `sift.db` and `.sift_cache`.
* **Windows, macOS, or Linux** with a desktop trash/recycle bin available to `send2trash`.

---

## Known Limitations

* Only one scan runs at a time; a second `POST /api/scan` returns HTTP 409 until the active scan finishes.
* Burst "best" selection is manual; there is no sharpness or face scoring.
* HEIC decoding depends on the optional `pillow-heif` package; without it, HEIC thumbnails and previews fail.
* The folder picker returns an empty path when tkinter is unavailable or the dialog is cancelled.
* The server has no authentication and listens only on `127.0.0.1`; do not expose it to untrusted networks.
* Cached thumbnails are only removed for photos deleted through the Trash view; files removed outside Sift can leave stale cache entries.
* Very large folders depend on local disk speed for hashing and metadata extraction; progress is reported at most every 100 items per stage.
