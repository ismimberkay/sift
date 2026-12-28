import hashlib
import os
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime

from PIL import Image, ImageOps

import db


SUPPORTED_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".heic"}
BURST_WINDOW_SECONDS = 20
BURST_ANCHOR_DISTANCE = 10
BURST_PREV_DISTANCE = 8
BURST_MAX_SIZE = 8
RESAMPLE_BILINEAR = getattr(Image, "Resampling", Image).BILINEAR


def _parse_exif_datetime(value) -> float | None:
    if not value:
        return None
    if isinstance(value, bytes):
        value = value.decode("ascii", "ignore")
    text = str(value).strip().strip("\x00")
    for fmt in ("%Y:%m:%d %H:%M:%S", "%Y-%m-%d %H:%M:%S"):
        try:
            return datetime.strptime(text[:19], fmt).timestamp()
        except ValueError:
            continue
    return None


def _analyze_image(path: str) -> tuple[float | None, int, int, str] | None:
    try:
        with Image.open(path) as img:
            taken_at = None
            try:
                exif = img.getexif()
                raw_date = exif.get(36867)
                if not raw_date:
                    try:
                        raw_date = exif.get_ifd(0x8769).get(36867)
                    except Exception:
                        raw_date = None
                if not raw_date:
                    raw_date = exif.get(306)
                taken_at = _parse_exif_datetime(raw_date)
            except Exception:
                taken_at = None
            transposed = ImageOps.exif_transpose(img)
            width, height = transposed.size
            gray = transposed.convert("L").resize((9, 8), RESAMPLE_BILINEAR)
            pixels = list(gray.getdata())
            bits = 0
            for row in range(8):
                base = row * 9
                for col in range(8):
                    bits = (bits << 1) | (
                        1 if pixels[base + col] > pixels[base + col + 1] else 0
                    )
            return taken_at, width, height, f"{bits:016x}"
    except Exception:
        return None


def _hamming(a: str, b: str) -> int:
    return bin(int(a, 16) ^ int(b, 16)).count("1")


def _quick_hash(path: str) -> str | None:
    try:
        with open(path, "rb") as f:
            h = hashlib.blake2b(digest_size=16)
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(0)
            h.update(f.read(65536))
            f.seek(max(0, size - 65536))
            h.update(f.read(65536))
            return h.hexdigest()
    except OSError:
        return None


def _sha256(path: str) -> str | None:
    h = hashlib.sha256()
    try:
        with open(path, "rb") as f:
            while True:
                chunk = f.read(1024 * 1024)
                if not chunk:
                    break
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return None


def find_exact_duplicates(
    folder_root: str,
    db_path: str,
    progress_cb=None,
) -> int:
    def emit(stage: str, current: int, total: int) -> None:
        if progress_cb is not None:
            progress_cb(stage, current, total)

    conn = db.get_conn(db_path)
    try:
        rows = conn.execute(
            """
            SELECT id, path FROM photos
            WHERE folder_root = ? AND status != 'deleted' AND quick_hash IS NULL
              AND size IN (
                  SELECT size FROM photos
                  WHERE folder_root = ? AND status != 'deleted'
                  GROUP BY size
                  HAVING COUNT(*) > 1
              )
            """,
            (folder_root, folder_root),
        ).fetchall()
        total = len(rows)
        emit("quick_hash", 0, total)
        quick_updates = []
        for index, row in enumerate(rows, 1):
            qh = _quick_hash(row["path"])
            if qh is not None:
                quick_updates.append((qh, row["id"]))
            if index % 100 == 0:
                emit("quick_hash", index, total)
        if total:
            emit("quick_hash", total, total)
        if quick_updates:
            conn.executemany(
                "UPDATE photos SET quick_hash = ? WHERE id = ?", quick_updates
            )
            conn.commit()

        rows = conn.execute(
            """
            SELECT id, path FROM photos
            WHERE folder_root = ? AND status != 'deleted'
              AND sha256 IS NULL AND quick_hash IS NOT NULL
              AND (size, quick_hash) IN (
                  SELECT size, quick_hash FROM photos
                  WHERE folder_root = ? AND status != 'deleted' AND quick_hash IS NOT NULL
                  GROUP BY size, quick_hash
                  HAVING COUNT(*) > 1
              )
            """,
            (folder_root, folder_root),
        ).fetchall()
        total = len(rows)
        emit("sha256", 0, total)
        sha_updates = []
        for index, row in enumerate(rows, 1):
            digest = _sha256(row["path"])
            if digest is not None:
                sha_updates.append((digest, row["id"]))
            if index % 100 == 0:
                emit("sha256", index, total)
        if total:
            emit("sha256", total, total)
        if sha_updates:
            conn.executemany(
                "UPDATE photos SET sha256 = ? WHERE id = ?", sha_updates
            )
            conn.commit()

        row = conn.execute(
            """
            SELECT COUNT(*) FROM (
                SELECT sha256 FROM photos
                WHERE folder_root = ? AND status != 'deleted' AND sha256 IS NOT NULL
                GROUP BY sha256
                HAVING COUNT(*) > 1
            )
            """,
            (folder_root,),
        ).fetchone()
        return row[0]
    finally:
        conn.close()


def extract_media_meta(
    folder_root: str,
    db_path: str,
    progress_cb=None,
) -> int:
    def emit(stage: str, current: int, total: int) -> None:
        if progress_cb is not None:
            progress_cb(stage, current, total)

    conn = db.get_conn(db_path)
    try:
        rows = conn.execute(
            """
            SELECT id, path, mtime FROM photos
            WHERE folder_root = ? AND status != 'deleted' AND dhash IS NULL
            """,
            (folder_root,),
        ).fetchall()
    finally:
        conn.close()

    total = len(rows)
    emit("burst_hash", 0, total)
    if not rows:
        return 0

    updates = []
    processed = 0
    workers = min(8, os.cpu_count() or 4)
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {
            pool.submit(_analyze_image, row["path"]): row for row in rows
        }
        for index, future in enumerate(as_completed(futures), 1):
            row = futures[future]
            try:
                result = future.result()
            except Exception:
                result = None
            if result is not None:
                taken_at, width, height, dhash = result
                updates.append(
                    (
                        taken_at if taken_at is not None else row["mtime"],
                        width,
                        height,
                        dhash,
                        row["id"],
                    )
                )
                processed += 1
                if len(updates) >= 500:
                    conn = db.get_conn(db_path)
                    try:
                        db.update_media_meta(conn, updates)
                    finally:
                        conn.close()
                    updates.clear()
            if index % 100 == 0:
                emit("burst_hash", index, total)
    if updates:
        conn = db.get_conn(db_path)
        try:
            db.update_media_meta(conn, updates)
        finally:
            conn.close()
    emit("burst_hash", total, total)
    return processed


def build_burst_groups(folder_root: str, db_path: str) -> int:
    conn = db.get_conn(db_path)
    try:
        rows = conn.execute(
            """
            SELECT id, dhash, COALESCE(taken_at, mtime) AS ts
            FROM photos
            WHERE folder_root = ? AND status != 'deleted' AND dhash IS NOT NULL
            ORDER BY COALESCE(taken_at, mtime) ASC, filename COLLATE NOCASE ASC
            """,
            (folder_root,),
        ).fetchall()
    finally:
        conn.close()

    clusters = []
    current = []
    anchor_hash = ""
    prev_hash = ""
    prev_time = None
    for row in rows:
        digest = row["dhash"]
        timestamp = row["ts"]
        start_new = True
        if (
            current
            and len(current) < BURST_MAX_SIZE
            and prev_time is not None
            and abs(timestamp - prev_time) <= BURST_WINDOW_SECONDS
        ):
            if (
                _hamming(digest, anchor_hash) <= BURST_ANCHOR_DISTANCE
                or _hamming(digest, prev_hash) <= BURST_PREV_DISTANCE
            ):
                start_new = False
        if start_new:
            if current:
                clusters.append(current)
            current = [row]
            anchor_hash = digest
        else:
            current.append(row)
        prev_hash = digest
        prev_time = timestamp
    if current:
        clusters.append(current)

    assignments = []
    group_id = 0
    for cluster in clusters:
        if len(cluster) >= 2:
            group_id += 1
            for row in cluster:
                assignments.append((group_id, row["id"]))
        else:
            assignments.append((None, cluster[0]["id"]))

    conn = db.get_conn(db_path)
    try:
        db.update_burst_groups(conn, folder_root, assignments)
    finally:
        conn.close()
    return group_id


def scan_folder(
    folder_path: str,
    db_path: str,
    recursive: bool = True,
    progress_cb=None,
) -> dict:
    folder_root = os.path.abspath(folder_path)
    db.init_db(db_path)
    conn = db.get_conn(db_path)

    def emit(stage: str, current: int, total: int) -> None:
        if progress_cb is not None:
            progress_cb(stage, current, total)

    discovered = 0
    emit("scanning", 0, 0)
    try:
        batch = []

        def add_entry(abs_path: str, filename: str, stat_result: os.stat_result) -> None:
            nonlocal discovered
            batch.append(
                (
                    folder_root,
                    abs_path,
                    filename,
                    stat_result.st_size,
                    stat_result.st_mtime,
                )
            )
            discovered += 1
            if discovered % 100 == 0:
                emit("scanning", discovered, 0)
            if len(batch) >= 1000:
                db.upsert_photos(conn, batch)
                batch.clear()

        if recursive:
            for dirpath, _dirnames, filenames in os.walk(folder_root):
                for filename in filenames:
                    if os.path.splitext(filename)[1].lower() not in SUPPORTED_EXTENSIONS:
                        continue
                    abs_path = os.path.abspath(os.path.join(dirpath, filename))
                    try:
                        stat_result = os.stat(abs_path)
                    except OSError:
                        continue
                    add_entry(abs_path, filename, stat_result)
        else:
            try:
                with os.scandir(folder_root) as it:
                    for entry in it:
                        if os.path.splitext(entry.name)[1].lower() not in SUPPORTED_EXTENSIONS:
                            continue
                        try:
                            if not entry.is_file():
                                continue
                            stat_result = entry.stat()
                        except OSError:
                            continue
                        abs_path = os.path.abspath(entry.path)
                        add_entry(abs_path, entry.name, stat_result)
            except OSError:
                pass

        if batch:
            db.upsert_photos(conn, batch)
            batch.clear()
    finally:
        conn.close()

    emit("scanning", discovered, discovered)
    find_exact_duplicates(folder_root, db_path, progress_cb=progress_cb)
    extract_media_meta(folder_root, db_path, progress_cb=progress_cb)
    build_burst_groups(folder_root, db_path)
    conn = db.get_conn(db_path)
    try:
        stats = db.get_stats(conn, folder_root)
    finally:
        conn.close()
    emit("done", discovered, discovered)
    return {"folder_root": folder_root, "stats": stats}
