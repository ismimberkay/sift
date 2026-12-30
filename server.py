import io
import os
import subprocess
import sys
import threading
import webbrowser
from functools import lru_cache
from typing import Literal

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from PIL import Image, ImageOps
from pydantic import BaseModel
from send2trash import send2trash
import uvicorn

import db
import scanner
import updater

try:
    import pillow_heif

    pillow_heif.register_heif_opener()
except Exception:
    pass

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
IS_FROZEN = getattr(sys, "frozen", False)
RESOURCE_DIR = getattr(sys, "_MEIPASS", BASE_DIR) if IS_FROZEN else BASE_DIR
DATA_DIR = (
    os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "Sift")
    if IS_FROZEN
    else BASE_DIR
)
os.makedirs(DATA_DIR, exist_ok=True)
DB_PATH = os.path.join(DATA_DIR, "sift.db")
CACHE_DIR = os.path.join(DATA_DIR, ".sift_cache")
STATIC_DIR = os.path.join(RESOURCE_DIR, "static")

folder_picker_cb = None

app = FastAPI()

db.init_db(DB_PATH)
os.makedirs(CACHE_DIR, exist_ok=True)

scan_lock = threading.Lock()
scan_state = {
    "running": False,
    "folder_root": "",
    "stage": "idle",
    "current": 0,
    "total": 0,
    "error": None,
    "stats": None,
}

app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


class ScanRequest(BaseModel):
    folder_path: str
    recursive: bool = True


class DecisionRequest(BaseModel):
    folder_root: str
    photo_ids: list[int]
    status: str


class EmptyTrashRequest(BaseModel):
    folder_root: str


class OpenReleaseRequest(BaseModel):
    url: str


@app.get("/api/version")
def api_version():
    return {"version": updater.APP_VERSION, "repo": updater.DEFAULT_GITHUB_REPO}


@app.get("/api/check-updates")
def api_check_updates():
    return updater.check_for_updates()


@app.post("/api/open-release")
def api_open_release(req: OpenReleaseRequest):
    safe_url = updater.sanitize_release_url(req.url)
    if not safe_url:
        raise HTTPException(status_code=400, detail="Invalid release URL")
    opened = webbrowser.open(safe_url)
    return {"opened": bool(opened), "url": safe_url}


@app.get("/")
def index():
    return FileResponse(os.path.join(STATIC_DIR, "index.html"))


def _render_thumb(path: str) -> tuple[bytes, str]:
    with Image.open(path) as img:
        try:
            img.draft("RGB", (420, 420))
        except Exception:
            pass
        img = ImageOps.exif_transpose(img)
        if img.mode != "RGB":
            img = img.convert("RGB")
        img.thumbnail((420, 420))
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=80)
        return buf.getvalue(), "image/jpeg"


@lru_cache(maxsize=128)
def render_preview(path: str, mtime: float) -> tuple[bytes, str]:
    with Image.open(path) as img:
        try:
            img.draft("RGB", (1800, 1800))
        except Exception:
            pass
        img = ImageOps.exif_transpose(img)
        if img.mode != "RGB":
            img = img.convert("RGB")
        img.thumbnail((1800, 1800))
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=86)
        return buf.getvalue(), "image/jpeg"


@app.post("/api/scan")
def api_scan(req: ScanRequest):
    if not os.path.isdir(req.folder_path):
        raise HTTPException(status_code=400, detail="Folder not found")
    folder_root = os.path.abspath(req.folder_path)
    with scan_lock:
        if scan_state["running"]:
            raise HTTPException(status_code=409, detail="Scan already in progress")
        scan_state.update(
            {
                "running": True,
                "folder_root": folder_root,
                "stage": "scanning",
                "current": 0,
                "total": 0,
                "error": None,
                "stats": None,
            }
        )

    def progress_cb(stage: str, current: int, total: int) -> None:
        with scan_lock:
            scan_state["stage"] = stage
            scan_state["current"] = current
            scan_state["total"] = total

    def worker() -> None:
        try:
            result = scanner.scan_folder(
                folder_root,
                DB_PATH,
                recursive=req.recursive,
                progress_cb=progress_cb,
            )
            with scan_lock:
                scan_state["stats"] = result.get("stats")
                scan_state["stage"] = "done"
        except Exception as exc:
            with scan_lock:
                scan_state["error"] = str(exc)
        finally:
            with scan_lock:
                scan_state["running"] = False

    threading.Thread(target=worker, daemon=True).start()
    return {"started": True, "folder_root": folder_root}


@app.get("/api/scan/status")
def api_scan_status():
    with scan_lock:
        state = dict(scan_state)
        if isinstance(state.get("stats"), dict):
            state["stats"] = dict(state["stats"])
        return state


@app.get("/api/stats")
def api_stats(folder: str):
    folder_root = os.path.abspath(folder)
    conn = db.get_conn(DB_PATH)
    try:
        return db.get_stats(conn, folder_root)
    finally:
        conn.close()


@app.get("/api/pick-folder")
def api_pick_folder():
    if folder_picker_cb is not None:
        try:
            return {"folder_path": (folder_picker_cb() or "").strip()}
        except Exception:
            return {"folder_path": ""}
    if IS_FROZEN:
        return {"folder_path": ""}
    script = (
        "import sys, tkinter as tk;"
        "sys.stdout.reconfigure(encoding='utf-8');"
        "from tkinter import filedialog;"
        "root=tk.Tk();"
        "root.withdraw();"
        "root.attributes('-topmost', True);"
        "root.update();"
        "print(filedialog.askdirectory(), end='')"
    )
    kwargs = {}
    if os.name == "nt":
        flag = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        if flag:
            kwargs["creationflags"] = flag
    try:
        proc = subprocess.run(
            [sys.executable, "-c", script],
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            timeout=300,
            **kwargs,
        )
    except Exception:
        return {"folder_path": ""}
    if proc.returncode != 0:
        return {"folder_path": ""}
    return {"folder_path": (proc.stdout or "").strip()}


@app.get("/api/photos")
def api_photos(
    folder: str,
    status: str = "pending",
    limit: int = 60,
    offset: int = 0,
    sort: str = "date_desc",
    search: str = "",
):
    folder_root = os.path.abspath(folder)
    conn = db.get_conn(DB_PATH)
    try:
        items = db.get_photos(
            conn,
            folder_root,
            status=status,
            limit=limit,
            offset=offset,
            sort=sort,
            search=search,
        )
    finally:
        conn.close()
    return {"items": items}


@app.get("/api/bursts")
def api_bursts(folder: str, limit: int = 30, offset: int = 0):
    folder_root = os.path.abspath(folder)
    safe_limit = max(1, min(limit, 200))
    safe_offset = max(0, offset)
    conn = db.get_conn(DB_PATH)
    try:
        return db.get_burst_groups_page(
            conn, folder_root, limit=safe_limit, offset=safe_offset
        )
    finally:
        conn.close()


@app.post("/api/decision")
def api_decision(req: DecisionRequest):
    if req.status not in {"keep", "trash", "skip", "pending"}:
        raise HTTPException(status_code=400, detail="Invalid status")
    folder_root = os.path.abspath(req.folder_root)
    conn = db.get_conn(DB_PATH)
    try:
        db.update_status(conn, req.photo_ids, req.status, folder_root=folder_root)
        return db.get_stats(conn, folder_root)
    finally:
        conn.close()


@app.get("/api/duplicates")
def api_duplicates(folder: str, limit: int = 30, offset: int = 0):
    folder_root = os.path.abspath(folder)
    safe_limit = max(1, min(limit, 200))
    safe_offset = max(0, offset)
    conn = db.get_conn(DB_PATH)
    try:
        return db.get_duplicate_groups_page(
            conn, folder_root, limit=safe_limit, offset=safe_offset
        )
    finally:
        conn.close()


@app.post("/api/duplicates/trash-all")
def api_duplicates_trash_all(req: EmptyTrashRequest):
    folder_root = os.path.abspath(req.folder_root)
    conn = db.get_conn(DB_PATH)
    try:
        moved_count = db.trash_all_duplicates(conn, folder_root)
        stats = db.get_stats(conn, folder_root)
    finally:
        conn.close()
    return {"moved_count": moved_count, "stats": stats}


@app.get("/api/image/{photo_id}")
def api_image(photo_id: int, size: Literal["preview", "thumb", "full"] = "preview"):
    conn = db.get_conn(DB_PATH)
    try:
        photo = db.get_photo_by_id(conn, photo_id)
    finally:
        conn.close()
    if photo is None or not os.path.isfile(photo["path"]):
        raise HTTPException(status_code=404, detail="Image not found")
    path = photo["path"]
    if size == "thumb":
        cache_path = os.path.join(
            CACHE_DIR, f"{photo_id}_{int(photo['mtime'])}.jpg"
        )
        if os.path.isfile(cache_path):
            return FileResponse(
                cache_path,
                media_type="image/jpeg",
                headers={"Cache-Control": "public, max-age=86400"},
            )
        try:
            content, media_type = _render_thumb(path)
        except (OSError, Image.UnidentifiedImageError, ValueError):
            raise HTTPException(status_code=422, detail="Unreadable image")
        tmp_path = f"{cache_path}.{threading.get_ident()}.tmp"
        try:
            os.makedirs(CACHE_DIR, exist_ok=True)
            with open(tmp_path, "wb") as f:
                f.write(content)
            os.replace(tmp_path, cache_path)
        except OSError:
            if os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass
        return Response(
            content=content,
            media_type=media_type,
            headers={"Cache-Control": "public, max-age=86400"},
        )
    if size == "preview":
        try:
            content, media_type = render_preview(path, photo["mtime"])
        except (OSError, Image.UnidentifiedImageError, ValueError):
            raise HTTPException(status_code=422, detail="Unreadable image")
        return Response(
            content=content,
            media_type=media_type,
            headers={"Cache-Control": "public, max-age=86400"},
        )
    if os.path.splitext(path)[1].lower() == ".heic":
        try:
            with Image.open(path) as img:
                img = ImageOps.exif_transpose(img)
                img = img.convert("RGB")
                buf = io.BytesIO()
                img.save(buf, format="JPEG", quality=92)
                return Response(content=buf.getvalue(), media_type="image/jpeg")
        except (OSError, Image.UnidentifiedImageError, ValueError):
            raise HTTPException(status_code=422, detail="Unreadable image")
    return FileResponse(path)


@app.post("/api/trash/empty")
def api_trash_empty(req: EmptyTrashRequest):
    folder_root = os.path.abspath(req.folder_root)
    conn = db.get_conn(DB_PATH)
    deleted_ids: list[int] = []
    freed_bytes = 0
    errors: list[str] = []
    try:
        rows = db.get_photos(conn, folder_root, status="trash", limit=1000000, offset=0)
        for row in rows:
            path = row["path"]
            if not os.path.exists(path):
                deleted_ids.append(row["id"])
                continue
            try:
                size = os.path.getsize(path)
                send2trash(path)
                freed_bytes += size
                deleted_ids.append(row["id"])
            except Exception as exc:
                errors.append(f"{path}: {exc}")
        db.mark_deleted(conn, deleted_ids)
    finally:
        conn.close()
    deleted_set = set(deleted_ids)
    if deleted_set and os.path.isdir(CACHE_DIR):
        for name in os.listdir(CACHE_DIR):
            if not name.endswith(".jpg"):
                continue
            prefix = name.split("_", 1)[0]
            if prefix.isdigit() and int(prefix) in deleted_set:
                try:
                    os.remove(os.path.join(CACHE_DIR, name))
                except OSError:
                    pass
    return {
        "deleted_count": len(deleted_ids),
        "freed_bytes": freed_bytes,
        "errors": errors,
    }


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8765)
