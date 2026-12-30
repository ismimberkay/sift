const $ = (id) => document.getElementById(id);

const STORAGE_KEY = "sift_last_folder";
const BATCH_SIZE = 60;
const PRELOAD_AHEAD = 15;
const LOW_WATER = 20;
const GRID_PAGE = 60;
const DUP_PAGE = 30;
const BURST_PAGE = 25;
const TRASH_PAGE = 60;

const state = {
  folder: "",
  tab: "sift",
  sort: "date_desc",
  siftMetaOpen: false,
  lbMetaOpen: false,
  stats: { total: 0, pending: 0, keep: 0, skip: 0, trash: 0, trashBytes: 0, duplicates: 0, bursts: 0 },
  queue: [],
  seen: new Set(),
  preloaded: new Set(),
  undo: [],
  fetching: false,
  exhausted: false,
  staleTries: 0,
  siftLoading: false,
  grid: { filter: "all", search: "", searchTimer: null, items: [], offset: 0, hasMore: true, selected: new Set(), anchor: null, loading: false, token: 0 },
  dup: { groups: [], offset: 0, totalGroups: 0, extraCount: 0, wastedBytes: 0, hasMore: false, loading: false, token: 0 },
  burst: { groups: [], total: 0, hasMore: false, index: 0, loading: false, fetchingMore: false, busy: false, undo: [], preloaded: new Set(), token: 0 },
  trash: { items: [], offset: 0, hasMore: false, loading: false, token: 0 },
  lb: { list: [], index: 0, zoom: 1, panX: 0, panY: 0, panning: false, sx: 0, sy: 0, ox: 0, oy: 0, source: "grid", moved: false, deciding: false },
  modalOpen: false,
  update: { version: "1.0.0", checking: false, open: false, data: null },
  toastTimer: null,
  scanTimer: null
};

const STAGE_LABELS = {
  scanning: "Scanning files",
  quick_hash: "Quick hashing",
  sha256: "Verifying duplicates",
  burst_hash: "Analyzing bursts",
  done: "Finishing up"
};

function esc(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtReclaim(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function baseName(p) {
  const parts = String(p || "").split(/[\\/]/);
  return parts[parts.length - 1] || "";
}

function pick(obj, keys) {
  if (!obj || typeof obj !== "object") return undefined;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  return undefined;
}

function pickNum(obj, keys) {
  const v = pick(obj, keys);
  const n = typeof v === "string" ? parseFloat(v) : v;
  return typeof n === "number" && isFinite(n) ? n : 0;
}

function normalizePhoto(raw) {
  if (!raw) return null;
  const path = pick(raw, ["path", "file_path", "filepath", "full_path", "file"]) || "";
  const takenRaw = pick(raw, ["taken_at", "takenAt", "mtime"]);
  const takenNum = typeof takenRaw === "string" ? parseFloat(takenRaw) : takenRaw;
  return {
    id: pick(raw, ["id", "photo_id", "photoId"]),
    path,
    name: pick(raw, ["filename", "name", "file_name", "basename"]) || baseName(path),
    size: pickNum(raw, ["size", "size_bytes", "filesize", "file_size", "bytes", "file_bytes"]),
    status: pick(raw, ["status", "state"]) || "pending",
    sha: pick(raw, ["sha256", "hash", "sha", "checksum"]) || "",
    width: pickNum(raw, ["width"]),
    height: pickNum(raw, ["height"]),
    takenAt: typeof takenNum === "number" && isFinite(takenNum) && takenNum > 0 ? takenNum : null
  };
}

function normalizeStats(raw) {
  const r = raw && (raw.stats || raw) || {};
  const scopes = [r, r.counts, r.by_status, r.status_counts, r.summary].filter((x) => x && typeof x === "object");
  const find = (keys) => {
    for (const s of scopes) {
      const v = pickNum(s, keys);
      if (v) return v;
    }
    return 0;
  };
  const dupRaw = pick(r, ["duplicate_groups_count", "duplicate_groups", "duplicates_count", "dup_groups", "duplicate_count"]);
  const duplicates = Array.isArray(dupRaw) ? dupRaw.length : Number(dupRaw) || 0;
  const burstRaw = pick(r, ["burst_groups_count", "burst_groups", "bursts_count", "bursts"]);
  const bursts = Array.isArray(burstRaw) ? burstRaw.length : Number(burstRaw) || 0;
  const trash = find(["trash", "trashed", "trash_count"]);
  return {
    total: find(["total", "total_count", "total_photos", "count", "photos", "all"]),
    pending: find(["pending", "pending_count", "unreviewed"]),
    keep: find(["keep", "kept", "keep_count", "kept_count"]),
    skip: find(["skip", "skipped", "skip_count", "skipped_count"]),
    trash,
    trashBytes: pickNum(r, ["trash_bytes", "trash_size", "trash_size_bytes", "trash_total_bytes", "trash_bytes_total", "reclaimable_bytes", "reclaimable", "trashSize"]) || find(["trash_bytes", "trash_size", "trash_size_bytes"]),
    duplicates,
    bursts
  };
}

function normalizeGroup(raw) {
  const items = pick(raw, ["items", "photos", "duplicates", "files", "members", "entries"]) || [];
  return {
    sha: pick(raw, ["sha256", "hash", "sha", "checksum"]) || "",
    wastedBytes: pickNum(raw, ["wasted_bytes", "duplicate_bytes", "extra_bytes", "reclaimable_bytes"]),
    items: (Array.isArray(items) ? items : []).map(normalizePhoto).filter((p) => p && p.id != null)
  };
}

function normalizeBurstGroup(raw) {
  const items = pick(raw, ["items", "photos", "members", "entries"]) || [];
  return {
    groupId: pickNum(raw, ["group_id", "groupId", "burst_group", "id"]),
    items: (Array.isArray(items) ? items : []).map(normalizePhoto).filter((p) => p && p.id != null)
  };
}

function fmtDate(ts) {
  const n = Number(ts);
  if (!n || !isFinite(n)) return "Unknown";
  const d = new Date(n * 1000);
  if (isNaN(d.getTime())) return "Unknown";
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

async function api(path, options) {
  const res = await fetch(path, options);
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const data = await res.json();
      if (data && data.detail) message = typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail);
    } catch (err) {}
    throw new Error(message);
  }
  return res.json();
}

function postJSON(path, body) {
  return api(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
}

function toast(message, kind) {
  const el = $("toast");
  el.textContent = message;
  el.className = `toast show${kind ? " " + kind : ""}`;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    el.className = "toast";
  }, 2600);
}

function imgUrl(id, size) {
  return `/api/image/${encodeURIComponent(id)}?size=${size}`;
}

function setStats(raw) {
  state.stats = normalizeStats(raw);
  renderHeaderCounts();
}

function renderHeaderCounts() {
  const s = state.stats;
  $("badgeSift").textContent = s.pending;
  $("badgeBursts").textContent = s.bursts;
  $("badgeDuplicates").textContent = s.duplicates;
  $("badgeGrid").textContent = s.total;
  $("badgeTrash").textContent = s.trash > 0 ? `${s.trash} · ${fmtReclaim(s.trashBytes)}` : "0";
  $("trashCount").textContent = s.trash;
  $("trashSize").textContent = fmtReclaim(s.trashBytes);
  $("trashDuplicatesBtn").disabled = (state.dup.totalGroups || state.dup.groups.length) === 0;
}

async function refreshStats() {
  if (!state.folder) {
    setStats({});
    return null;
  }
  try {
    const raw = await api(`/api/stats?folder=${encodeURIComponent(state.folder)}`);
    setStats(raw);
    return state.stats;
  } catch (err) {
    toast(`Stats failed: ${err.message}`, "error");
    return null;
  }
}

async function decide(ids, status) {
  const list = (Array.isArray(ids) ? ids : [ids]).filter((id) => id != null);
  if (!list.length || !state.folder) return null;
  const raw = await postJSON("/api/decision", { folder_root: state.folder, photo_ids: list, status });
  setStats(raw);
  return raw;
}

function switchTab(tab) {
  state.tab = tab;
  document.querySelectorAll(".tab").forEach((btn) => btn.classList.toggle("active", btn.dataset.tab === tab));
  document.querySelectorAll(".tab-panel").forEach((panel) => panel.classList.toggle("active", panel.dataset.panel === tab));
  syncDock();
  if (!state.folder) return;
  if (tab === "sift") enterSift();
  if (tab === "bursts") loadBursts();
  if (tab === "duplicates") loadDuplicates(true);
  if (tab === "grid") loadGrid(true);
  if (tab === "trash") loadTrash(true);
}

function syncDock() {
  $("siftDock").hidden = state.tab !== "sift";
  $("burstDock").hidden = state.tab !== "bursts";
  const hasSelection = state.grid.selected.size > 0;
  $("selectBar").hidden = !(state.tab === "grid" && hasSelection);
}

function setScanBusy(busy) {
  $("scanBtn").disabled = busy;
  $("scanBtn").textContent = busy ? "Scanning…" : "Scan";
}

function renderProgress(status) {
  const pill = $("scanProgress");
  const stage = status && status.stage ? status.stage : "scanning";
  const total = Number(status && status.total) || 0;
  const current = Number(status && status.current) || 0;
  pill.hidden = false;
  $("scanStage").textContent = STAGE_LABELS[stage] || "Scanning";
  $("scanCount").textContent = `${current} / ${total}`;
  const bar = $("scanBar");
  if (total > 0) {
    bar.classList.remove("indeterminate");
    bar.style.width = `${Math.max(0, Math.min(100, (current / total) * 100))}%`;
  } else {
    bar.classList.add("indeterminate");
    bar.style.width = "";
  }
}

function hideProgress() {
  clearTimeout(state.scanTimer);
  state.scanTimer = null;
  $("scanProgress").hidden = true;
  const bar = $("scanBar");
  bar.classList.remove("indeterminate");
  bar.style.width = "0%";
}

function pollScanStatus() {
  return new Promise((resolve) => {
    const tick = async () => {
      try {
        const status = await api("/api/scan/status");
        renderProgress(status);
        if (status && status.running) {
          state.scanTimer = setTimeout(tick, 500);
          return;
        }
        resolve(status || { running: false });
      } catch (err) {
        resolve({ running: false, error: err.message });
      }
    };
    tick();
  });
}

async function finishScan(status) {
  hideProgress();
  setScanBusy(false);
  await refreshStats();
  await reloadActiveTab();
  if (status && status.error) {
    toast(`Scan failed: ${status.error}`, "error");
    return;
  }
  const stats = normalizeStats(status && status.stats ? status.stats : {});
  toast(stats.total > 0 ? `Scan complete · ${stats.total} photos indexed` : "Scan complete", "success");
}

async function scanFolder(folder) {
  const value = String(folder || "").trim().replace(/^"|"$/g, "");
  if (!value) {
    toast("Paste a folder path first", "error");
    $("folderInput").focus();
    return;
  }
  setScanBusy(true);
  try {
    const result = await postJSON("/api/scan", { folder_path: value, recursive: true });
    const resolved = (result && result.folder_root) || value;
    state.folder = resolved;
    localStorage.setItem(STORAGE_KEY, resolved);
    $("folderInput").value = resolved;
    closeLightbox();
    resetSift();
    resetBurst();
    state.grid.selected.clear();
    state.grid.anchor = null;
    state.grid.items = [];
    state.grid.offset = 0;
    state.grid.hasMore = true;
    state.dup.groups = [];
    state.dup.offset = 0;
    state.dup.totalGroups = 0;
    state.dup.extraCount = 0;
    state.dup.wastedBytes = 0;
    state.dup.hasMore = false;
    state.trash.items = [];
    state.trash.offset = 0;
    state.trash.hasMore = false;
    renderBursts();
    renderProgress({ stage: "scanning", current: 0, total: 0 });
    const status = await pollScanStatus();
    await finishScan(status);
  } catch (err) {
    hideProgress();
    setScanBusy(false);
    toast(`Scan failed: ${err.message}`, "error");
  }
}

async function resumeScanIfRunning() {
  try {
    const status = await api("/api/scan/status");
    if (!status || !status.running) return;
    if (status.folder_root) {
      state.folder = status.folder_root;
      $("folderInput").value = status.folder_root;
    }
    setScanBusy(true);
    renderProgress(status);
    const final = await pollScanStatus();
    await finishScan(final);
  } catch (err) {}
}

async function loadFolder(folder) {
  state.folder = folder;
  $("folderInput").value = folder;
  resetSift();
  resetBurst();
  await refreshStats();
  await reloadActiveTab();
}

async function reloadActiveTab() {
  if (state.tab === "sift") await enterSift();
  if (state.tab === "bursts") await loadBursts();
  if (state.tab === "duplicates") await loadDuplicates(true);
  if (state.tab === "grid") await loadGrid(true);
  if (state.tab === "trash") await loadTrash(true);
}

function preload(photo) {
  if (!photo || photo.id == null || state.preloaded.has(photo.id)) return;
  state.preloaded.add(photo.id);
  const img = new Image();
  img.decoding = "async";
  img.src = imgUrl(photo.id, "preview");
}

function preloadAhead() {
  for (let i = 1; i <= PRELOAD_AHEAD && i < state.queue.length; i++) preload(state.queue[i]);
}

async function fetchSiftBatch() {
  if (!state.folder || state.fetching || state.exhausted) return;
  state.fetching = true;
  let added = 0;
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const offset = state.queue.length;
      const data = await api(`/api/photos?folder=${encodeURIComponent(state.folder)}&status=pending&limit=${BATCH_SIZE}&offset=${offset}&sort=${encodeURIComponent(state.sort)}`);
      const items = (data.items || []).map(normalizePhoto).filter((p) => p && p.id != null);
      if (!items.length) {
        state.exhausted = true;
        break;
      }
      const fresh = items.filter((p) => !state.seen.has(p.id));
      fresh.forEach((p) => {
        state.seen.add(p.id);
        state.queue.push(p);
      });
      added += fresh.length;
      if (items.length < BATCH_SIZE) state.exhausted = true;
      if (fresh.length > 0) break;
      if (state.exhausted) break;
    }
  } catch (err) {
    toast(`Queue failed: ${err.message}`, "error");
  } finally {
    state.fetching = false;
    state.staleTries = added === 0 ? state.staleTries + 1 : 0;
    if (state.staleTries >= 3) state.exhausted = true;
  }
}

function resetSift() {
  state.queue = [];
  state.seen = new Set();
  state.preloaded = new Set();
  state.undo = [];
  state.exhausted = false;
  state.staleTries = 0;
  state.siftLoading = false;
  $("siftImage").removeAttribute("src");
  $("siftImage").classList.remove("loaded");
  $("siftImage").dataset.id = "";
}

async function enterSift() {
  if (!state.folder) {
    renderSift();
    return;
  }
  if (!state.queue.length && state.exhausted && state.stats.pending > 0) {
    state.exhausted = false;
    state.staleTries = 0;
    state.seen.clear();
  }
  state.siftLoading = true;
  renderSift();
  await refillQueue();
  state.siftLoading = false;
  renderSift();
}

async function refillQueue() {
  let guard = 0;
  while (state.queue.length < LOW_WATER && !state.exhausted && guard < 8) {
    guard += 1;
    const before = state.queue.length;
    await fetchSiftBatch();
    if (state.queue.length === before && state.exhausted) break;
  }
  if (state.queue.length === 0 && !state.exhausted && state.stats.pending > 0) {
    await refreshStats();
  }
  preloadAhead();
}

function siftTotal() {
  return Math.max(state.stats.pending, state.queue.length);
}

function renderSift() {
  renderSiftMeta();
  const dock = $("siftDock");
  const hasPhoto = state.queue.length > 0 && !!state.folder;
  dock.querySelectorAll("button").forEach((btn) => {
    if (btn.dataset.action === "undo") btn.disabled = state.undo.length === 0;
    else btn.disabled = !hasPhoto;
  });

  if (!state.folder) {
    $("siftEmpty").hidden = false;
    $("siftEmptyTitle").textContent = "Nothing to sift yet";
    $("siftEmptyText").textContent = "Paste a folder path above and press Scan to start culling.";
    $("siftEmptyAction").hidden = true;
    $("siftFilename").textContent = "No folder loaded";
    $("siftSize").textContent = "—";
    $("siftCounter").textContent = "0 of 0";
    $("siftSpinner").classList.remove("show");
    $("siftImage").classList.remove("loaded");
    return;
  }

  if (!hasPhoto) {
    $("siftEmpty").hidden = false;
    $("siftImage").classList.remove("loaded");
    $("siftSpinner").classList.toggle("show", state.siftLoading || state.fetching);
    $("siftEmptyAction").hidden = true;
    if (state.siftLoading || state.fetching) {
      $("siftEmptyTitle").textContent = "Loading queue…";
      $("siftEmptyText").textContent = "Fetching pending photos from your folder.";
    } else if (state.stats.total === 0) {
      $("siftEmptyTitle").textContent = "No photos indexed";
      $("siftEmptyText").textContent = "This folder has no supported images. Try scanning another folder.";
    } else if (state.stats.pending === 0) {
      $("siftEmptyTitle").textContent = "Queue cleared";
      $("siftEmptyText").textContent = state.stats.trash > 0 ? "Every photo has been sorted. Review your Trash tab next." : "Every photo has been sorted. Nice work.";
      $("siftEmptyAction").hidden = !(state.stats.trash > 0);
    } else {
      $("siftEmptyTitle").textContent = "No pending photos";
      $("siftEmptyText").textContent = "Switch to Grid to review what you have already sorted.";
    }
    $("siftFilename").textContent = "Queue empty";
    $("siftSize").textContent = "—";
    $("siftCounter").textContent = `0 of ${siftTotal()}`;
    return;
  }

  $("siftEmpty").hidden = true;
  const photo = state.queue[0];
  const total = siftTotal();
  const position = Math.max(1, total - state.queue.length + 1);
  $("siftFilename").textContent = photo.name || `Photo #${photo.id}`;
  $("siftFilename").title = photo.path || "";
  $("siftSize").textContent = fmtBytes(photo.size);
  $("siftCounter").textContent = `${position} of ${total} · ${state.queue.length} in queue`;

  const img = $("siftImage");
  const wanted = String(photo.id);
  if (img.dataset.id !== wanted) {
    img.dataset.id = wanted;
    img.classList.remove("loaded");
    img.classList.add("swap");
    $("siftSpinner").classList.add("show");
    img.onload = () => {
      if (img.dataset.id !== wanted) return;
      img.classList.add("loaded");
      img.classList.remove("swap");
      $("siftSpinner").classList.remove("show");
    };
    img.onerror = () => {
      if (img.dataset.id !== wanted) return;
      $("siftSpinner").classList.remove("show");
      img.classList.add("loaded");
    };
    img.src = imgUrl(photo.id, "preview");
    if (img.complete && img.naturalWidth > 0) {
      img.classList.add("loaded");
      img.classList.remove("swap");
      $("siftSpinner").classList.remove("show");
    }
  }
}

function flashStatus(status) {
  const el = $("siftStatus");
  const label = status === "keep" ? "KEEP" : status === "trash" ? "TRASH" : "SKIP";
  el.className = "viewer-status";
  void el.offsetWidth;
  el.textContent = label;
  el.className = `viewer-status ${status} flash`;
  setTimeout(() => {
    if (el.classList.contains("flash")) el.className = "viewer-status";
  }, 600);
}

function pressDock(action) {
  const btn = document.querySelector(`#siftDock .dock-btn[data-action="${action}"]`);
  if (!btn || btn.disabled) return;
  btn.classList.add("pressed");
  setTimeout(() => btn.classList.remove("pressed"), 180);
}

async function siftDecide(status) {
  if (state.tab !== "sift" || state.modalOpen || state.lbOpen || state.queue.length === 0) return;
  if (!state.queue[0] || state.decidingSift) return;
  state.decidingSift = true;
  const photo = state.queue.shift();
  const prevStatus = photo.status || "pending";
  state.undo.push({ photo, prevStatus });
  if (state.undo.length > 200) state.undo.shift();
  state.seen.delete(photo.id);
  renderSift();
  flashStatus(status);
  pressDock(status);
  try {
    await decide(photo.id, status);
    if (status === "trash") state.trash.items = state.trash.items.filter((p) => p.id !== photo.id);
    if (state.grid.items.length) {
      const local = state.grid.items.find((p) => p.id === photo.id);
      if (local) local.status = status;
    }
  } catch (err) {
    state.undo.pop();
    state.queue.unshift(photo);
    state.seen.add(photo.id);
    toast(`Failed: ${err.message}`, "error");
  }
  state.decidingSift = false;
  await refillQueue();
  renderSift();
}

async function siftUndo() {
  if (state.tab !== "sift" || state.modalOpen || state.lbOpen) return;
  const entry = state.undo.pop();
  if (!entry) {
    toast("Nothing to undo");
    return;
  }
  const target = entry.prevStatus && entry.prevStatus !== "pending" ? entry.prevStatus : "pending";
  if (state.queue.some((p) => p.id === entry.photo.id)) return;
  try {
    await decide(entry.photo.id, target);
    entry.photo.status = target;
    state.queue.unshift(entry.photo);
    state.seen.add(entry.photo.id);
    if (target === "pending") state.exhausted = false;
    state.staleTries = 0;
    preload(entry.photo);
    renderSift();
    pressDock("undo");
    preloadAhead();
    toast(`Undone · ${entry.photo.name}`, "success");
  } catch (err) {
    state.undo.push(entry);
    toast(`Undo failed: ${err.message}`, "error");
  }
}

function metaMarkup(photo) {
  if (!photo) return "";
  const dims = photo.width && photo.height ? `${photo.width} × ${photo.height}` : "Unknown";
  return `
    <div class="meta-title">${esc(photo.name || `Photo #${photo.id}`)}</div>
    <dl class="meta-list">
      <div><dt>Dimensions</dt><dd>${esc(dims)}</dd></div>
      <div><dt>Size</dt><dd>${esc(fmtBytes(photo.size))}</dd></div>
      <div><dt>Captured</dt><dd>${esc(fmtDate(photo.takenAt))}</dd></div>
      <div><dt>Path</dt><dd class="meta-path" title="${esc(photo.path || "")}">${esc(photo.path || "—")}</dd></div>
    </dl>`;
}

function renderSiftMeta() {
  const el = $("siftMeta");
  const photo = state.queue.length && state.folder ? state.queue[0] : null;
  if (!state.siftMetaOpen || !photo) {
    el.hidden = true;
    el.innerHTML = "";
    return;
  }
  el.hidden = false;
  el.innerHTML = metaMarkup(photo);
}

function toggleSiftMeta() {
  if (state.tab !== "sift") return;
  state.siftMetaOpen = !state.siftMetaOpen;
  renderSiftMeta();
}

function renderLbMeta() {
  const el = $("lbMeta");
  const photo = state.lbOpen && state.lb.list.length ? state.lb.list[state.lb.index] : null;
  if (!state.lbMetaOpen || !photo) {
    el.hidden = true;
    el.innerHTML = "";
    return;
  }
  el.hidden = false;
  el.innerHTML = metaMarkup(photo);
}

function resetBurst() {
  const b = state.burst;
  b.groups = [];
  b.total = 0;
  b.hasMore = false;
  b.index = 0;
  b.loading = false;
  b.fetchingMore = false;
  b.busy = false;
  b.undo = [];
  b.preloaded = new Set();
  b.token += 1;
}

function currentBurstGroup() {
  const b = state.burst;
  if (!b.groups.length) return null;
  return b.groups[b.index] || null;
}

function preloadBursts() {
  const b = state.burst;
  for (let offset = 1; offset <= 3; offset++) {
    const group = b.groups[b.index + offset];
    if (!group) break;
    group.items.forEach((p) => {
      if (b.preloaded.has(p.id)) return;
      b.preloaded.add(p.id);
      const img = new Image();
      img.decoding = "async";
      img.src = imgUrl(p.id, "preview");
    });
  }
}

async function loadBursts() {
  const b = state.burst;
  if (!state.folder) {
    resetBurst();
    renderBursts();
    return;
  }
  const token = ++b.token;
  b.loading = true;
  b.fetchingMore = false;
  b.busy = false;
  b.index = 0;
  renderBursts();
  try {
    const data = await api(`/api/bursts?folder=${encodeURIComponent(state.folder)}&limit=${BURST_PAGE}&offset=0`);
    if (token !== b.token) return;
    const rawGroups = Array.isArray(data) ? data : (data.groups || []);
    b.groups = rawGroups.map(normalizeBurstGroup).filter((g) => g.items.length > 1);
    b.total = typeof data.total === "number" ? data.total : b.groups.length;
    b.hasMore = Boolean(data.has_more);
    if (b.index >= b.groups.length) b.index = 0;
    preloadBursts();
  } catch (err) {
    if (token !== b.token) return;
    toast(`Bursts failed: ${err.message}`, "error");
  } finally {
    if (token === b.token) {
      b.loading = false;
      renderBursts();
    }
  }
}

async function fetchMoreBursts() {
  const b = state.burst;
  if (!state.folder || !b.hasMore || b.fetchingMore || b.loading) return;
  const token = b.token;
  b.fetchingMore = true;
  try {
    const offset = b.groups.length;
    const data = await api(`/api/bursts?folder=${encodeURIComponent(state.folder)}&limit=${BURST_PAGE}&offset=${offset}`);
    if (token !== b.token) return;
    const rawGroups = Array.isArray(data) ? data : (data.groups || []);
    const existing = new Set(b.groups.map((g) => g.groupId));
    const fresh = rawGroups
      .map(normalizeBurstGroup)
      .filter((g) => g.items.length > 1 && !existing.has(g.groupId));
    b.groups.push(...fresh);
    b.total = typeof data.total === "number" ? data.total : Math.max(b.total, b.groups.length);
    b.hasMore = Boolean(data.has_more) && fresh.length > 0;
    preloadBursts();
    renderBursts();
  } catch (err) {
    if (token === b.token) b.hasMore = false;
  } finally {
    if (token === b.token) b.fetchingMore = false;
  }
}

function burstCardMarkup(p, index) {
  const dims = p.width && p.height ? `${p.width} × ${p.height}` : "—";
  return `
    <article class="burst-card" data-index="${index}" style="animation-delay:${Math.min(index, 8) * 25}ms">
      <div class="burst-thumb">
        <img src="${imgUrl(p.id, "preview")}" alt="${esc(p.name)}" draggable="false" onload="this.classList.add('loaded')" onerror="this.classList.add('loaded')">
        <span class="burst-key">${index + 1}</span>
        <button class="burst-zoom" type="button" data-burst-zoom="${index}" aria-label="Inspect ${esc(p.name)}" title="Inspect">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="6.5"></circle><path d="M20 20l-4.2-4.2M11 8.5v5M8.5 11h5"></path></svg>
        </button>
        <span class="status-dot ${esc(p.status)} burst-status">${esc(statusLabel(p.status))}</span>
      </div>
      <div class="burst-body">
        <div class="burst-name" title="${esc(p.path)}">${esc(p.name)}</div>
        <div class="burst-meta"><span>${esc(fmtBytes(p.size))}</span><span>${esc(dims)}</span></div>
        <button class="btn btn-emerald burst-best" type="button" data-burst-best="${index}">Keep Best <kbd>${index + 1}</kbd></button>
      </div>
    </article>`;
}

function renderBursts() {
  const b = state.burst;
  const grid = $("burstGrid");
  const empty = $("burstEmpty");
  const total = Math.max(b.total, b.groups.length);
  const group = currentBurstGroup();
  const has = !!group;
  $("burstCounter").textContent = `Group ${has ? b.index + 1 : 0} / ${total}`;
  $("burstSummary").textContent = has
    ? `${group.items.length} similar shots · pick the sharpest one to keep`
    : "Scan a folder to find bursts of similar shots.";
  empty.hidden = !(!!state.folder && !has && !b.loading);
  document.querySelectorAll("#burstDock .dock-btn").forEach((btn) => {
    const action = btn.dataset.action;
    if (action === "undo") btn.disabled = b.undo.length === 0 || b.busy;
    else btn.disabled = !has || b.busy;
  });
  if (!has) {
    grid.innerHTML = "";
    syncDock();
    return;
  }
  grid.innerHTML = group.items.map((p, i) => burstCardMarkup(p, i)).join("");
  syncDock();
}

function pushBurstUndo(entry) {
  const b = state.burst;
  b.undo.push(entry);
  if (b.undo.length > 50) b.undo.shift();
}

async function burstApply(group, statusMap) {
  const b = state.burst;
  if (b.busy || !state.folder) return;
  const index = b.index;
  const prev = group.items.map((p) => ({ id: p.id, status: p.status }));
  b.busy = true;
  renderBursts();
  try {
    const byStatus = new Map();
    statusMap.forEach((status, id) => {
      if (!byStatus.has(status)) byStatus.set(status, []);
      byStatus.get(status).push(id);
    });
    let raw = null;
    for (const [status, ids] of byStatus) {
      raw = await postJSON("/api/decision", { folder_root: state.folder, photo_ids: ids, status });
    }
    if (raw) setStats(raw);
    group.items.forEach((p) => {
      if (statusMap.has(p.id)) p.status = statusMap.get(p.id);
    });
    pushBurstUndo({ group, index, prev });
    const pos = b.groups.indexOf(group);
    if (pos >= 0) b.groups.splice(pos, 1);
    b.total = Math.max(b.groups.length, state.stats.bursts);
    if (b.index >= b.groups.length) b.index = 0;
    b.busy = false;
    preloadBursts();
    renderBursts();
    if (b.groups.length <= 5 && b.hasMore) fetchMoreBursts();
  } catch (err) {
    b.busy = false;
    renderBursts();
    toast(`Burst failed: ${err.message}`, "error");
  }
}

function keepBurstBest(itemIndex) {
  const group = currentBurstGroup();
  if (!group || state.burst.busy) return;
  if (!group.items[itemIndex]) return;
  const statusMap = new Map();
  group.items.forEach((p, i) => {
    statusMap.set(p.id, i === itemIndex ? "keep" : "trash");
  });
  burstApply(group, statusMap);
}

function burstBulk(status) {
  const group = currentBurstGroup();
  if (!group || state.burst.busy) return;
  const statusMap = new Map();
  group.items.forEach((p) => statusMap.set(p.id, status));
  burstApply(group, statusMap);
}

async function burstUndo() {
  const b = state.burst;
  if (b.busy || !b.undo.length || !state.folder) return;
  const entry = b.undo.pop();
  b.busy = true;
  renderBursts();
  try {
    const byStatus = new Map();
    entry.prev.forEach((p) => {
      if (!byStatus.has(p.status)) byStatus.set(p.status, []);
      byStatus.get(p.status).push(p.id);
    });
    let raw = null;
    for (const [status, ids] of byStatus) {
      raw = await postJSON("/api/decision", { folder_root: state.folder, photo_ids: ids, status });
    }
    if (raw) setStats(raw);
    entry.prev.forEach((p) => {
      const item = entry.group.items.find((ph) => ph.id === p.id);
      if (item) item.status = p.status;
    });
    if (!b.groups.includes(entry.group)) {
      const at = Math.max(0, Math.min(entry.index, b.groups.length));
      b.groups.splice(at, 0, entry.group);
      b.index = at;
    }
    b.total = Math.max(b.groups.length, state.stats.bursts);
    b.busy = false;
    preloadBursts();
    renderBursts();
    toast("Burst restored", "success");
  } catch (err) {
    b.undo.push(entry);
    b.busy = false;
    renderBursts();
    toast(`Undo failed: ${err.message}`, "error");
  }
}

function inspectBurst() {
  const group = currentBurstGroup();
  if (!group || state.burst.busy) return;
  openLightbox(0, "burst", group.items.map((p) => ({ ...p })));
}

function burstKey(event) {
  const b = state.burst;
  const key = event.key;
  if (key === "z" || key === "Z") {
    event.preventDefault();
    burstUndo();
    return;
  }
  const group = currentBurstGroup();
  if (!group) return;
  const digitMatch = event.code ? /^Digit([1-8])$/.exec(event.code) : null;
  if (digitMatch) {
    event.preventDefault();
    const idx = Number(digitMatch[1]) - 1;
    if (!b.busy && group.items[idx]) keepBurstBest(idx);
    return;
  }
  if (key === "k" || key === "K") {
    event.preventDefault();
    burstBulk("keep");
  } else if (key === "d" || key === "D") {
    event.preventDefault();
    burstBulk("trash");
  } else if (key === "s" || key === "S") {
    event.preventDefault();
    burstBulk("skip");
  } else if (key === " " || event.code === "Space") {
    event.preventDefault();
    inspectBurst();
  }
}

function updateDupLoadMore(loading) {
  const btn = $("dupLoadMore");
  btn.hidden = !state.dup.hasMore || !state.folder;
  btn.disabled = loading;
  btn.textContent = loading ? "Loading…" : "Load More";
}

async function loadDuplicates(reset = true) {
  const d = state.dup;
  if (!state.folder) {
    d.groups = [];
    d.offset = 0;
    d.totalGroups = 0;
    d.extraCount = 0;
    d.wastedBytes = 0;
    d.hasMore = false;
    renderDuplicates();
    return;
  }
  if (d.loading) {
    if (!reset) return;
    d.token += 1;
    d.loading = false;
  }
  if (reset) {
    d.groups = [];
    d.offset = 0;
    d.hasMore = true;
    d.token += 1;
  }
  if (!d.hasMore) return;

  const token = d.token;
  d.loading = true;
  updateDupLoadMore(true);
  try {
    const data = await api(`/api/duplicates?folder=${encodeURIComponent(state.folder)}&limit=${DUP_PAGE}&offset=${d.offset}`);
    if (token !== d.token) return;
    const rawGroups = Array.isArray(data) ? data : (data.groups || []);
    const pageGroups = rawGroups.map(normalizeGroup).filter((g) => g.items.length > 1);
    const startFlatIdx = d.groups.reduce((sum, g) => sum + g.items.length, 0);
    d.groups = reset ? pageGroups : d.groups.concat(pageGroups);
    d.offset += rawGroups.length;
    d.totalGroups = typeof data.total_groups === "number" ? data.total_groups : d.groups.length;
    d.extraCount = typeof data.extra_count === "number"
      ? data.extra_count
      : d.groups.reduce((sum, g) => sum + Math.max(0, g.items.length - 1), 0);
    d.wastedBytes = typeof data.wasted_bytes === "number"
      ? data.wasted_bytes
      : d.groups.reduce((sum, g) => sum + (g.wastedBytes || g.items.slice(1).reduce((s, p) => s + (p.size || 0), 0)), 0);
    d.hasMore = Boolean(data.has_more);
    state.stats.duplicates = d.totalGroups;
    renderHeaderCounts();
    if (reset) renderDuplicates();
    else appendDuplicateCards(pageGroups, startFlatIdx);
  } catch (err) {
    if (token !== d.token) return;
    toast(`Duplicates failed: ${err.message}`, "error");
    if (reset) renderDuplicates();
  } finally {
    if (token === d.token) {
      d.loading = false;
      updateDupLoadMore(false);
    }
  }
}

function dupFlatList() {
  const flat = [];
  state.dup.groups.forEach((g) => g.items.forEach((p) => flat.push({ ...p, _group: g })));
  return flat;
}

function dupGroupMarkup(g, startFlatIdx) {
  let flatIdx = startFlatIdx;
  const cards = g.items.map((p, pi) => {
    const idx = flatIdx++;
    const keepTag = pi === 0 ? `<span class="dup-keep-tag">Keep first</span>` : "";
    return `
      <button class="dup-item${pi === 0 ? " primary" : ""}" type="button" data-dup-flat="${idx}" data-photo-id="${p.id}" title="${esc(p.path)}">
        <span class="dup-thumb-wrap">
          <img src="${imgUrl(p.id, "thumb")}" alt="${esc(p.name)}" loading="lazy" decoding="async" onload="this.classList.add('loaded')">
          ${keepTag}
        </span>
        <span class="dup-path">${esc(p.path)}</span>
        <span class="card-sub"><span>${esc(fmtBytes(p.size))}</span><span class="status-dot ${esc(p.status)}">${esc(p.status)}</span></span>
      </button>`;
  }).join("");
  const wasted = g.wastedBytes || g.items.slice(1).reduce((s, p) => s + (p.size || 0), 0);
  return {
    nextFlatIdx: flatIdx,
    html: `
      <article class="dup-card">
        <div class="dup-head">
          <div class="dup-hash">
            <span class="dup-tag">${g.items.length} copies</span>
            <code title="${esc(g.sha)}">SHA-256 ${esc(shortHash(g.sha))}</code>
          </div>
          <div class="dup-meta"><span>${esc(fmtBytes(wasted))} reclaimable</span></div>
        </div>
        <div class="dup-items">${cards}</div>
      </article>`
  };
}

function renderDuplicates() {
  const list = $("dupList");
  const empty = $("dupEmpty");
  const d = state.dup;
  const groups = d.groups;
  const totalGroups = d.totalGroups || groups.length;
  const extra = d.extraCount || groups.reduce((sum, g) => sum + Math.max(0, g.items.length - 1), 0);
  const bytes = d.wastedBytes || groups.reduce((sum, g) => sum + (g.wastedBytes || g.items.slice(1).reduce((s, p) => s + (p.size || 0), 0)), 0);

  $("trashDuplicatesBtn").disabled = totalGroups === 0 || state.dupBusy;
  $("dupSummary").textContent = totalGroups
    ? `${totalGroups} duplicate ${totalGroups === 1 ? "set" : "sets"} · ${extra} extra ${extra === 1 ? "copy" : "copies"} · ${fmtBytes(bytes)} reclaimable`
    : "Scan a folder to find identical images by SHA-256.";

  if (!groups.length) {
    list.innerHTML = "";
    empty.hidden = !(!d.loading && !!state.folder);
    updateDupLoadMore(d.loading);
    return;
  }
  empty.hidden = true;

  let flatIdx = 0;
  const parts = [];
  for (const g of groups) {
    const res = dupGroupMarkup(g, flatIdx);
    flatIdx = res.nextFlatIdx;
    parts.push(res.html);
  }
  list.innerHTML = parts.join("");
  updateDupLoadMore(d.loading);
}

function appendDuplicateCards(newGroups, startFlatIdx) {
  const list = $("dupList");
  let flatIdx = startFlatIdx;
  const parts = [];
  for (const g of newGroups) {
    const res = dupGroupMarkup(g, flatIdx);
    flatIdx = res.nextFlatIdx;
    parts.push(res.html);
  }
  if (parts.length) {
    list.insertAdjacentHTML("beforeend", parts.join(""));
  }
  $("dupEmpty").hidden = list.children.length > 0;
  updateDupLoadMore(state.dup.loading);
}

function shortHash(sha) {
  const s = String(sha || "");
  if (s.length <= 20) return s || "unknown";
  return `${s.slice(0, 10)}…${s.slice(-6)}`;
}

async function trashAllDuplicates() {
  if (!state.folder || state.dupBusy) return;
  state.dupBusy = true;
  $("trashDuplicatesBtn").disabled = true;
  $("trashDuplicatesBtn").textContent = "Moving…";
  try {
    const result = await postJSON("/api/duplicates/trash-all", { folder_root: state.folder });
    const moved = Number(result && result.moved_count) || 0;
    if (result && result.stats) setStats(result.stats);
    if (!moved) {
      toast("All duplicates are already in Trash");
      return;
    }
    state.undo = [];
    await loadDuplicates(true);
    resetSift();
    toast(`Moved ${moved} duplicates to Trash`, "success");
  } catch (err) {
    toast(`Failed: ${err.message}`, "error");
  } finally {
    state.dupBusy = false;
    $("trashDuplicatesBtn").textContent = "Trash All Duplicates (Keep First)";
    $("trashDuplicatesBtn").disabled = (state.dup.totalGroups || state.dup.groups.length) === 0;
  }
}

function gridTotalFor(filter) {
  const s = state.stats;
  if (filter === "all") return s.total;
  return s[filter] || 0;
}

async function loadGrid(reset) {
  const g = state.grid;
  if (!state.folder) {
    g.items = [];
    g.hasMore = false;
    renderGrid();
    return;
  }
  if (g.loading) {
    if (!reset) return;
    g.token += 1;
    g.loading = false;
  }
  if (reset) {
    g.items = [];
    g.offset = 0;
    g.hasMore = true;
    g.selected.clear();
    g.anchor = null;
    g.token += 1;
    syncDock();
  }
  if (!g.hasMore) return;

  const token = g.token;
  g.loading = true;
  updateLoadMore(true);
  const status = g.filter === "all" ? "all" : g.filter;
  try {
    const data = await api(`/api/photos?folder=${encodeURIComponent(state.folder)}&status=${encodeURIComponent(status)}&limit=${GRID_PAGE}&offset=${g.offset}&sort=${encodeURIComponent(state.sort)}&search=${encodeURIComponent(g.search || "")}`);
    if (token !== g.token) return;
    const items = (data.items || []).map(normalizePhoto).filter((p) => p && p.id != null);
    g.items = reset ? items : g.items.concat(items);
    g.offset = g.items.length;
    const total = gridTotalFor(g.filter);
    g.hasMore = items.length === GRID_PAGE && (g.search ? true : (total === 0 || g.items.length < total));
    if (reset) renderGrid();
    else appendGridCards(items, g.items.length - items.length);
  } catch (err) {
    if (token !== g.token) return;
    toast(`Grid failed: ${err.message}`, "error");
    if (reset) renderGrid();
  } finally {
    if (token === g.token) {
      g.loading = false;
      updateLoadMore(false);
      $("gridEmpty").hidden = !(state.folder && g.items.length === 0);
    }
  }
}

function updateLoadMore(loading) {
  const btn = $("gridLoadMore");
  btn.hidden = !state.grid.hasMore || !state.folder;
  btn.disabled = loading;
  btn.textContent = loading ? "Loading…" : "Load More";
}

function statusLabel(status) {
  return status ? status.charAt(0).toUpperCase() + status.slice(1) : "Pending";
}

function cardMarkup(p, index, selectable) {
  const selected = selectable && state.grid.selected.has(p.id);
  const check = selectable
    ? `<span class="card-check" data-check="1" role="checkbox" aria-checked="${selected}" aria-label="Select ${esc(p.name)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"></path></svg></span>`
    : "";
  return `
    <div class="card${selected ? " selected" : ""}" data-id="${p.id}" data-index="${index}" tabindex="0">
      <div class="card-thumb">
        <img data-src="${imgUrl(p.id, "thumb")}" alt="${esc(p.name)}" loading="lazy" decoding="async" draggable="false">
        ${check}
        <button class="card-zoom" type="button" data-zoom-open="1" aria-label="Inspect ${esc(p.name)}" title="Inspect">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="6.5"></circle><path d="M20 20l-4.2-4.2M11 8.5v5M8.5 11h5"></path></svg>
        </button>
      </div>
      <div class="card-body">
        <div class="card-name" title="${esc(p.path)}">${esc(p.name)}</div>
        <div class="card-sub">
          <span>${esc(fmtBytes(p.size))}</span>
          <span class="status-dot ${esc(p.status)}">${esc(statusLabel(p.status))}</span>
        </div>
      </div>
    </div>`;
}

function hydrateThumbs(root) {
  root.querySelectorAll("img[data-src]").forEach((img) => {
    img.addEventListener("load", () => img.classList.add("loaded"), { once: true });
    img.addEventListener("error", () => img.classList.add("loaded"), { once: true });
    img.src = img.dataset.src;
    img.removeAttribute("data-src");
  });
}

function renderGrid() {
  const g = state.grid;
  const wrap = $("gridWrap");
  $("gridEmpty").hidden = !(state.folder && g.items.length === 0 && !g.loading);
  if (!state.folder) {
    wrap.innerHTML = "";
    updateLoadMore(false);
    syncDock();
    return;
  }
  wrap.innerHTML = g.items.map((p, i) => cardMarkup(p, i, true)).join("");
  hydrateThumbs(wrap);
  updateLoadMore(g.loading);
  syncDock();
}

function appendGridCards(items, startIndex) {
  const wrap = $("gridWrap");
  const frag = document.createElement("div");
  frag.innerHTML = items.map((p, i) => cardMarkup(p, startIndex + i, true)).join("");
  const nodes = Array.from(frag.children);
  nodes.forEach((n) => wrap.appendChild(n));
  hydrateThumbs(wrap);
  $("gridEmpty").hidden = wrap.children.length > 0;
}

function refreshSelectionUI(changedIds) {
  const ids = state.grid.selected;
  if (changedIds && changedIds.length) {
    const wrap = $("gridWrap");
    for (const id of changedIds) {
      const card = wrap.querySelector(`.card[data-id="${id}"]`);
      if (!card) continue;
      const on = ids.has(id);
      card.classList.toggle("selected", on);
      const check = card.querySelector(".card-check");
      if (check) check.setAttribute("aria-checked", String(on));
    }
  } else {
    document.querySelectorAll("#gridWrap .card.selected").forEach((card) => {
      const on = ids.has(Number(card.dataset.id));
      if (!on) {
        card.classList.remove("selected");
        const check = card.querySelector(".card-check");
        if (check) check.setAttribute("aria-checked", "false");
      }
    });
  }
  $("selectCount").textContent = `${ids.size} selected`;
  syncDock();
}

function onGridClick(event) {
  const card = event.target.closest(".card");
  if (!card) return;
  const index = Number(card.dataset.index);
  const id = Number(card.dataset.id);
  if (event.target.closest("[data-zoom-open]")) {
    openLightbox(index, "grid");
    return;
  }
  const g = state.grid;
  const check = event.target.closest(".card-check");
  const changed = [];

  if (event.shiftKey && g.anchor != null) {
    const from = Math.min(g.anchor, index);
    const to = Math.max(g.anchor, index);
    for (let i = from; i <= to; i++) {
      if (g.items[i]) {
        g.selected.add(g.items[i].id);
        changed.push(g.items[i].id);
      }
    }
  } else {
    if (g.selected.has(id)) g.selected.delete(id);
    else g.selected.add(id);
    changed.push(id);
    g.anchor = index;
  }
  if (check && event.shiftKey) event.preventDefault();
  refreshSelectionUI(changed);
}

function onGridDblClick(event) {
  if (event.target.closest("[data-zoom-open]") || event.target.closest(".card-check")) return;
  const card = event.target.closest(".card");
  if (!card) return;
  openLightbox(Number(card.dataset.index), "grid");
}

async function gridBulk(status) {
  const g = state.grid;
  const ids = Array.from(g.selected);
  if (!ids.length) return;
  try {
    await decide(ids, status);
    const idSet = new Set(ids);
    if (status === "keep") {
      g.items.forEach((p) => {
        if (idSet.has(p.id)) p.status = "keep";
      });
      if (g.filter !== "all" && g.filter !== "keep") {
        g.items = g.items.filter((p) => !idSet.has(p.id));
        g.offset = g.items.length;
      }
    } else {
      g.items.forEach((p) => {
        if (idSet.has(p.id)) p.status = "trash";
      });
      if (g.filter !== "all" && g.filter !== "trash") {
        g.items = g.items.filter((p) => !idSet.has(p.id));
        g.offset = g.items.length;
      }
    }
    state.undo = state.undo.filter((u) => !idSet.has(u.photo.id));
    resetSift();
    const n = ids.length;
    g.selected.clear();
    g.anchor = null;
    renderGrid();
    toast(`${n} ${n === 1 ? "photo" : "photos"} marked ${status}`, "success");
  } catch (err) {
    toast(`Failed: ${err.message}`, "error");
  }
}

function updateTrashLoadMore(loading) {
  const btn = $("trashLoadMore");
  btn.hidden = !state.trash.hasMore || !state.folder;
  btn.disabled = loading;
  btn.textContent = loading ? "Loading…" : "Load More";
}

function trashCardMarkup(p, index) {
  const base = cardMarkup(p, index, false);
  return base.replace(
    '<div class="card-thumb">',
    `<button class="restore-pill" type="button" data-restore="${p.id}" title="Restore to Keep"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5"></path><path d="M4 9h10a6 6 0 010 12h-3"></path></svg>Restore</button><div class="card-thumb">`
  );
}

async function loadTrash(reset = true) {
  const t = state.trash;
  if (!state.folder) {
    t.items = [];
    t.offset = 0;
    t.hasMore = false;
    renderTrash();
    return;
  }
  if (t.loading) {
    if (!reset) return;
    t.token += 1;
    t.loading = false;
  }
  if (reset) {
    t.items = [];
    t.offset = 0;
    t.hasMore = true;
    t.token += 1;
  }
  if (!t.hasMore) return;

  const token = t.token;
  t.loading = true;
  updateTrashLoadMore(true);
  try {
    const reqs = [
      api(`/api/photos?folder=${encodeURIComponent(state.folder)}&status=trash&limit=${TRASH_PAGE}&offset=${t.offset}`)
    ];
    if (reset) reqs.push(refreshStats());
    const [data] = await Promise.all(reqs);
    if (token !== t.token) return;
    const pageItems = (data.items || []).map(normalizePhoto).filter((p) => p && p.id != null);
    const startIndex = t.items.length;
    t.items = reset ? pageItems : t.items.concat(pageItems);
    t.offset = t.items.length;
    t.hasMore = pageItems.length === TRASH_PAGE && (state.stats.trash === 0 || t.items.length < state.stats.trash);
    if (reset) renderTrash();
    else appendTrashCards(pageItems, startIndex);
  } catch (err) {
    if (token !== t.token) return;
    toast(`Trash failed: ${err.message}`, "error");
    if (reset) renderTrash();
  } finally {
    if (token === t.token) {
      t.loading = false;
      updateTrashLoadMore(false);
    }
  }
}

function updateTrashSummary() {
  const items = state.trash.items;
  const count = state.stats.trash > 0 ? state.stats.trash : items.length;
  const bytes = state.stats.trashBytes > 0
    ? state.stats.trashBytes
    : items.reduce((sum, p) => sum + (p.size || 0), 0);
  $("trashCount").textContent = count;
  $("trashSize").textContent = `${fmtReclaim(bytes)} reclaimable`;
  $("emptyTrashBtn").disabled = count === 0;
  $("trashEmpty").hidden = !(count === 0 && !!state.folder);
}

function renderTrash() {
  const wrap = $("trashWrap");
  const items = state.trash.items;
  updateTrashSummary();
  wrap.innerHTML = items.map((p, i) => trashCardMarkup(p, i)).join("");
  hydrateThumbs(wrap);
  updateTrashLoadMore(state.trash.loading);
}

function appendTrashCards(items, startIndex) {
  const wrap = $("trashWrap");
  const frag = document.createElement("div");
  frag.innerHTML = items.map((p, i) => trashCardMarkup(p, startIndex + i)).join("");
  Array.from(frag.children).forEach((n) => wrap.appendChild(n));
  hydrateThumbs(wrap);
  updateTrashSummary();
  updateTrashLoadMore(state.trash.loading);
}

function onTrashClick(event) {
  const restore = event.target.closest("[data-restore]");
  if (restore) {
    event.stopPropagation();
    restoreFromTrash(Number(restore.dataset.restore));
    return;
  }
  const card = event.target.closest(".card");
  if (!card) return;
  const id = Number(card.dataset.id);
  const idx = state.trash.items.findIndex((p) => p.id === id);
  if (idx >= 0) openLightbox(idx, "trash");
}

async function restoreFromTrash(id) {
  const item = state.trash.items.find((p) => p.id === id);
  if (!item) return;
  try {
    await decide(id, "keep");
    item.status = "keep";
    state.trash.items = state.trash.items.filter((p) => p.id !== id);
    state.trash.offset = state.trash.items.length;
    state.lb.list = state.lb.list.filter((p) => p.id !== id);
    const card = $("trashWrap").querySelector(`.card[data-id="${id}"]`);
    if (card) card.remove();
    updateTrashSummary();
    updateTrashLoadMore(state.trash.loading);
    if (state.grid.items.length) {
      const local = state.grid.items.find((p) => p.id === id);
      if (local) local.status = "keep";
    }
    toast(`Restored ${item.name} to Keep`, "success");
    return true;
  } catch (err) {
    toast(`Restore failed: ${err.message}`, "error");
    return false;
  }
}

function openTrashModal() {
  const items = state.trash.items;
  const count = state.stats.trash > 0 ? state.stats.trash : items.length;
  if (!count) return;
  const bytes = state.stats.trashBytes > 0
    ? state.stats.trashBytes
    : items.reduce((sum, p) => sum + (p.size || 0), 0);
  $("modalTitle").textContent = `Move ${count} ${count === 1 ? "item" : "items"} to the Recycle Bin?`;
  $("modalText").textContent = `${fmtReclaim(bytes)} will be freed. You can still recover these files from your system Recycle Bin.`;
  state.modalOpen = true;
  $("confirmModal").hidden = false;
  document.body.classList.add("no-scroll");
  $("modalCancel").focus();
}

function closeTrashModal() {
  state.modalOpen = false;
  $("confirmModal").hidden = true;
  if (!state.lbOpen) document.body.classList.remove("no-scroll");
}

async function confirmEmptyTrash() {
  if (!state.folder) return;
  const confirmBtn = $("modalConfirm");
  const cancelBtn = $("modalCancel");
  confirmBtn.disabled = true;
  cancelBtn.disabled = true;
  confirmBtn.textContent = "Moving…";
  try {
    const result = await postJSON("/api/trash/empty", { folder_root: state.folder });
    const deleted = Number(result.deleted_count) || 0;
    const freed = Number(result.freed_bytes) || 0;
    const errors = Array.isArray(result.errors) ? result.errors : [];
    state.trash.items = [];
    state.trash.offset = 0;
    state.trash.hasMore = false;
    state.undo = [];
    closeTrashModal();
    await refreshStats();
    renderTrash();
    if (errors.length) toast(`Moved ${deleted} items · ${errors.length} failed`, "error");
    else toast(`Moved ${deleted} ${deleted === 1 ? "item" : "items"} to Recycle Bin · ${fmtReclaim(freed)} freed`, "success");
  } catch (err) {
    closeTrashModal();
    toast(`Empty trash failed: ${err.message}`, "error");
  } finally {
    confirmBtn.disabled = false;
    cancelBtn.disabled = false;
    confirmBtn.textContent = "Move to Recycle Bin";
  }
}

function openLightbox(index, source, listOverride) {
  let list = listOverride;
  if (!list) {
    if (source === "grid") list = state.grid.items.slice();
    else if (source === "trash") list = state.trash.items.slice();
    else if (source === "dup") list = dupFlatList();
    else if (source === "sift") list = state.queue.length ? [state.queue[0]] : [];
  }
  if (!list || !list.length) return;
  const safeIndex = Math.max(0, Math.min(index, list.length - 1));
  state.lb = {
    list: list.map((p) => ({ ...p })),
    index: safeIndex,
    source,
    zoom: 1,
    panX: 0,
    panY: 0,
    panning: false,
    sx: 0,
    sy: 0,
    ox: 0,
    oy: 0,
    moved: false,
    deciding: false
  };
  state.lbOpen = true;
  state.lbKey = "";
  state.lbMetaOpen = false;
  $("lbImage").removeAttribute("src");
  $("lbImage").style.transform = "";
  $("lightbox").hidden = false;
  document.body.classList.add("no-scroll");
  renderLightbox();
}

function closeLightbox() {
  if (!state.lbOpen) return;
  state.lbOpen = false;
  state.lb.panning = false;
  $("lightbox").hidden = true;
  $("lbImage").removeAttribute("src");
  $("lbImage").style.transform = "";
  $("lbSpinner").classList.remove("show");
  $("lbMeta").hidden = true;
  $("lbMeta").innerHTML = "";
  if (!state.modalOpen) document.body.classList.remove("no-scroll");
  if (state.tab === "bursts") renderBursts();
}

function renderLightbox() {
  const lb = state.lb;
  if (!lb.list.length) {
    closeLightbox();
    return;
  }
  lb.index = Math.max(0, Math.min(lb.index, lb.list.length - 1));
  const photo = lb.list[lb.index];
  $("lbName").textContent = photo.name || `Photo #${photo.id}`;
  $("lbName").title = photo.path || "";
  $("lbSize").textContent = fmtBytes(photo.size);
  $("lbCounter").textContent = `${lb.index + 1} / ${lb.list.length}`;
  const chip = $("lbStatus");
  chip.className = `pill-chip status-chip ${photo.status}`;
  chip.textContent = statusLabel(photo.status);
  $("lbPrev").disabled = lb.index <= 0;
  $("lbNext").disabled = lb.index >= lb.list.length - 1;
  $("lbRestore").innerHTML = `${lb.source === "trash" ? "Restore" : "Restore / Keep"} <kbd>R</kbd>`;
  document.querySelectorAll("#lbZoom .zoom-pill").forEach((btn) => {
    btn.classList.toggle("active", Number(btn.dataset.zoom) === lb.zoom);
  });
  renderLbMeta();
  loadLightboxImage();
}

function loadLightboxImage() {
  const lb = state.lb;
  const photo = lb.list[lb.index];
  if (!photo) return;
  const img = $("lbImage");
  const size = lb.zoom > 1 ? "full" : "preview";
  const key = `${photo.id}:${size}`;
  applyLbTransform();
  if (state.lbKey === key) return;
  state.lbKey = key;
  $("lbSpinner").classList.add("show");
  img.style.opacity = "0.35";
  img.onload = () => {
    if (state.lbKey !== key) return;
    $("lbSpinner").classList.remove("show");
    img.style.opacity = "1";
  };
  img.onerror = () => {
    if (state.lbKey !== key) return;
    $("lbSpinner").classList.remove("show");
    img.style.opacity = "1";
    toast("Could not load full-resolution image", "error");
  };
  img.src = imgUrl(photo.id, size);
}

function applyLbTransform() {
  const lb = state.lb;
  const img = $("lbImage");
  img.style.transform = `translate(${lb.panX}px, ${lb.panY}px) scale(${lb.zoom})`;
  $("lbStage").classList.toggle("pannable", lb.zoom > 1);
}

function clampPan() {
  const lb = state.lb;
  const stage = $("lbStage");
  const maxX = (stage.clientWidth * (lb.zoom - 1)) / 2;
  const maxY = (stage.clientHeight * (lb.zoom - 1)) / 2;
  lb.panX = Math.max(-maxX, Math.min(maxX, lb.panX));
  lb.panY = Math.max(-maxY, Math.min(maxY, lb.panY));
}

function setLbZoom(zoom) {
  const lb = state.lb;
  const next = zoom === 1 || zoom === 2 || zoom === 3 ? zoom : 1;
  if (lb.zoom === next) return;
  lb.zoom = next;
  lb.panX = 0;
  lb.panY = 0;
  document.querySelectorAll("#lbZoom .zoom-pill").forEach((btn) => {
    btn.classList.toggle("active", Number(btn.dataset.zoom) === next);
  });
  loadLightboxImage();
}

function lbStep(delta) {
  const lb = state.lb;
  if (!state.lbOpen || lb.deciding) return;
  const next = lb.index + delta;
  if (next < 0 || next >= lb.list.length) return;
  lb.index = next;
  lb.panX = 0;
  lb.panY = 0;
  lb.zoom = 1;
  lb.panning = false;
  state.lbKey = "";
  renderLightbox();
}

function applyLocalStatus(id, status) {
  const g = state.grid;
  const gi = g.items.findIndex((p) => p.id === id);
  if (gi >= 0) g.items[gi].status = status;
  state.dup.groups.forEach((grp) => grp.items.forEach((p) => {
    if (p.id === id) p.status = status;
  }));
  state.burst.groups.forEach((grp) => grp.items.forEach((p) => {
    if (p.id === id) p.status = status;
  }));
  state.queue.forEach((p) => {
    if (p.id === id) p.status = status;
  });
  if (status === "trash") {
    state.queue = state.queue.filter((p) => p.id !== id);
    state.undo = state.undo.filter((u) => u.photo.id !== id);
    if (state.tab === "sift" && state.folder) {
      refillQueue().then(renderSift);
    }
  }
  if (state.tab === "grid" && state.folder && state.lb.source === "grid") {
    const gridCard = $("gridWrap").querySelector(`.card[data-id="${id}"]`);
    if (gridCard) {
      if (g.filter !== "all" && g.filter !== status) {
        gridCard.remove();
        $("gridWrap").querySelectorAll(".card").forEach((c, idx) => { c.dataset.index = String(idx); });
        $("gridEmpty").hidden = $("gridWrap").children.length > 0;
      } else {
        const dot = gridCard.querySelector(".status-dot");
        if (dot) {
          dot.className = `status-dot ${status}`;
          dot.textContent = statusLabel(status);
        }
      }
    }
  }
  if (state.tab === "duplicates" && state.folder) {
    const dupEl = $("dupList").querySelector(`.dup-item[data-photo-id="${id}"] .status-dot`);
    if (dupEl) {
      dupEl.className = `status-dot ${status}`;
      dupEl.textContent = status;
    }
  }
}

async function lbAction(status) {
  const lb = state.lb;
  if (!state.lbOpen || lb.deciding) return;
  const photo = lb.list[lb.index];
  if (!photo) return;

  if (lb.source === "sift") {
    if (status !== "keep" && status !== "trash") return;
    closeLightbox();
    await siftDecide(status);
    return;
  }
  if (status === "trash" && photo.status === "trash") {
    toast("Already in Trash");
    return;
  }
  if (status === "keep" && photo.status === "keep" && lb.source !== "trash") {
    toast("Already marked Keep");
    return;
  }

  lb.deciding = true;
  try {
    await decide(photo.id, status);
    photo.status = status;
    const removeFromList = lb.source === "trash" && status === "keep";
    if (removeFromList) {
      state.trash.items = state.trash.items.filter((p) => p.id !== photo.id);
      state.trash.offset = state.trash.items.length;
      if (state.tab === "trash") {
        const card = $("trashWrap").querySelector(`.card[data-id="${photo.id}"]`);
        if (card) card.remove();
        updateTrashSummary();
        updateTrashLoadMore(state.trash.loading);
      }
    }
    const gridDrops = lb.source === "grid" && state.grid.filter !== "all" && state.grid.filter !== status;
    if (gridDrops) {
      state.grid.items = state.grid.items.filter((p) => p.id !== photo.id);
      state.grid.offset = state.grid.items.length;
    }
    applyLocalStatus(photo.id, status);
    if (removeFromList || gridDrops) {
      lb.list = lb.list.filter((p) => p.id !== photo.id);
      if (!lb.list.length) {
        closeLightbox();
        if (removeFromList) toast("Trash reviewed", "success");
        return;
      }
      lb.index = Math.min(lb.index, lb.list.length - 1);
      lb.zoom = 1;
      lb.panX = 0;
      lb.panY = 0;
      state.lbKey = "";
      renderLightbox();
    } else {
      lb.deciding = false;
      renderLightbox();
    }
    toast(status === "keep" ? "Marked Keep" : "Moved to Trash", "success");
  } catch (err) {
    toast(`Failed: ${err.message}`, "error");
  } finally {
    lb.deciding = false;
  }
}

function inspectCurrent() {
  if (!state.queue.length) return;
  openLightbox(0, "sift", [state.queue[0]]);
}

function lbKey(event) {
  const lb = state.lb;
  const key = event.key;
  if (key === "ArrowLeft") {
    event.preventDefault();
    lbStep(-1);
  } else if (key === "ArrowRight") {
    event.preventDefault();
    lbStep(1);
  } else if (key === "r" || key === "R") {
    event.preventDefault();
    lbAction("keep");
  } else if (key === "d" || key === "D") {
    event.preventDefault();
    lbAction("trash");
  } else if (key === "i" || key === "I" || key === "ArrowUp") {
    event.preventDefault();
    state.lbMetaOpen = !state.lbMetaOpen;
    renderLbMeta();
  } else if (key === "+" || key === "=") {
    event.preventDefault();
    setLbZoom(Math.min(3, lb.zoom + 1));
  } else if (key === "-" || key === "_") {
    event.preventDefault();
    setLbZoom(Math.max(1, lb.zoom - 1));
  } else if (key === "0") {
    event.preventDefault();
    setLbZoom(1);
  }
}

function onKeyDown(event) {
  const target = event.target;
  const typing = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable);
  if (typing) {
    if (event.key === "Escape") target.blur();
    return;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return;

  if (state.modalOpen) {
    if (event.key === "Escape") {
      event.preventDefault();
      closeTrashModal();
    }
    return;
  }
  if (state.lbOpen) {
    if (event.key === "Escape") {
      event.preventDefault();
      closeLightbox();
      return;
    }
    lbKey(event);
    return;
  }
  if (state.update.open && event.key === "Escape") {
    event.preventDefault();
    closeUpdatePopover();
    return;
  }
  if (state.tab === "bursts") {
    burstKey(event);
    return;
  }
  if (state.tab !== "sift") return;

  if (event.key === "i" || event.key === "I" || event.key === "ArrowUp") {
    event.preventDefault();
    toggleSiftMeta();
    return;
  }

  let action = null;
  let status = null;
  if (event.key === "ArrowLeft" || event.key === "d" || event.key === "D") {
    action = "trash";
    status = "trash";
  } else if (event.key === "ArrowRight" || event.key === "k" || event.key === "K") {
    action = "keep";
    status = "keep";
  } else if (event.key === "ArrowDown" || event.key === "s" || event.key === "S") {
    action = "skip";
    status = "skip";
  } else if (event.key === "z" || event.key === "Z") {
    action = "undo";
  } else if (event.key === " " || event.code === "Space") {
    action = "inspect";
  }
  if (!action) return;
  event.preventDefault();
  if (action === "undo") siftUndo();
  else if (action === "inspect") inspectCurrent();
  else siftDecide(status);
}

function bindLightbox() {
  $("lbClose").addEventListener("click", closeLightbox);
  $("lightbox").querySelector("[data-lb-close]").addEventListener("click", closeLightbox);
  $("lbPrev").addEventListener("click", () => lbStep(-1));
  $("lbNext").addEventListener("click", () => lbStep(1));
  $("lbZoom").addEventListener("click", (event) => {
    const btn = event.target.closest(".zoom-pill");
    if (btn) setLbZoom(Number(btn.dataset.zoom));
  });
  $("lbRestore").addEventListener("click", () => lbAction("keep"));
  $("lbTrash").addEventListener("click", () => lbAction("trash"));

  const stage = $("lbStage");
  stage.addEventListener("pointerdown", (event) => {
    const lb = state.lb;
    if (lb.zoom <= 1 || event.button !== 0) return;
    if (event.target.closest(".lb-nav")) return;
    lb.panning = true;
    lb.moved = false;
    lb.sx = event.clientX;
    lb.sy = event.clientY;
    lb.ox = lb.panX;
    lb.oy = lb.panY;
    stage.classList.add("panning");
    try {
      stage.setPointerCapture(event.pointerId);
    } catch (err) {}
  });
  stage.addEventListener("pointermove", (event) => {
    const lb = state.lb;
    if (!lb.panning) return;
    const dx = event.clientX - lb.sx;
    const dy = event.clientY - lb.sy;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) lb.moved = true;
    lb.panX = lb.ox + dx;
    lb.panY = lb.oy + dy;
    clampPan();
    applyLbTransform();
  });
  const endPan = (event) => {
    const lb = state.lb;
    if (!lb.panning) return;
    lb.panning = false;
    stage.classList.remove("panning");
    try {
      stage.releasePointerCapture(event.pointerId);
    } catch (err) {}
  };
  stage.addEventListener("pointerup", endPan);
  stage.addEventListener("pointercancel", endPan);
  stage.addEventListener("wheel", (event) => {
    const lb = state.lb;
    if (lb.zoom <= 1 || !state.lbOpen) return;
    event.preventDefault();
    lb.panX -= event.deltaX;
    lb.panY -= event.deltaY;
    clampPan();
    applyLbTransform();
  }, { passive: false });
  stage.addEventListener("dblclick", (event) => {
    if (event.target.closest(".lb-nav")) return;
    setLbZoom(state.lb.zoom > 1 ? 1 : 2);
  });
}

async function loadAppVersion() {
  try {
    const data = await api("/api/version");
    if (data && typeof data.version === "string" && data.version.trim()) {
      state.update.version = data.version.trim().replace(/^[vV]/, "");
      $("appVersionText").textContent = `v${state.update.version}`;
    }
  } catch (err) {}
}

function closeUpdatePopover() {
  state.update.open = false;
  $("updatePopover").hidden = true;
  $("updateCheckBtn").setAttribute("aria-expanded", "false");
}

function fmtPublishedDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return `Published ${d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}`;
}

function renderUpdatePopover(data) {
  const pop = $("updatePopover");
  const status = (data && data.status) || "error";
  const titles = {
    up_to_date: "Up to date",
    update_available: "Update available",
    no_release: "No release yet",
    error: "Update check failed"
  };
  pop.className = `update-popover glass ${status}`;
  $("updateTitle").textContent = titles[status] || "Updates";
  $("updateMessage").textContent = (data && data.message) || "Unable to check for updates.";
  const metaText = status === "update_available" ? fmtPublishedDate(data && data.publishedAt) : "";
  const metaEl = $("updateMeta");
  metaEl.textContent = metaText;
  metaEl.hidden = !metaText;
  const hasUrl = status === "update_available" && Boolean(data && data.releaseUrl);
  $("updateActions").hidden = !hasUrl;
  $("updateCheckBtn").classList.toggle("has-update", status === "update_available");
  $("updateDot").hidden = status !== "update_available";
  $("updateCheckBtn").title = status === "update_available" && data.latestVersion
    ? `Update available: v${data.latestVersion}`
    : "Check for updates";
  state.update.open = true;
  pop.hidden = false;
  $("updateCheckBtn").setAttribute("aria-expanded", "true");
}

async function checkForUpdates() {
  if (state.update.checking) return;
  const btn = $("updateCheckBtn");
  state.update.checking = true;
  btn.disabled = true;
  btn.classList.add("checking");
  try {
    const data = await api("/api/check-updates");
    state.update.data = data;
    if (data && typeof data.currentVersion === "string" && data.currentVersion.trim()) {
      state.update.version = data.currentVersion.trim().replace(/^[vV]/, "");
      $("appVersionText").textContent = `v${state.update.version}`;
    }
    renderUpdatePopover(data);
  } catch (err) {
    renderUpdatePopover({
      status: "error",
      message: err && err.message ? err.message : "Could not check for updates."
    });
  } finally {
    state.update.checking = false;
    btn.disabled = false;
    btn.classList.remove("checking");
  }
}

async function openUpdateRelease() {
  const url = state.update.data && state.update.data.releaseUrl;
  if (!url) return;
  const btn = $("updateDownloadBtn");
  btn.disabled = true;
  try {
    await postJSON("/api/open-release", { url });
  } catch (err) {
    toast(`Could not open release page: ${err.message}`, "error");
  } finally {
    btn.disabled = false;
  }
}

async function browseFolder() {
  const btn = $("browseBtn");
  if (btn.disabled || $("scanBtn").disabled) return;
  btn.disabled = true;
  try {
    const data = await api("/api/pick-folder");
    const folder = data && data.folder_path ? String(data.folder_path).trim() : "";
    if (!folder) return;
    $("folderInput").value = folder;
    await scanFolder(folder);
  } catch (err) {
    toast(`Browse failed: ${err.message}`, "error");
  } finally {
    btn.disabled = false;
  }
}

function applySort(value) {
  state.sort = value;
  const g = state.grid;
  g.token += 1;
  g.loading = false;
  g.items = [];
  g.offset = 0;
  g.hasMore = true;
  g.selected.clear();
  g.anchor = null;
  resetSift();
  updateLoadMore(false);
  if (!state.folder) return;
  if (state.tab === "sift") enterSift();
  else if (state.tab === "grid") loadGrid(true);
  else renderSift();
}

function bindEvents() {
  $("folderForm").addEventListener("submit", (event) => {
    event.preventDefault();
    scanFolder($("folderInput").value);
  });

  $("browseBtn").addEventListener("click", browseFolder);

  $("updateCheckBtn").addEventListener("click", checkForUpdates);
  $("updateCloseBtn").addEventListener("click", closeUpdatePopover);
  $("updateDownloadBtn").addEventListener("click", openUpdateRelease);
  document.addEventListener("click", (event) => {
    if (!state.update.open) return;
    if (!$("updateWrap").contains(event.target)) closeUpdatePopover();
  });

  $("sortSelect").addEventListener("change", () => {
    applySort($("sortSelect").value);
  });

  $("gridSearch").addEventListener("input", () => {
    clearTimeout(state.grid.searchTimer);
    state.grid.searchTimer = setTimeout(() => {
      const value = $("gridSearch").value.trim();
      if (value === state.grid.search) return;
      state.grid.search = value;
      if (state.tab === "grid" && state.folder) loadGrid(true);
    }, 250);
  });

  $("burstGrid").addEventListener("click", (event) => {
    const best = event.target.closest("[data-burst-best]");
    if (best) {
      keepBurstBest(Number(best.dataset.burstBest));
      return;
    }
    const zoom = event.target.closest("[data-burst-zoom]");
    if (zoom) {
      const group = currentBurstGroup();
      if (group) openLightbox(Number(zoom.dataset.burstZoom), "burst", group.items.map((p) => ({ ...p })));
    }
  });

  $("burstDock").addEventListener("click", (event) => {
    const btn = event.target.closest(".dock-btn");
    if (!btn || btn.disabled) return;
    const action = btn.dataset.action;
    if (action === "keepbest") toast("Press 1-8 to keep the best shot");
    else if (action === "keepall") burstBulk("keep");
    else if (action === "trashall") burstBulk("trash");
    else if (action === "skip") burstBulk("skip");
    else if (action === "undo") burstUndo();
    else if (action === "inspect") inspectBurst();
  });

  $("tabs").addEventListener("click", (event) => {
    const btn = event.target.closest(".tab");
    if (btn) switchTab(btn.dataset.tab);
  });

  $("siftEmptyAction").addEventListener("click", () => switchTab("trash"));

  $("siftDock").addEventListener("click", (event) => {
    const btn = event.target.closest(".dock-btn");
    if (!btn || btn.disabled) return;
    const action = btn.dataset.action;
    if (action === "undo") siftUndo();
    else if (action === "inspect") inspectCurrent();
    else siftDecide(action);
  });

  $("gridFilters").addEventListener("click", (event) => {
    const btn = event.target.closest(".filter");
    if (!btn) return;
    document.querySelectorAll("#gridFilters .filter").forEach((f) => f.classList.toggle("active", f === btn));
    state.grid.filter = btn.dataset.filter;
    loadGrid(true);
  });

  $("gridWrap").addEventListener("click", onGridClick);
  $("gridWrap").addEventListener("dblclick", onGridDblClick);
  $("gridLoadMore").addEventListener("click", () => loadGrid(false));

  $("keepSelectedBtn").addEventListener("click", () => gridBulk("keep"));
  $("trashSelectedBtn").addEventListener("click", () => gridBulk("trash"));
  $("clearSelectedBtn").addEventListener("click", () => {
    state.grid.selected.clear();
    state.grid.anchor = null;
    refreshSelectionUI();
  });

  $("dupList").addEventListener("click", (event) => {
    const item = event.target.closest("[data-dup-flat]");
    if (!item) return;
    openLightbox(Number(item.dataset.dupFlat), "dup");
  });
  $("dupLoadMore").addEventListener("click", () => loadDuplicates(false));
  $("trashDuplicatesBtn").addEventListener("click", trashAllDuplicates);

  $("trashWrap").addEventListener("click", onTrashClick);
  $("trashLoadMore").addEventListener("click", () => loadTrash(false));
  $("emptyTrashBtn").addEventListener("click", openTrashModal);
  $("modalCancel").addEventListener("click", closeTrashModal);
  $("modalConfirm").addEventListener("click", confirmEmptyTrash);
  $("confirmModal").querySelector("[data-modal-close]").addEventListener("click", closeTrashModal);

  bindLightbox();
  document.addEventListener("keydown", onKeyDown);

  window.addEventListener("resize", () => {
    if (!state.lbOpen) return;
    clampPan();
    applyLbTransform();
  });
}

function init() {
  bindEvents();
  renderHeaderCounts();
  renderSift();
  renderBursts();
  renderDuplicates();
  updateLoadMore(false);
  syncDock();
  loadAppVersion();
  const saved = (localStorage.getItem(STORAGE_KEY) || "").trim();
  if (saved) loadFolder(saved);
  resumeScanIfRunning();
}

init();
