import sqlite3
import time


def get_conn(db_path: str) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path, timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 30000")
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.execute("PRAGMA temp_store = MEMORY")
    conn.execute("PRAGMA cache_size = -32000")
    return conn


def init_db(db_path: str) -> None:
    conn = get_conn(db_path)
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS photos (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                folder_root TEXT NOT NULL,
                path TEXT UNIQUE NOT NULL,
                filename TEXT NOT NULL,
                size INTEGER NOT NULL,
                mtime REAL NOT NULL,
                quick_hash TEXT,
                sha256 TEXT,
                status TEXT NOT NULL DEFAULT 'pending',
                decided_at REAL
            )
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_photos_folder_status ON photos (folder_root, status)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_photos_folder_size ON photos (folder_root, size)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_photos_sha256 ON photos (sha256)"
        )
        existing = {row["name"] for row in conn.execute("PRAGMA table_info(photos)").fetchall()}
        for column, column_type in (
            ("taken_at", "REAL"),
            ("width", "INTEGER"),
            ("height", "INTEGER"),
            ("dhash", "TEXT"),
            ("burst_group", "INTEGER"),
        ):
            if column not in existing:
                conn.execute(f"ALTER TABLE photos ADD COLUMN {column} {column_type}")
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_photos_folder_taken_at ON photos (folder_root, taken_at)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_photos_folder_burst_group ON photos (folder_root, burst_group)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_photos_folder_status_size ON photos (folder_root, status, size DESC, id DESC)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_photos_folder_status_taken ON photos (folder_root, status, taken_at DESC, mtime DESC, id DESC)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_photos_folder_status_name ON photos (folder_root, status, filename COLLATE NOCASE, id)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_photos_folder_sha256_active ON photos (folder_root, sha256) WHERE sha256 IS NOT NULL AND status != 'deleted'"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_photos_folder_burst_active ON photos (folder_root, burst_group, status) WHERE burst_group IS NOT NULL AND status != 'deleted'"
        )
        conn.commit()
    finally:
        conn.close()


def upsert_photos(conn, rows: list[tuple]) -> int:
    if not rows:
        return 0
    before = conn.total_changes
    conn.executemany(
        """
        INSERT INTO photos (folder_root, path, filename, size, mtime)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET
            folder_root = excluded.folder_root,
            filename = excluded.filename,
            size = excluded.size,
            mtime = excluded.mtime,
            status = CASE WHEN photos.status = 'deleted' THEN 'pending' ELSE photos.status END,
            quick_hash = CASE WHEN photos.size != excluded.size OR photos.mtime != excluded.mtime THEN NULL ELSE photos.quick_hash END,
            sha256 = CASE WHEN photos.size != excluded.size OR photos.mtime != excluded.mtime THEN NULL ELSE photos.sha256 END,
            dhash = CASE WHEN photos.size != excluded.size OR photos.mtime != excluded.mtime THEN NULL ELSE photos.dhash END,
            taken_at = CASE WHEN photos.size != excluded.size OR photos.mtime != excluded.mtime THEN NULL ELSE photos.taken_at END,
            width = CASE WHEN photos.size != excluded.size OR photos.mtime != excluded.mtime THEN NULL ELSE photos.width END,
            height = CASE WHEN photos.size != excluded.size OR photos.mtime != excluded.mtime THEN NULL ELSE photos.height END,
            burst_group = CASE WHEN photos.size != excluded.size OR photos.mtime != excluded.mtime THEN NULL ELSE photos.burst_group END
        """,
        rows,
    )
    conn.commit()
    return conn.total_changes - before


SORT_ORDER = {
    "date_desc": "COALESCE(taken_at, mtime) DESC, id DESC",
    "date_asc": "COALESCE(taken_at, mtime) ASC, id ASC",
    "size_desc": "size DESC, id DESC",
    "size_asc": "size ASC, id ASC",
    "name_asc": "filename COLLATE NOCASE ASC, id ASC",
}


def get_photos(
    conn,
    folder_root: str,
    status: str = "pending",
    limit: int = 60,
    offset: int = 0,
    sort: str = "date_desc",
    search: str = "",
) -> list[dict]:
    where = ["folder_root = ?"]
    params: list = [folder_root]
    if status == "all":
        where.append("status != 'deleted'")
    else:
        where.append("status = ?")
        params.append(status)
    term = (search or "").strip()
    if term:
        pattern = f"%{term.lower()}%"
        where.append("(LOWER(filename) LIKE ? OR LOWER(path) LIKE ?)")
        params.extend([pattern, pattern])
    order = SORT_ORDER.get(sort, SORT_ORDER["date_desc"])
    rows = conn.execute(
        f"""
        SELECT * FROM photos
        WHERE {' AND '.join(where)}
        ORDER BY {order}
        LIMIT ? OFFSET ?
        """,
        [*params, limit, offset],
    ).fetchall()
    return [dict(row) for row in rows]


def update_media_meta(conn, rows: list[tuple]) -> int:
    if not rows:
        return 0
    cur = conn.executemany(
        "UPDATE photos SET taken_at = ?, width = ?, height = ?, dhash = ? WHERE id = ?",
        rows,
    )
    conn.commit()
    return cur.rowcount


def update_burst_groups(conn, folder_root: str, assignments: list[tuple[int | None, int]]) -> int:
    if not assignments:
        return 0
    cur = conn.executemany(
        "UPDATE photos SET burst_group = ? WHERE folder_root = ? AND id = ?",
        [(group_id, folder_root, photo_id) for group_id, photo_id in assignments],
    )
    conn.commit()
    return cur.rowcount


def get_burst_groups_page(
    conn,
    folder_root: str,
    limit: int | None = None,
    offset: int = 0,
) -> dict:
    total = conn.execute(
        """
        SELECT COUNT(*) FROM (
            SELECT burst_group FROM photos
            WHERE folder_root = ? AND status != 'deleted' AND burst_group IS NOT NULL
            GROUP BY burst_group
            HAVING COUNT(*) >= 2
               AND SUM(CASE WHEN status IN ('pending', 'skip') THEN 1 ELSE 0 END) >= 2
        )
        """,
        (folder_root,),
    ).fetchone()[0]

    sql = """
        SELECT burst_group FROM photos
        WHERE folder_root = ? AND status != 'deleted' AND burst_group IS NOT NULL
        GROUP BY burst_group
        HAVING COUNT(*) >= 2
           AND SUM(CASE WHEN status IN ('pending', 'skip') THEN 1 ELSE 0 END) >= 2
        ORDER BY burst_group ASC
    """
    params: list = [folder_root]
    if limit is not None:
        sql += " LIMIT ? OFFSET ?"
        params.extend([limit, offset])

    group_rows = conn.execute(sql, params).fetchall()
    group_ids = [row["burst_group"] for row in group_rows]
    if not group_ids:
        return {"groups": [], "total": total, "offset": offset, "has_more": False}

    placeholders = ",".join("?" for _ in group_ids)
    item_rows = conn.execute(
        f"""
        SELECT * FROM photos
        WHERE folder_root = ? AND status != 'deleted' AND burst_group IN ({placeholders})
        ORDER BY burst_group ASC, COALESCE(taken_at, mtime) ASC, filename COLLATE NOCASE ASC, id ASC
        """,
        [folder_root, *group_ids],
    ).fetchall()

    grouped: dict[int, list[dict]] = {gid: [] for gid in group_ids}
    for item in item_rows:
        grouped[item["burst_group"]].append(dict(item))

    groups = [{"group_id": gid, "items": grouped[gid]} for gid in group_ids if grouped[gid]]
    has_more = limit is not None and (offset + len(group_ids) < total)
    return {
        "groups": groups,
        "total": total,
        "offset": offset,
        "has_more": has_more,
    }


def get_burst_groups(conn, folder_root: str) -> list[dict]:
    return get_burst_groups_page(conn, folder_root, limit=None, offset=0)["groups"]


def get_photo_by_id(conn, photo_id: int) -> dict | None:
    row = conn.execute("SELECT * FROM photos WHERE id = ?", (photo_id,)).fetchone()
    return dict(row) if row is not None else None


def update_status(
    conn,
    photo_ids: list[int],
    status: str,
    folder_root: str | None = None,
) -> int:
    if not photo_ids:
        return 0
    placeholders = ",".join("?" for _ in photo_ids)
    sql = f"UPDATE photos SET status = ?, decided_at = ? WHERE id IN ({placeholders})"
    params: list = [status, time.time(), *photo_ids]
    if folder_root is not None:
        sql += " AND folder_root = ?"
        params.append(folder_root)
    cur = conn.execute(sql, params)
    conn.commit()
    return cur.rowcount


def get_stats(conn, folder_root: str) -> dict:
    row = conn.execute(
        """
        SELECT
            COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
            COALESCE(SUM(CASE WHEN status = 'keep' THEN 1 ELSE 0 END), 0) AS keep,
            COALESCE(SUM(CASE WHEN status = 'trash' THEN 1 ELSE 0 END), 0) AS trash,
            COALESCE(SUM(CASE WHEN status = 'skip' THEN 1 ELSE 0 END), 0) AS skip,
            COALESCE(SUM(CASE WHEN status = 'trash' THEN size ELSE 0 END), 0) AS trash_bytes
        FROM photos
        WHERE folder_root = ? AND status != 'deleted'
        """,
        (folder_root,),
    ).fetchone()
    dup_row = conn.execute(
        """
        SELECT COUNT(*) AS duplicate_groups_count FROM (
            SELECT sha256 FROM photos
            WHERE folder_root = ? AND status != 'deleted' AND sha256 IS NOT NULL
            GROUP BY sha256
            HAVING COUNT(*) > 1
        )
        """,
        (folder_root,),
    ).fetchone()
    burst_row = conn.execute(
        """
        SELECT COUNT(*) AS burst_groups_count FROM (
            SELECT burst_group FROM photos
            WHERE folder_root = ? AND status != 'deleted' AND burst_group IS NOT NULL
            GROUP BY burst_group
            HAVING COUNT(*) >= 2
               AND SUM(CASE WHEN status IN ('pending', 'skip') THEN 1 ELSE 0 END) >= 2
        )
        """,
        (folder_root,),
    ).fetchone()
    return {
        "total": row["total"],
        "pending": row["pending"],
        "keep": row["keep"],
        "trash": row["trash"],
        "skip": row["skip"],
        "trash_bytes": row["trash_bytes"],
        "duplicate_groups_count": dup_row["duplicate_groups_count"],
        "burst_groups_count": burst_row["burst_groups_count"],
    }


def get_duplicate_groups_page(
    conn,
    folder_root: str,
    limit: int | None = None,
    offset: int = 0,
) -> dict:
    summary = conn.execute(
        """
        SELECT
            COUNT(*) AS total_groups,
            COALESCE(SUM(cnt - 1), 0) AS extra_count,
            COALESCE(SUM(max_size * (cnt - 1)), 0) AS wasted_bytes
        FROM (
            SELECT COUNT(*) AS cnt, MAX(size) AS max_size
            FROM photos
            WHERE folder_root = ? AND status != 'deleted' AND sha256 IS NOT NULL
            GROUP BY sha256
            HAVING COUNT(*) > 1
        )
        """,
        (folder_root,),
    ).fetchone()

    total_groups = summary["total_groups"]
    extra_count = summary["extra_count"]
    wasted_bytes = summary["wasted_bytes"]

    sql = """
        SELECT sha256, MAX(size) AS size, MAX(size) * (COUNT(*) - 1) AS wasted
        FROM photos
        WHERE folder_root = ? AND status != 'deleted' AND sha256 IS NOT NULL
        GROUP BY sha256
        HAVING COUNT(*) > 1
        ORDER BY wasted DESC, sha256 ASC
    """
    params: list = [folder_root]
    if limit is not None:
        sql += " LIMIT ? OFFSET ?"
        params.extend([limit, offset])

    group_rows = conn.execute(sql, params).fetchall()
    hashes = [row["sha256"] for row in group_rows]
    if not hashes:
        return {
            "groups": [],
            "total_groups": total_groups,
            "extra_count": extra_count,
            "wasted_bytes": wasted_bytes,
            "offset": offset,
            "has_more": False,
        }

    placeholders = ",".join("?" for _ in hashes)
    item_rows = conn.execute(
        f"""
        SELECT * FROM photos
        WHERE folder_root = ? AND status != 'deleted' AND sha256 IN ({placeholders})
        ORDER BY id ASC
        """,
        [folder_root, *hashes],
    ).fetchall()

    grouped: dict[str, list[dict]] = {h: [] for h in hashes}
    for item in item_rows:
        grouped[item["sha256"]].append(dict(item))

    groups = [
        {
            "sha256": row["sha256"],
            "size": row["size"],
            "wasted_bytes": row["wasted"],
            "items": grouped[row["sha256"]],
        }
        for row in group_rows
        if grouped[row["sha256"]]
    ]
    has_more = limit is not None and (offset + len(hashes) < total_groups)
    return {
        "groups": groups,
        "total_groups": total_groups,
        "extra_count": extra_count,
        "wasted_bytes": wasted_bytes,
        "offset": offset,
        "has_more": has_more,
    }


def get_duplicate_groups(conn, folder_root: str) -> list[dict]:
    return get_duplicate_groups_page(conn, folder_root, limit=None, offset=0)["groups"]


def trash_all_duplicates(conn, folder_root: str) -> int:
    now = time.time()
    cur = conn.execute(
        """
        UPDATE photos
        SET status = 'trash', decided_at = ?
        WHERE id IN (
            SELECT id FROM (
                SELECT id, status,
                       ROW_NUMBER() OVER (PARTITION BY sha256 ORDER BY id ASC) AS rn
                FROM photos
                WHERE folder_root = ? AND status != 'deleted' AND sha256 IS NOT NULL
            )
            WHERE rn > 1 AND status != 'trash'
        )
        """,
        (now, folder_root),
    )
    conn.commit()
    return cur.rowcount


def mark_deleted(conn, photo_ids: list[int]) -> int:
    if not photo_ids:
        return 0
    placeholders = ",".join("?" for _ in photo_ids)
    cur = conn.execute(
        f"UPDATE photos SET status = 'deleted' WHERE id IN ({placeholders})",
        list(photo_ids),
    )
    conn.commit()
    return cur.rowcount
