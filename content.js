(() => {
  "use strict";

  const LOG_PREFIX = "[RAW-Drive]";
  const CONTROLS_ID = "raw-drive-controls";
  const PREVIEW_BTN_ID = "raw-drive-preview-btn";
  const THUMB_TOGGLE_ID = "raw-drive-thumb-toggle";
  const MODAL_ID = "raw-drive-modal";
  const THUMBS_STORAGE_KEY = "rawViewerDrive.thumbsEnabled";
  const FILMSTRIP_STORAGE_KEY = "rawViewerDrive.filmstripOpen";
  const RAW_ONLY_STORAGE_KEY = "rawViewerDrive.rawOnlyNav";

  const SUPPORTED_EXT_RE = /\.(heic|heif|hif|cr3|cr2|nef|arw|raf|orf|rw2|dng|pef|srw)\b/i;
  const FILE_ID_RE = /^[a-zA-Z0-9_-]{10,}$/;

  function sendRuntimeMessage(payload) {
    if (typeof browser !== "undefined" && browser.runtime?.sendMessage) {
      return browser.runtime.sendMessage(payload);
    }
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(payload, (res) => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message || String(err)));
          else resolve(res);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  const MAX_CONCURRENT_THUMBS = 8;
  const MAX_CONCURRENT_PREFETCH_THUMBS = 4;
  const MAX_CONCURRENT_MODAL_PREFETCH = 2;
  const MAX_THUMB_CACHE = 500;
  const MAX_FULL_CACHE = 8;
  const GRID_THUMB_MAX_PX = 420;
  const VISIBLE_ROOT_MARGIN = "150px 0px";
  const PREFETCH_ROOT_MARGIN = "800px 0px 2000px 0px";
  const IDB_NAME = "rawViewerDriveThumbCache";
  const IDB_STORE = "thumbs";
  const IDB_MAX_RECORDS = 800;

  let heifInstance = null;
  let heifLoadPromise = null;
  let currentTarget = null;
  let lastAutoOpenedFileId = null;
  let idbPromise = null;

  // Lightbox state
  let modalState = null;
  let infoDrawerOpen = false;
  let filmstripOpen = loadFilmstripPref();
  let requestSeq = 0;
  let activeModalReqId = null;

  function abortModalRequest() {
    if (!activeModalReqId) return;
    const reqId = activeModalReqId;
    activeModalReqId = null;
    sendRuntimeMessage({ type: "ABORT_MEDIA", requestIds: [reqId] }).catch(() => {});
  }

  // Thumbnail & navigation toggles (synced with toolbar popup via chrome.storage.local + localStorage fallback)
  let thumbsEnabled = loadThumbsPref();
  let rawOnlyNav = loadRawOnlyPref();

  // Seamless Google Drive native viewer integration state
  const knownDriveItemsById = new Map(); // fileId -> { fileId, resourceKey, filename, isSupported }
  const observedViewerIframes = new WeakSet();
  const observedViewerDocs = new WeakSet();
  let viewerCheckTimer = null;
  let isDispatchingDriveKey = false;
  let dismissedDriveViewerFileId = null;
  let handoffIgnoreFileId = null;
  let handoffIgnoreUntil = 0;
  let lastDriveViewerKey = null;

  // LRU caches
  // thumbCache: fileId -> { thumbUrl, previewUrl, jpegBlob, width, height, formatLabel, byteLength, previewByteLength, exif, jpegHasOrientation, fullJpegRange, rangeSupported, isAlreadyFull, signature }
  const thumbCache = new Map();
  // fullCache: fileId -> { objectUrl, jpegBlob, width, height, formatLabel, byteLength, previewByteLength, exif, decodeMs }
  const fullCache = new Map();
  // Permanent unsupported files (e.g., Canon HDR PQ CR3 without JPEG preview): fileId -> { label, reason }
  const unsupportedFiles = new Map();

  // Viewport-priority & lookahead thumbnail tracking
  const visibleCards = new Map(); // fileId -> { idNode, filename }
  const prefetchCards = new Map(); // fileId -> { idNode, filename }
  const observedNodes = new WeakSet();
  const idbChecking = new Set();
  const idbCheckedMiss = new Set();
  const thumbInFlight = new Set();
  const activeThumbReqIds = new Map(); // fileId -> requestId
  const prefetchInFlight = new Set();
  let activeThumbJobs = 0;
  let thumbReqSeq = 0;
  let idbWritesSincePrune = 0;
  let cacheStatsSyncTimer = null;
  let lastDiagnosticError = null;
  const recentDiagnosticErrors = [];

  function loadThumbsPref() {
    try {
      const saved = window.localStorage.getItem(THUMBS_STORAGE_KEY);
      return saved === null ? true : saved === "1";
    } catch {
      return true;
    }
  }

  function loadFilmstripPref() {
    try {
      const saved = window.localStorage.getItem(FILMSTRIP_STORAGE_KEY);
      return saved === null ? true : saved === "1";
    } catch {
      return true;
    }
  }

  function saveFilmstripPref(open) {
    try {
      window.localStorage.setItem(FILMSTRIP_STORAGE_KEY, open ? "1" : "0");
    } catch {
      // Ignore
    }
  }

  function saveThumbsPref(enabled) {
    try {
      window.localStorage.setItem(THUMBS_STORAGE_KEY, enabled ? "1" : "0");
    } catch {
      // Ignore
    }
    try {
      if (chrome?.storage?.local) {
        chrome.storage.local.set({ thumbsEnabled: enabled });
      }
    } catch {
      // Ignore
    }
  }

  function loadRawOnlyPref() {
    try {
      const saved = window.localStorage.getItem(RAW_ONLY_STORAGE_KEY);
      return saved === "1";
    } catch {
      return false;
    }
  }

  function saveRawOnlyPref(enabled) {
    try {
      window.localStorage.setItem(RAW_ONLY_STORAGE_KEY, enabled ? "1" : "0");
    } catch {
      // Ignore
    }
    try {
      if (chrome?.storage?.local) {
        chrome.storage.local.set({ rawOnlyNav: enabled });
      }
    } catch {
      // Ignore
    }
  }

  // --- Lightweight IndexedDB Persistent Thumbnail Cache (instant reload on page refresh) ---

  function openThumbDb() {
    if (idbPromise) return idbPromise;
    idbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            const store = db.createObjectStore(IDB_STORE, { keyPath: "fileId" });
            store.createIndex("savedAt", "savedAt", { unique: false });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return idbPromise;
  }

  async function idbGetThumb(fileId) {
    const db = await openThumbDb();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, "readonly");
        const req = tx.objectStore(IDB_STORE).get(fileId);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async function idbGetThumbsBatch(fileIds) {
    const db = await openThumbDb();
    if (!db || !fileIds.length) return new Map();
    return new Promise((resolve) => {
      const results = new Map();
      try {
        const tx = db.transaction(IDB_STORE, "readonly");
        const store = tx.objectStore(IDB_STORE);
        for (const fileId of fileIds) {
          const req = store.get(fileId);
          req.onsuccess = () => {
            if (req.result) results.set(fileId, req.result);
          };
        }
        tx.oncomplete = () => resolve(results);
        tx.onerror = () => resolve(results);
        tx.onabort = () => resolve(results);
      } catch {
        resolve(results);
      }
    });
  }

  async function idbPutThumb(record) {
    const db = await openThumbDb();
    if (!db) return;
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      store.put({ ...record, savedAt: Date.now() });

      // Prune periodically (every 25 writes) to avoid lock contention during parallel thumb loads
      idbWritesSincePrune++;
      if (idbWritesSincePrune >= 25) {
        idbWritesSincePrune = 0;
        const countReq = store.count();
        countReq.onsuccess = () => {
          const excess = countReq.result - IDB_MAX_RECORDS;
          if (excess > 0) {
            let removed = 0;
            const curReq = store.index("savedAt").openCursor();
            curReq.onsuccess = () => {
              const cursor = curReq.result;
              if (cursor && removed < excess) {
                cursor.delete();
                removed++;
                cursor.continue();
              }
            };
          }
        };
      }
      scheduleCacheStatsSync();
    } catch {
      // Ignore quota/IDB errors
    }
  }

  async function getIdbCacheStats() {
    const db = await openThumbDb();
    if (!db) return { count: 0, unsupportedCount: 0, bytes: 0, updatedAt: Date.now() };
    return new Promise((resolve) => {
      let count = 0;
      let unsupportedCount = 0;
      let bytes = 0;
      try {
        const tx = db.transaction(IDB_STORE, "readonly");
        const req = tx.objectStore(IDB_STORE).openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          const val = cursor.value;
          if (val?.unsupported) {
            unsupportedCount++;
          } else {
            count++;
            if (val?.jpegBlob && typeof val.jpegBlob.size === "number") {
              bytes += val.jpegBlob.size;
            }
          }
          cursor.continue();
        };
        tx.oncomplete = () => resolve({ count, unsupportedCount, bytes, updatedAt: Date.now() });
        tx.onerror = () => resolve({ count, unsupportedCount, bytes, updatedAt: Date.now() });
        tx.onabort = () => resolve({ count, unsupportedCount, bytes, updatedAt: Date.now() });
      } catch {
        resolve({ count: 0, unsupportedCount: 0, bytes: 0, updatedAt: Date.now() });
      }
    });
  }

  function scheduleCacheStatsSync(delay = 600) {
    if (cacheStatsSyncTimer) return;
    cacheStatsSyncTimer = setTimeout(() => {
      cacheStatsSyncTimer = null;
      getIdbCacheStats()
        .then((stats) => {
          if (chrome?.storage?.local) {
            chrome.storage.local.set({ cacheStats: stats });
          }
        })
        .catch(() => {});
    }, delay);
  }

  function recordDiagnosticError(context, message, target = null) {
    const entry = {
      context,
      message: String(message || "Unknown error").slice(0, 300),
      format: target?.filename ? getExtLabel(target.filename) : null,
      fileIdPrefix: target?.fileId ? `${target.fileId.slice(0, 6)}…` : null,
      at: Date.now()
    };
    lastDiagnosticError = entry;
    recentDiagnosticErrors.unshift(entry);
    if (recentDiagnosticErrors.length > 5) {
      recentDiagnosticErrors.length = 5;
    }
    try {
      if (chrome?.storage?.local) {
        chrome.storage.local.set({
          lastError: entry,
          recentErrors: recentDiagnosticErrors.slice()
        });
      }
    } catch {
      // Ignore
    }
  }

  async function clearAllThumbnailCaches() {
    for (const entry of thumbCache.values()) {
      if (entry?.objectUrl && !isUrlUsedInFullCache(entry.objectUrl)) {
        URL.revokeObjectURL(entry.objectUrl);
      }
    }
    thumbCache.clear();
    unsupportedFiles.clear();
    visibleCards.clear();
    prefetchCards.clear();
    idbCheckedMiss.clear();
    lastDiagnosticError = null;
    recentDiagnosticErrors.length = 0;
    abortAllInFlightThumbs();

    document.querySelectorAll(".raw-drive-thumb-layer").forEach((el) => el.remove());

    const db = await openThumbDb();
    if (db) {
      await new Promise((resolve) => {
        try {
          const tx = db.transaction(IDB_STORE, "readwrite");
          tx.objectStore(IDB_STORE).clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch {
          resolve();
        }
      });
    }

    try {
      if (chrome?.storage?.local) {
        chrome.storage.local.set({
          cacheStats: { count: 0, unsupportedCount: 0, bytes: 0, updatedAt: Date.now() },
          lastError: null,
          recentErrors: []
        });
      }
    } catch {
      // Ignore
    }

    if (thumbsEnabled) {
      scanGridCardsForThumbs();
    }
  }

  function lruGet(map, key) {
    if (!map.has(key)) return null;
    const val = map.get(key);
    map.delete(key);
    map.set(key, val);
    return val;
  }

  function lruSet(map, key, value, maxSize, onEvict) {
    if (map.has(key)) {
      map.delete(key);
    }
    map.set(key, value);
    while (map.size > maxSize) {
      const oldestKey = map.keys().next().value;
      const oldestVal = map.get(oldestKey);
      map.delete(oldestKey);
      if (onEvict) onEvict(oldestVal, oldestKey);
    }
  }

  function getAuthUser() {
    const pathMatch = window.location.pathname.match(/\/u\/(\d+)\//);
    if (pathMatch) return pathMatch[1];
    const params = new URLSearchParams(window.location.search);
    return params.get("authuser");
  }

  function getResourceKey(node = null) {
    if (node && node instanceof Element) {
      const direct =
        node.getAttribute("data-resource-key") ||
        node.closest("[data-resource-key]")?.getAttribute("data-resource-key");
      if (direct) return direct;

      const link = node.querySelector('a[href*="resourcekey="]');
      if (link) {
        try {
          const parsed = new URL(link.getAttribute("href"), window.location.origin);
          const rk = parsed.searchParams.get("resourcekey");
          if (rk) return rk;
        } catch {
          // Ignore malformed link
        }
      }
    }
    try {
      const params = new URLSearchParams(window.location.search);
      return params.get("resourcekey") || null;
    } catch {
      return null;
    }
  }

  function buildOriginalDownloadUrl(fileId, authUser, resourceKey) {
    const encodedId = encodeURIComponent(fileId);
    const authSuffix = authUser !== null && authUser !== undefined && authUser !== ""
      ? `&authuser=${encodeURIComponent(String(authUser))}`
      : "";
    const rkSuffix = resourceKey ? `&resourcekey=${encodeURIComponent(String(resourceKey))}` : "";
    return `https://drive.usercontent.google.com/download?id=${encodedId}&export=download&confirm=t${authSuffix}${rkSuffix}`;
  }

  function extractFilenameFromText(text) {
    if (!text) return null;
    const match = text.match(/([^\n\r/\\:*?"<>|]+\.(?:heic|heif|hif|cr3|cr2|nef|arw|raf|orf|rw2|dng|pef|srw))/i);
    return match ? match[1].trim() : null;
  }

  function extractCleanFilenameFromNode(idHolder) {
    const candidates = [
      idHolder.getAttribute("data-tooltip") || "",
      idHolder.querySelector("[data-tooltip]")?.getAttribute("data-tooltip") || "",
      idHolder.getAttribute("aria-label") || ""
    ];
    for (const raw of candidates) {
      if (!raw || !SUPPORTED_EXT_RE.test(raw)) continue;
      const cleaned = extractFilenameFromText(raw);
      if (cleaned) return cleaned;
    }
    const text = idHolder.textContent || "";
    for (const line of text.split(/\r?\n/)) {
      if (SUPPORTED_EXT_RE.test(line)) {
        const cleaned = extractFilenameFromText(line);
        if (cleaned) return cleaned;
      }
    }
    return extractFilenameFromText(text);
  }

  function getExtLabel(filename) {
    if (!filename) return "RAW";
    const m = filename.match(SUPPORTED_EXT_RE);
    return m ? m[1].toUpperCase() : "RAW";
  }

  function resolveFormatLabel(filename, fallback) {
    if (filename) {
      const m = filename.match(SUPPORTED_EXT_RE);
      if (m) return m[1].toUpperCase();
    }
    return fallback || "RAW";
  }

  function extractTargetFromCard(node) {
    if (!node || !(node instanceof Element)) return null;
    let idHolder = node.hasAttribute("data-id") ? node : node.closest("[data-id]");
    if (!idHolder) {
      const row = node.closest('[role="row"], tr, [role="listitem"]');
      if (row) {
        idHolder = row.hasAttribute("data-id") ? row : row.querySelector("[data-id]");
      }
    }
    if (!idHolder) return null;

    const fileId = idHolder.getAttribute("data-id");
    if (!fileId || !FILE_ID_RE.test(fileId)) return null;

    const labelParts = [
      idHolder.getAttribute("aria-label") || "",
      idHolder.getAttribute("data-tooltip") || "",
      idHolder.textContent || ""
    ].join(" ");

    if (!SUPPORTED_EXT_RE.test(labelParts)) return null;

    return {
      fileId,
      resourceKey: getResourceKey(idHolder),
      source: "drive-item",
      filename: extractCleanFilenameFromNode(idHolder) || "Selected RAW/HEIC file",
      element: idHolder
    };
  }

  function extractFromUrl() {
    const resourceKey = getResourceKey();
    const pathMatch = window.location.pathname.match(/\/file\/d\/([a-zA-Z0-9_-]{10,})/);
    if (pathMatch) {
      return {
        fileId: pathMatch[1],
        resourceKey,
        source: "url-file-preview",
        filename: document.title.replace(/\s*-\s*Google Drive$/i, "").trim() || null
      };
    }

    const params = new URLSearchParams(window.location.search);
    const idParam = params.get("id");
    if (idParam && FILE_ID_RE.test(idParam)) {
      return {
        fileId: idParam,
        resourceKey,
        source: "url-query-id",
        filename: document.title.replace(/\s*-\s*Google Drive$/i, "").trim() || null
      };
    }

    return null;
  }

  function extractFromSelection() {
    const selectedNodes = document.querySelectorAll('[aria-selected="true"]');
    for (const node of selectedNodes) {
      const idHolder = node.hasAttribute("data-id")
        ? node
        : node.closest("[data-id]") || node.querySelector("[data-id]");
      const target = extractTargetFromCard(idHolder);
      if (target) {
        target.source = "drive-selection";
        return target;
      }
    }
    return null;
  }

  function extractFromDriveNativeViewer() {
    const viewerRoot = findDriveNativeViewerRoot();
    if (!viewerRoot) return null;
    const info = extractDriveNativeViewerInfo(viewerRoot);
    if (!info || !info.isSupported || !info.fileId) return null;
    return {
      fileId: info.fileId,
      resourceKey: info.resourceKey,
      source: "drive-native-viewer",
      filename: info.filename || "Selected RAW/HEIC file"
    };
  }

  function detectTarget() {
    return extractFromUrl() || extractFromDriveNativeViewer() || extractFromSelection();
  }

  function collectFolderItems() {
    const seen = new Set();
    const items = [];
    const viewerRoot = findDriveNativeViewerRoot();
    const nodes = document.querySelectorAll("[data-id]");
    for (const node of nodes) {
      if (node.closest(`#${MODAL_ID}`) || (viewerRoot && viewerRoot.contains(node))) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      const target = extractTargetFromCard(node);
      if (!target || seen.has(target.fileId)) continue;
      seen.add(target.fileId);
      const item = {
        fileId: target.fileId,
        resourceKey: target.resourceKey || null,
        filename: target.filename,
        isSupported: true,
        source: "folder-nav"
      };
      items.push(item);
      knownDriveItemsById.set(item.fileId, item);
    }
    return items;
  }

  // --- Seamless Google Drive Native Viewer Integration ---

  function scheduleDriveViewerCheck(delay = 45) {
    if (viewerCheckTimer) clearTimeout(viewerCheckTimer);
    viewerCheckTimer = setTimeout(() => {
      viewerCheckTimer = null;
      checkDriveNativeViewerAutoOpen();
    }, delay);
  }

  function isElementVisible(el, { allowZeroOpacity = false } = {}) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    const view = el.ownerDocument?.defaultView || window;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.getAttribute("aria-hidden") === "true") return false;
      const cs = view.getComputedStyle(cur);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
      if (!allowZeroOpacity && parseFloat(cs.opacity || "1") <= 0.05) return false;
      cur = cur.parentElement;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function attachDriveViewerIframeListeners(iframe) {
    if (!iframe || iframe.nodeType !== 1) return;
    if (!observedViewerIframes.has(iframe)) {
      observedViewerIframes.add(iframe);
      iframe.addEventListener("load", () => {
        attachDriveViewerIframeListeners(iframe);
        scheduleDriveViewerCheck(60);
      });
    }

    let doc = null;
    try {
      doc = iframe.contentDocument;
    } catch {
      return;
    }
    if (!doc || !doc.body || observedViewerDocs.has(doc)) return;
    observedViewerDocs.add(doc);

    try {
      const iframeObserver = new MutationObserver(() => {
        if (!modalState) scheduleDriveViewerCheck(40);
      });
      iframeObserver.observe(doc.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["aria-label", "data-tooltip", "aria-hidden", "style", "class"]
      });

      doc.addEventListener(
        "click",
        () => {
          scheduleDriveViewerCheck(40);
          setTimeout(checkDriveNativeViewerAutoOpen, 220);
        },
        true
      );
      doc.addEventListener(
        "keyup",
        (e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            scheduleDriveViewerCheck(40);
            setTimeout(checkDriveNativeViewerAutoOpen, 220);
          }
        },
        true
      );
    } catch {
      // Ignore transient iframe detach errors
    }
  }

  function isDriveFolderNode(idHolder, visual) {
    if (!idHolder) return true;
    const mime = idHolder.getAttribute("data-mime-type") || "";
    if (mime === "application/vnd.google-apps.folder") return true;
    if (idHolder.closest('[aria-label="Folders"]')) return true;
    if (idHolder.querySelector('a[href*="/drive/folders/"], a[href*="/folders/"]')) return true;
    if (
      idHolder.querySelector(
        '[aria-label="Folder"], [aria-label="Shared folder"], [aria-label="Google Drive Folder"]'
      )
    ) {
      return true;
    }

    const rawLabel = [
      idHolder.getAttribute("aria-label") || "",
      visual?.el?.getAttribute("aria-label") || ""
    ].join(" ");
    if (/\.[a-z0-9]{2,6}\b/i.test(rawLabel)) return false;
    if (/\b(google drive folder|shared folder)\b/i.test(rawLabel)) return true;
    return false;
  }

  function cleanAnyFilenameText(raw) {
    if (!raw) return null;
    const supported = extractFilenameFromText(raw);
    if (supported) return supported;
    const trimmed = String(raw).trim();
    if (!trimmed) return null;
    const extMatch = trimmed.match(/([^\n\r/\\:*?"<>|]+\.[a-z0-9]{2,6})(?=\s|$|[)\].,;])/i);
    if (extMatch) return extMatch[1].trim();
    const firstLine = trimmed
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    return firstLine || null;
  }

  function extractAnyFilenameFromNode(idHolder) {
    if (!idHolder) return null;
    const supported = extractCleanFilenameFromNode(idHolder);
    if (supported) return supported;

    const candidates = [
      idHolder.getAttribute("data-tooltip") || "",
      idHolder.querySelector("[data-tooltip]")?.getAttribute("data-tooltip") || "",
      idHolder.getAttribute("aria-label") || ""
    ];
    for (const raw of candidates) {
      const cleaned = cleanAnyFilenameText(raw);
      if (cleaned) return cleaned;
    }
    return cleanAnyFilenameText(idHolder.textContent || "");
  }

  function collectAllDriveFiles() {
    const seen = new Set();
    const items = [];
    const viewerRoot = findDriveNativeViewerRoot();
    const nodes = document.querySelectorAll("[data-id]");
    for (const node of nodes) {
      if (node.closest(`#${MODAL_ID}`) || (viewerRoot && viewerRoot.contains(node))) continue;
      const fileId = node.getAttribute("data-id");
      if (!fileId || !FILE_ID_RE.test(fileId) || seen.has(fileId)) continue;

      const rect = node.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;

      const labelParts = [
        node.getAttribute("aria-label") || "",
        node.getAttribute("data-tooltip") || "",
        node.textContent || ""
      ].join(" ");
      const isSupported = SUPPORTED_EXT_RE.test(labelParts);
      const visual = resolveVisualTarget(node);

      if (!isSupported) {
        if (!visual) continue;
        if (isDriveFolderNode(node, visual)) continue;
      }

      const filename = isSupported
        ? extractCleanFilenameFromNode(node) || "Selected RAW/HEIC file"
        : extractAnyFilenameFromNode(node) || `File ${fileId.slice(0, 6)}`;

      seen.add(fileId);
      const item = {
        fileId,
        resourceKey: getResourceKey(node) || null,
        filename,
        isSupported,
        source: "folder-nav"
      };
      items.push(item);
      knownDriveItemsById.set(fileId, item);
    }
    return items;
  }

  function findDriveViewerControl(viewerRoot, kind) {
    if (!viewerRoot) return null;
    const win = viewerRoot.ownerDocument?.defaultView || window;
    const vw = win.innerWidth || 1000;
    const vh = win.innerHeight || 700;
    const buttons = viewerRoot.querySelectorAll('[role="button"], button');

    const labelRe =
      kind === "prev"
        ? /^(previous|prev|previous item|previous file|sebelumnya)\b/i
        : kind === "next"
          ? /^(next|next item|next file|berikutnya)\b/i
          : /^(close|back|go back|tutup|kembali)\b/i;

    let geoFallback = null;

    for (const btn of buttons) {
      if (!isElementVisible(btn, { allowZeroOpacity: true })) continue;
      if (btn.disabled || btn.getAttribute("aria-disabled") === "true") continue;

      const rect = btn.getBoundingClientRect();
      if (rect.width < 12 || rect.height < 12) continue;

      const label = [
        btn.getAttribute("aria-label") || "",
        btn.getAttribute("data-tooltip") || "",
        btn.getAttribute("title") || ""
      ]
        .map((s) => s.trim())
        .find(Boolean) || "";

      if (label && labelRe.test(label)) {
        if (kind === "close" && (rect.top > 110 || rect.left > 180)) {
          continue;
        }
        return btn;
      }

      if (!geoFallback && kind === "prev") {
        const centerY = rect.top + rect.height / 2;
        if (
          rect.left <= 110 &&
          rect.width <= 90 &&
          rect.height <= 120 &&
          centerY >= vh * 0.25 &&
          centerY <= vh * 0.78
        ) {
          geoFallback = btn;
        }
      } else if (!geoFallback && kind === "next") {
        const centerY = rect.top + rect.height / 2;
        if (
          rect.right >= vw - 110 &&
          rect.width <= 90 &&
          rect.height <= 120 &&
          centerY >= vh * 0.25 &&
          centerY <= vh * 0.78
        ) {
          geoFallback = btn;
        }
      }
    }
    return geoFallback;
  }

  function findDriveNativeViewerRoot() {
    const vw = window.innerWidth || 1000;
    const vh = window.innerHeight || 700;

    // 1. Modern Google Drive viewer: same-origin fullscreen iframe (/viewer/main)
    const viewerIframes = document.querySelectorAll('iframe[src*="/viewer/main"], iframe[src*="/viewer/"]');
    for (const iframe of viewerIframes) {
      attachDriveViewerIframeListeners(iframe);
      if (!isElementVisible(iframe)) continue;
      const iframeCs = window.getComputedStyle(iframe);
      if (iframeCs.pointerEvents === "none") continue;
      const rect = iframe.getBoundingClientRect();
      if (
        rect.width < vw * 0.7 ||
        rect.height < vh * 0.7 ||
        rect.right <= 0 ||
        rect.bottom <= 0 ||
        rect.left >= vw ||
        rect.top >= vh
      ) {
        continue;
      }

      let doc = null;
      try {
        doc = iframe.contentDocument;
      } catch {
        continue;
      }
      if (!doc || !doc.body) continue;

      const hasViewerContent = Boolean(
        doc.querySelector('[role="heading"], .ndfHFb-c4YZDc, button[aria-label]') ||
        findDriveViewerControl(doc.body, "close") ||
        findDriveViewerControl(doc.body, "next") ||
        findDriveViewerControl(doc.body, "prev")
      );
      if (hasViewerContent) {
        return doc.body;
      }
    }

    // 2. Fallback: inline Drive overlay dialog (older Drive / standalone views)
    const candidates = document.querySelectorAll(
      '.a-b-Sh, .ndfHFb-c4YZDc, [role="dialog"], [aria-modal="true"]'
    );
    let best = null;
    let bestZ = -1;

    for (const el of candidates) {
      if (el.id === MODAL_ID || el.closest(`#${MODAL_ID}`)) continue;
      if (!isElementVisible(el)) continue;

      const rect = el.getBoundingClientRect();
      if (rect.width < vw * 0.7 || rect.height < vh * 0.7) continue;

      // Never treat the main Drive folder workspace as a preview overlay
      if (el.querySelectorAll("[data-id]").length > 6) continue;

      const isKnownViewerClass =
        el.classList.contains("a-b-Sh") ||
        el.classList.contains("ndfHFb-c4YZDc") ||
        Boolean(el.querySelector(".ndfHFb-c4YZDc, .a-b-L, .a-b-va-d, .a-b-k-T"));

      const hasViewerControls = Boolean(
        findDriveViewerControl(el, "close") ||
        findDriveViewerControl(el, "next") ||
        findDriveViewerControl(el, "prev")
      );

      if (!isKnownViewerClass && !hasViewerControls) continue;

      // Prefer the outer viewer container so top-bar filename and Prev/Next arrows stay in scope
      if (best && best.contains(el)) continue;
      if (best && el.contains(best)) {
        best = el;
        const zRaw = parseInt(window.getComputedStyle(el).zIndex, 10);
        bestZ = Number.isFinite(zRaw) ? zRaw : bestZ;
        continue;
      }

      const zRaw = parseInt(window.getComputedStyle(el).zIndex, 10);
      const z = Number.isFinite(zRaw) ? zRaw : 0;
      if (!best || z >= bestZ) {
        best = el;
        bestZ = z;
      }
    }
    return best;
  }

  function clickDriveButton(btn) {
    if (!btn) return false;
    const win = btn.ownerDocument?.defaultView || window;
    try {
      if (btn.tagName === "BUTTON") {
        btn.click();
        return true;
      }
      const opts = { bubbles: true, cancelable: true, view: win, button: 0 };
      const PE = win.PointerEvent || PointerEvent;
      const ME = win.MouseEvent || MouseEvent;
      btn.dispatchEvent(new PE("pointerdown", opts));
      btn.dispatchEvent(new ME("mousedown", opts));
      btn.dispatchEvent(new PE("pointerup", opts));
      btn.dispatchEvent(new ME("mouseup", opts));
      btn.dispatchEvent(new ME("click", opts));
      return true;
    } catch {
      try {
        btn.click();
        return true;
      } catch {
        return false;
      }
    }
  }

  function stepDriveNativeViewer(delta) {
    const viewerRoot = findDriveNativeViewerRoot();
    if (!viewerRoot) return false;
    const btn = findDriveViewerControl(viewerRoot, delta > 0 ? "next" : "prev");
    if (btn && clickDriveButton(btn)) return true;

    const doc = viewerRoot.ownerDocument || document;
    const win = doc.defaultView || window;
    const KE = win.KeyboardEvent || KeyboardEvent;
    const key = delta > 0 ? "ArrowRight" : "ArrowLeft";
    const keyCode = delta > 0 ? 39 : 37;
    isDispatchingDriveKey = true;
    try {
      const target = viewerRoot.contains(doc.activeElement) ? doc.activeElement : viewerRoot;
      if (typeof viewerRoot.focus === "function" && target === viewerRoot) {
        viewerRoot.focus({ preventScroll: true });
      }
      target.dispatchEvent(
        new KE("keydown", {
          key,
          code: key,
          keyCode,
          which: keyCode,
          bubbles: true,
          cancelable: true
        })
      );
      return true;
    } catch {
      return false;
    } finally {
      isDispatchingDriveKey = false;
    }
  }

  function closeDriveNativeViewer() {
    const viewerRoot = findDriveNativeViewerRoot();
    if (!viewerRoot) return false;
    const closeBtn = findDriveViewerControl(viewerRoot, "close");
    if (closeBtn && clickDriveButton(closeBtn)) return true;

    const doc = viewerRoot.ownerDocument || document;
    const win = doc.defaultView || window;
    const KE = win.KeyboardEvent || KeyboardEvent;
    isDispatchingDriveKey = true;
    try {
      const target = viewerRoot.contains(doc.activeElement) ? doc.activeElement : viewerRoot;
      target.dispatchEvent(
        new KE("keydown", {
          key: "Escape",
          code: "Escape",
          keyCode: 27,
          which: 27,
          bubbles: true,
          cancelable: true
        })
      );
      return true;
    } catch {
      return false;
    } finally {
      isDispatchingDriveKey = false;
    }
  }

  function openDriveCardInNativeViewer(fileId) {
    if (!fileId) return false;
    let cardNode = null;
    try {
      cardNode = document.querySelector(`[data-id="${CSS.escape(fileId)}"]`);
    } catch {
      cardNode = null;
    }
    if (!cardNode || !cardNode.isConnected) return false;

    const visual = resolveVisualTarget(cardNode);
    const scrollTarget = visual?.el || cardNode;
    try {
      scrollTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
    } catch {
      // Ignore
    }

    let dispatchTarget = cardNode;
    const tooltipChild = cardNode.querySelector("[data-tooltip]");
    if (
      tooltipChild &&
      !tooltipChild.matches('[role="button"], button, a') &&
      !tooltipChild.closest('[role="button"], button, a')
    ) {
      dispatchTarget = tooltipChild;
    }

    const rect = dispatchTarget.getBoundingClientRect();
    const clientX = Math.round(rect.left + Math.min(Math.max(rect.width / 2, 8), 48));
    const clientY = Math.round(rect.top + Math.min(Math.max(rect.height / 2, 8), 28));
    const baseOpts = { bubbles: true, cancelable: true, view: window, button: 0, clientX, clientY };
    try {
      dispatchTarget.dispatchEvent(new MouseEvent("mousedown", { ...baseOpts, detail: 1 }));
      dispatchTarget.dispatchEvent(new MouseEvent("mouseup", { ...baseOpts, detail: 1 }));
      dispatchTarget.dispatchEvent(new MouseEvent("click", { ...baseOpts, detail: 1 }));
      dispatchTarget.dispatchEvent(new MouseEvent("mousedown", { ...baseOpts, detail: 2 }));
      dispatchTarget.dispatchEvent(new MouseEvent("mouseup", { ...baseOpts, detail: 2 }));
      dispatchTarget.dispatchEvent(new MouseEvent("click", { ...baseOpts, detail: 2 }));
      dispatchTarget.dispatchEvent(new MouseEvent("dblclick", { ...baseOpts, detail: 2 }));
      return true;
    } catch {
      return false;
    }
  }

  function normalizeDriveViewerLabel(raw) {
    if (!raw) return null;
    const cleaned = String(raw)
      .replace(/^(?:displaying|showing|menampilkan|menunjukkan)\s+/i, "")
      .replace(/^(?:rename|ganti nama)\s+/i, "")
      .replace(/\s*[-–—]\s*google drive$/i, "")
      .trim();
    if (!cleaned) return null;
    if (
      /^(google drive|preview|viewer\.?|pelihat\.?|penampil\.?|dialog|close|back|previous|next|download|print|open with|more actions|zoom in|zoom out|no preview available|couldn't preview file|tidak ada pratinjau)$/i.test(
        cleaned
      )
    ) {
      return null;
    }
    return cleaned;
  }

  function extractDriveViewerFilename(viewerRoot) {
    if (!viewerRoot) return null;

    // 1. Known Drive viewer header/title elements in the top bar
    const headerSelectors =
      '.a-b-k-T, .ndfHFb-c4YZDc-Wrql6b-V1ur5d, [role="heading"], h1, h2';
    const headerNodes = viewerRoot.querySelectorAll(headerSelectors);
    let fallbackName = null;
    for (const el of headerNodes) {
      if (!isElementVisible(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.top < -4 || rect.top > 110 || rect.height > 72) continue;
      const raw = el.getAttribute("data-tooltip") || el.textContent || "";
      const norm = normalizeDriveViewerLabel(raw);
      if (!norm) continue;
      if (SUPPORTED_EXT_RE.test(norm)) {
        return extractFilenameFromText(norm) || norm;
      }
      if (!fallbackName) fallbackName = norm;
    }

    // 2. Dialog / document aria-label (Google Drive sets "Displaying <filename>")
    const ariaCandidates = [
      viewerRoot,
      ...viewerRoot.querySelectorAll('[role="dialog"], [role="document"], [role="main"]')
    ];
    for (const el of ariaCandidates) {
      if (!isElementVisible(el)) continue;
      const norm = normalizeDriveViewerLabel(el.getAttribute("aria-label") || "");
      if (!norm) continue;
      if (SUPPORTED_EXT_RE.test(norm)) {
        return extractFilenameFromText(norm) || norm;
      }
      if (!fallbackName) fallbackName = norm;
    }

    // 3. Top-bar non-button elements with tooltip or file-extension text
    const topBarNodes = viewerRoot.querySelectorAll("[data-tooltip], div, span");
    for (const el of topBarNodes) {
      if (el.childElementCount > 1) continue;
      if (!isElementVisible(el)) continue;
      if (el.matches('[role="button"], button') || el.closest('[role="button"], button')) continue;
      const rect = el.getBoundingClientRect();
      if (rect.top < -4 || rect.top > 96 || rect.height < 10 || rect.height > 60 || rect.width < 16) {
        continue;
      }
      const raw = el.getAttribute("data-tooltip") || el.textContent || "";
      const norm = normalizeDriveViewerLabel(raw);
      if (!norm) continue;
      if (SUPPORTED_EXT_RE.test(norm)) {
        return extractFilenameFromText(norm) || norm;
      }
      if (!fallbackName && /\.[a-z0-9]{2,6}\b/i.test(norm)) {
        fallbackName = norm;
      }
    }

    return fallbackName;
  }

  function extractFileIdFromViewerDom(viewerRoot) {
    if (!viewerRoot) return null;
    const fromUrl = extractFromUrl();
    if (fromUrl?.fileId) return fromUrl.fileId;

    const idNodes = viewerRoot.querySelectorAll("[data-id]");
    for (const n of idNodes) {
      if (!isElementVisible(n)) continue;
      const id = n.getAttribute("data-id");
      if (id && FILE_ID_RE.test(id)) return id;
    }

    const links = viewerRoot.querySelectorAll('a[href*="/file/d/"], a[href*="id="], img[src*="/d/"]');
    for (const el of links) {
      if (!isElementVisible(el)) continue;
      const urlStr = el.getAttribute("href") || el.getAttribute("src") || "";
      const m =
        urlStr.match(/\/(?:file\/)?d\/([a-zA-Z0-9_-]{10,})/) ||
        urlStr.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
      if (m && FILE_ID_RE.test(m[1])) return m[1];
    }
    return null;
  }

  function matchDriveItemByFilename(filename, allItems) {
    if (!filename) return null;
    const targetLower = filename.trim().toLowerCase();
    const candidates = [];

    const seen = new Set();
    const pool = [...allItems, ...knownDriveItemsById.values()];
    for (const item of pool) {
      if (!item || !item.fileId || seen.has(item.fileId)) continue;
      seen.add(item.fileId);
      const nameLower = (item.filename || "").trim().toLowerCase();
      if (!nameLower) continue;
      if (nameLower === targetLower) {
        candidates.push({ item, exact: true });
      } else if (
        targetLower.length >= 6 &&
        (nameLower.startsWith(targetLower.replace(/…|\.\.\.$/, "")) ||
          targetLower.startsWith(nameLower))
      ) {
        candidates.push({ item, exact: false });
      }
    }

    if (!candidates.length) return null;
    const exactMatches = candidates.filter((c) => c.exact).map((c) => c.item);
    const bestPool = exactMatches.length ? exactMatches : candidates.map((c) => c.item);
    if (bestPool.length === 1) return bestPool[0];

    // Disambiguate duplicate filenames using Drive's selected card in the underlying folder
    for (const item of bestPool) {
      try {
        const card = document.querySelector(`[data-id="${CSS.escape(item.fileId)}"]`);
        if (
          card &&
          (card.getAttribute("aria-selected") === "true" ||
            card.closest('[aria-selected="true"]') ||
            card.querySelector('[aria-selected="true"]'))
        ) {
          return item;
        }
      } catch {
        // Ignore
      }
    }
    return bestPool[0];
  }

  function extractDriveNativeViewerInfo(viewerRoot) {
    if (!viewerRoot) return null;
    const viewerFilename = extractDriveViewerFilename(viewerRoot);
    const allItems = collectAllDriveFiles();
    let matchedItem = null;
    let fileId = null;

    // 1. Match displayed filename first (Drive's viewer iframe caches adjacent JPG thumbnails in DOM,
    //    so never let a cached neighbor's <img> ID override the actual displayed filename!)
    if (viewerFilename) {
      const byName = matchDriveItemByFilename(viewerFilename, allItems);
      if (byName) {
        matchedItem = byName;
        fileId = byName.fileId;
      }
    }

    // 2. Fallback to URL file ID (safe for standalone /file/d/<id> views) or viewer DOM ID when name matches/missing
    if (!fileId) {
      const fromUrl = extractFromUrl();
      if (fromUrl?.fileId) {
        fileId = fromUrl.fileId;
        matchedItem =
          allItems.find((it) => it.fileId === fileId) || knownDriveItemsById.get(fileId) || null;
      } else if (!viewerFilename) {
        const domId = extractFileIdFromViewerDom(viewerRoot);
        if (domId) {
          fileId = domId;
          matchedItem =
            allItems.find((it) => it.fileId === domId) || knownDriveItemsById.get(domId) || null;
        }
      }
    }

    const viewerText = viewerRoot.textContent || "";
    const showsNoPreview =
      /no preview available|couldn't preview file|problem with the preview|tidak ada pratinjau/i.test(
        viewerText
      );

    if (!viewerFilename && !matchedItem && showsNoPreview) {
      const selected = extractFromSelection();
      if (selected) {
        matchedItem = {
          fileId: selected.fileId,
          resourceKey: selected.resourceKey || null,
          filename: selected.filename,
          isSupported: true
        };
        fileId = selected.fileId;
      }
    }

    const effectiveName = viewerFilename || matchedItem?.filename || null;
    const isSupported = viewerFilename
      ? SUPPORTED_EXT_RE.test(viewerFilename)
      : Boolean(matchedItem?.isSupported);

    return {
      viewerRoot,
      filename: effectiveName,
      fileId: fileId || matchedItem?.fileId || null,
      resourceKey: matchedItem?.resourceKey || getResourceKey() || null,
      isSupported
    };
  }

  function checkDriveNativeViewerAutoOpen() {
    if (modalState || document.getElementById(MODAL_ID)) return;

    const viewerRoot = findDriveNativeViewerRoot();
    if (!viewerRoot) {
      lastDriveViewerKey = null;
      dismissedDriveViewerFileId = null;
      return;
    }

    const info = extractDriveNativeViewerInfo(viewerRoot);
    if (!info) return;

    const currentKey = info.fileId || (info.filename ? info.filename.toLowerCase() : null);
    if (currentKey && currentKey !== lastDriveViewerKey) {
      lastDriveViewerKey = currentKey;
      if (dismissedDriveViewerFileId && dismissedDriveViewerFileId !== info.fileId) {
        dismissedDriveViewerFileId = null;
      }
      if (handoffIgnoreFileId && handoffIgnoreFileId !== info.fileId) {
        handoffIgnoreFileId = null;
        handoffIgnoreUntil = 0;
      }
    }

    if (!info.isSupported || !info.fileId) {
      if (info.filename && !info.isSupported) {
        handoffIgnoreFileId = null;
        handoffIgnoreUntil = 0;
      }
      return;
    }

    if (dismissedDriveViewerFileId === info.fileId) return;
    if (handoffIgnoreFileId === info.fileId && Date.now() < handoffIgnoreUntil) return;

    openPreviewForTarget(
      {
        fileId: info.fileId,
        resourceKey: info.resourceKey,
        filename: info.filename || "Selected RAW/HEIC file",
        source: "drive-native-viewer"
      },
      { fromDriveViewer: true }
    );
  }

  // --- Floating Corner Controls (Thumbs Toggle + Fallback Preview Button) ---

  function ensureControls() {
    let wrap = document.getElementById(CONTROLS_ID);
    if (!wrap) {
      wrap = document.createElement("div");
      wrap.id = CONTROLS_ID;

      const thumbBtn = document.createElement("button");
      thumbBtn.id = THUMB_TOGGLE_ID;
      thumbBtn.type = "button";
      thumbBtn.className = "raw-drive-ctrl-btn";
      thumbBtn.addEventListener("click", toggleThumbnails);

      const previewBtn = document.createElement("button");
      previewBtn.id = PREVIEW_BTN_ID;
      previewBtn.type = "button";
      previewBtn.className = "raw-drive-ctrl-btn";
      previewBtn.addEventListener("click", () => {
        const target = detectTarget();
        if (target) openPreviewForTarget(target);
      });

      wrap.appendChild(thumbBtn);
      wrap.appendChild(previewBtn);
      document.body.appendChild(wrap);
    }
    return {
      wrap,
      thumbBtn: document.getElementById(THUMB_TOGGLE_ID),
      previewBtn: document.getElementById(PREVIEW_BTN_ID)
    };
  }

  function syncThumbsBodyClass() {
    if (!document.body) return;
    document.body.classList.toggle("raw-drive-thumbs-off", !thumbsEnabled);
  }

  function applyThumbsEnabledState(enabled, persist = true) {
    thumbsEnabled = Boolean(enabled);
    if (persist) saveThumbsPref(thumbsEnabled);
    else {
      try {
        window.localStorage.setItem(THUMBS_STORAGE_KEY, thumbsEnabled ? "1" : "0");
      } catch {
        // Ignore
      }
    }
    syncThumbsBodyClass();

    if (thumbsEnabled) {
      scanGridCardsForThumbs();
      pumpThumbQueue();
    } else {
      abortAllInFlightThumbs();
    }
    updateControls();
  }

  function toggleThumbnails() {
    applyThumbsEnabledState(!thumbsEnabled, true);
  }

  function updateControls() {
    if (!document.body) return;
    syncThumbsBodyClass();

    const detected = detectTarget();
    const prevId = currentTarget?.fileId || null;
    currentTarget = detected;

    const hasSupportedCards = Boolean(
      document.querySelector(".raw-drive-thumb-layer") ||
      collectFolderItems().length > 0
    );

    const { wrap, thumbBtn, previewBtn } = ensureControls();

    thumbBtn.textContent = thumbsEnabled ? "Thumbs: On" : "Thumbs: Off";
    thumbBtn.classList.toggle("raw-drive-ctrl-btn--muted", !thumbsEnabled);
    thumbBtn.title = thumbsEnabled
      ? "Pause inline RAW/HEIC thumbnails"
      : "Enable inline RAW/HEIC thumbnails";
    thumbBtn.style.display = hasSupportedCards ? "inline-flex" : "none";

    if (detected) {
      const label = `Preview ${getExtLabel(detected.filename)}`;
      previewBtn.textContent = label;
      previewBtn.title = detected.filename ? `${label} (${detected.filename})` : label;
      previewBtn.style.display = "inline-flex";

      if (detected.fileId !== prevId) {
        console.log(`${LOG_PREFIX}[Stage 1] File ID detected`, {
          fileId: detected.fileId,
          source: detected.source,
          filename: detected.filename,
          authUser: getAuthUser()
        });
      }
    } else {
      previewBtn.style.display = "none";
    }

    wrap.style.display = detected || hasSupportedCards ? "flex" : "none";

    if (
      detected &&
      (detected.source === "url-file-preview" || detected.source === "url-query-id") &&
      detected.filename &&
      SUPPORTED_EXT_RE.test(detected.filename) &&
      detected.fileId !== lastAutoOpenedFileId &&
      !document.getElementById(MODAL_ID)
    ) {
      lastAutoOpenedFileId = detected.fileId;
      openPreviewForTarget(detected);
    } else if (!detected || detected.source === "drive-selection") {
      lastAutoOpenedFileId = null;
    }

    checkDriveNativeViewerAutoOpen();
  }

  // --- Decoding & Orientation Utilities ---

  function base64ToUint8Array(base64) {
    const binary = atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  function resolveGlobalLibheif() {
    if (typeof libheif !== "undefined") return libheif;
    if (typeof globalThis !== "undefined" && typeof globalThis.libheif !== "undefined") {
      return globalThis.libheif;
    }
    if (typeof window !== "undefined" && typeof window.libheif !== "undefined") {
      return window.libheif;
    }
    return null;
  }

  async function ensureHeifModule() {
    if (heifInstance) return heifInstance;
    let lib = resolveGlobalLibheif();
    if (!lib) {
      if (!heifLoadPromise) {
        heifLoadPromise = sendRuntimeMessage({ type: "ENSURE_LIBHEIF" })
          .then((res) => {
            if (!res || !res.ok) {
              throw new Error(res?.error || "Failed to load the local HEIC decoder.");
            }
          })
          .catch((err) => {
            heifLoadPromise = null;
            throw err;
          });
      }
      await heifLoadPromise;
      lib = resolveGlobalLibheif();
    }
    if (!lib) {
      throw new Error("The local HEIC decoder failed to load. Try reloading the extension.");
    }
    heifInstance = typeof lib === "function" ? lib() : lib;
    return heifInstance;
  }

  function parseHeifNclxColor(bytes) {
    // Scan ISO BMFF header/meta region for 'colr' box with 'nclx' colour_type
    const limit = Math.min(bytes.length - 14, 256 * 1024);
    for (let i = 4; i < limit; i++) {
      if (
        bytes[i] === 0x63 &&     // 'c'
        bytes[i + 1] === 0x6f && // 'o'
        bytes[i + 2] === 0x6c && // 'l'
        bytes[i + 3] === 0x72 && // 'r'
        bytes[i + 4] === 0x6e && // 'n'
        bytes[i + 5] === 0x63 && // 'c'
        bytes[i + 6] === 0x6c && // 'l'
        bytes[i + 7] === 0x78    // 'x'
      ) {
        const boxSize =
          ((bytes[i - 4] << 24) >>> 0) |
          (bytes[i - 3] << 16) |
          (bytes[i - 2] << 8) |
          bytes[i - 1];
        if (boxSize >= 18 && boxSize <= 32) {
          const primaries = (bytes[i + 8] << 8) | bytes[i + 9];
          const transfer = (bytes[i + 10] << 8) | bytes[i + 11];
          const matrix = (bytes[i + 12] << 8) | bytes[i + 13];
          const fullRange = (bytes[i + 14] & 0x80) !== 0;
          return { primaries, transfer, matrix, fullRange };
        }
      }
    }
    return null;
  }

  function buildSrgbOetfLut() {
    const size = 4096;
    const lut = new Uint8Array(size + 1);
    for (let i = 0; i <= size; i++) {
      const lin = i / size;
      const s = lin <= 0.0031308
        ? 12.92 * lin
        : 1.055 * Math.pow(lin, 1 / 2.4) - 0.055;
      lut[i] = Math.max(0, Math.min(255, Math.round(s * 255)));
    }
    return lut;
  }

  function buildSrgbEotfLut() {
    const lut = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      const v = i / 255;
      lut[i] = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    }
    return lut;
  }

  let cachedSrgbOetfLut = null;
  let cachedSrgbEotfLut = null;

  function applyDisplayP3ToSrgb(imageData) {
    if (!cachedSrgbEotfLut) cachedSrgbEotfLut = buildSrgbEotfLut();
    if (!cachedSrgbOetfLut) cachedSrgbOetfLut = buildSrgbOetfLut();
    const eotf = cachedSrgbEotfLut;
    const oetf = cachedSrgbOetfLut;
    const data = imageData.data;

    for (let i = 0; i < data.length; i += 4) {
      const rP3 = eotf[data[i]];
      const gP3 = eotf[data[i + 1]];
      const bP3 = eotf[data[i + 2]];

      // Linear Display P3 (D65) -> Linear sRGB (D65)
      const r = 1.2249401 * rP3 - 0.2249401 * gP3;
      const g = -0.0420569 * rP3 + 1.0420569 * gP3;
      const b = -0.0196376 * rP3 - 0.0786361 * gP3 + 1.0982737 * bP3;

      const ri = r >= 1 ? 4096 : r <= 0 ? 0 : (r * 4096) | 0;
      const gi = g >= 1 ? 4096 : g <= 0 ? 0 : (g * 4096) | 0;
      const bi = b >= 1 ? 4096 : b <= 0 ? 0 : (b * 4096) | 0;
      data[i] = oetf[ri];
      data[i + 1] = oetf[gi];
      data[i + 2] = oetf[bi];
    }
  }

  function applyHdrToSdrToneMap(imageData, nclx) {
    if (!nclx || (nclx.transfer !== 16 && nclx.transfer !== 18)) return;
    if (!cachedSrgbOetfLut) cachedSrgbOetfLut = buildSrgbOetfLut();
    const srgbLut = cachedSrgbOetfLut;

    // Precompute 256-entry EOTF LUT -> linear relative to ITU-R BT.2408 diffuse white (203 nits)
    const eotfLut = new Float32Array(256);
    if (nclx.transfer === 16) {
      // SMPTE ST.2084 PQ EOTF
      const m1 = 2610 / 16384;
      const m2 = (2523 / 4096) * 128;
      const c1 = 3424 / 4096;
      const c2 = (2413 / 4096) * 32;
      const c3 = (2392 / 4096) * 32;
      for (let i = 0; i < 256; i++) {
        const v = i / 255;
        const p = Math.pow(v, 1 / m2);
        const num = Math.max(p - c1, 0);
        const den = Math.max(c2 - c3 * p, 1e-12);
        const nits = 10000 * Math.pow(num / den, 1 / m1);
        eotfLut[i] = nits / 203;
      }
    } else {
      // ARIB STD-B67 HLG inverse OETF (normalized so 75% HLG = 1.0 diffuse white)
      const a = 0.17883277;
      const b = 1 - 4 * a;
      const c = 0.55991073;
      for (let i = 0; i < 256; i++) {
        const v = i / 255;
        const lin = v <= 0.5
          ? (v * v) / 3
          : (Math.exp((v - c) / a) + b) / 12;
        eotfLut[i] = lin / 0.265;
      }
    }

    const isBt2020 = nclx.primaries === 9;
    const data = imageData.data;
    const knee = 0.65;
    const headroom = 1 - knee;

    for (let i = 0; i < data.length; i += 4) {
      const rIn = eotfLut[data[i]];
      const gIn = eotfLut[data[i + 1]];
      const bIn = eotfLut[data[i + 2]];

      let r = rIn;
      let g = gIn;
      let b = bIn;
      if (isBt2020) {
        r = 1.660491 * rIn - 0.587641 * gIn - 0.07285 * bIn;
        g = -0.12455 * rIn + 1.1329 * gIn - 0.008349 * bIn;
        b = -0.018151 * rIn - 0.100579 * gIn + 1.11873 * bIn;
        if (r < 0) r = 0;
        if (g < 0) g = 0;
        if (b < 0) b = 0;
      }

      // C1-continuous luminance-preserving shoulder: 1:1 faithful shadows/midtones, smooth highlight roll-off
      const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (y > knee) {
        const excess = y - knee;
        const yOut = knee + headroom * (excess / (excess + headroom));
        const scale = yOut / y;
        r *= scale;
        g *= scale;
        b *= scale;
      }

      const ri = r >= 1 ? 4096 : r <= 0 ? 0 : (r * 4096) | 0;
      const gi = g >= 1 ? 4096 : g <= 0 ? 0 : (g * 4096) | 0;
      const bi = b >= 1 ? 4096 : b <= 0 ? 0 : (b * 4096) | 0;
      data[i] = srgbLut[ri];
      data[i + 1] = srgbLut[gi];
      data[i + 2] = srgbLut[bi];
    }
  }

  async function decodeHeicToJpegBlob(bytes) {
    const t0 = performance.now();
    const nclx = parseHeifNclxColor(bytes);
    const heif = await ensureHeifModule();
    const decoder = new heif.HeifDecoder();
    const images = decoder.decode(bytes);

    if (!images || images.length === 0) {
      throw new Error(
        "This HEIC/HIF photo uses a format variant that couldn't be decoded locally. You can still download it directly from Google Drive."
      );
    }

    const image = images[0];
    try {
      const width = image.get_width();
      const height = image.get_height();
      if (!width || !height) {
        throw new Error("Could not read valid image dimensions from this HEIC/HIF file.");
      }

      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      const imageData = ctx.createImageData(width, height);

      await new Promise((resolve, reject) => {
        image.display(imageData, (displayData) => {
          if (!displayData) {
            reject(new Error("This HEIC/HIF image couldn't be rendered locally."));
            return;
          }
          resolve();
        });
      });

      if (nclx && (nclx.transfer === 16 || nclx.transfer === 18)) {
        applyHdrToSdrToneMap(imageData, nclx);
      } else if (nclx && nclx.primaries === 12) {
        applyDisplayP3ToSrgb(imageData);
      }

      ctx.putImageData(imageData, 0, 0);
      const jpegBlob = await new Promise((resolve, reject) => {
        canvas.toBlob(
          (b) => (b ? resolve(b) : reject(new Error("Could not convert decoded image to JPEG."))),
          "image/jpeg",
          0.92
        );
      });
      const decodeMs = Math.round(performance.now() - t0);
      return { jpegBlob, width, height, decodeMs };
    } finally {
      if (typeof image.free === "function") {
        image.free();
      }
    }
  }

  /**
   * Decodes a JPEG Blob, optionally applies missing EXIF orientation (from Canon CR3 CMT1)
   * and/or downscales to `maxDim` for ultra-light Grid thumbnails (~25 KB).
   */
  async function processImageBlob(blob, { orientation = 1, jpegHasOrientation = true, maxDim = 0 } = {}) {
    const t0 = performance.now();
    const needsRotate = !jpegHasOrientation && orientation >= 2 && orientation <= 8;
    const rawUrl = URL.createObjectURL(blob);
    const img = new Image();

    try {
      await new Promise((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error("Couldn't decode the preview image inside this file."));
        img.src = rawUrl;
      });

      const srcW = img.naturalWidth;
      const srcH = img.naturalHeight;

      // Fast path: no orientation fix and no downscale needed
      if (!needsRotate && (!maxDim || (srcW <= maxDim && srcH <= maxDim))) {
        return {
          blob,
          objectUrl: rawUrl,
          width: srcW,
          height: srcH,
          decodeMs: Math.round(performance.now() - t0)
        };
      }

      const swapsAxes = needsRotate && orientation >= 5 && orientation <= 8;
      let dstW = swapsAxes ? srcH : srcW;
      let dstH = swapsAxes ? srcW : srcH;

      if (maxDim && (dstW > maxDim || dstH > maxDim)) {
        const scale = Math.min(maxDim / dstW, maxDim / dstH);
        dstW = Math.max(1, Math.round(dstW * scale));
        dstH = Math.max(1, Math.round(dstH * scale));
      }

      const drawW = swapsAxes ? dstH : dstW;
      const drawH = swapsAxes ? dstW : dstH;

      const canvas = document.createElement("canvas");
      canvas.width = dstW;
      canvas.height = dstH;
      const ctx = canvas.getContext("2d");

      if (needsRotate) {
        switch (orientation) {
          case 2: ctx.transform(-1, 0, 0, 1, dstW, 0); break;
          case 3: ctx.transform(-1, 0, 0, -1, dstW, dstH); break;
          case 4: ctx.transform(1, 0, 0, -1, 0, dstH); break;
          case 5: ctx.transform(0, 1, 1, 0, 0, 0); break;
          case 6: ctx.transform(0, 1, -1, 0, dstW, 0); break;
          case 7: ctx.transform(0, -1, -1, 0, dstW, dstH); break;
          case 8: ctx.transform(0, -1, 1, 0, 0, dstH); break;
        }
      }

      ctx.drawImage(img, 0, 0, drawW, drawH);
      URL.revokeObjectURL(rawUrl);

      const outBlob = await new Promise((resolve, reject) => {
        canvas.toBlob(
          (b) => (b ? resolve(b) : reject(new Error("Failed to prepare preview image."))),
          "image/jpeg",
          maxDim ? 0.82 : 0.92
        );
      });

      return {
        blob: outBlob,
        objectUrl: URL.createObjectURL(outBlob),
        width: dstW,
        height: dstH,
        decodeMs: Math.round(performance.now() - t0)
      };
    } catch (err) {
      URL.revokeObjectURL(rawUrl);
      throw err;
    }
  }

  async function responseToEntry(response, { forGridThumb = false, filename = null } = {}) {
    const bytes = base64ToUint8Array(response.base64);
    const orientation = response.exif?.orientation || 1;
    const jpegHasOrientation = Boolean(response.jpegHasOrientation);

    if (response.kind === "jpeg-preview") {
      const rawBlob = new Blob([bytes], { type: "image/jpeg" });
      const processed = await processImageBlob(rawBlob, {
        orientation,
        jpegHasOrientation,
        maxDim: forGridThumb ? GRID_THUMB_MAX_PX : 0
      });

      return {
        jpegBlob: processed.blob,
        objectUrl: processed.objectUrl,
        width: processed.width,
        height: processed.height,
        formatLabel: resolveFormatLabel(filename, response.formatLabel || "RAW"),
        byteLength: response.byteLength,
        previewByteLength: response.previewByteLength,
        exif: response.exif || {},
        jpegHasOrientation: true,
        fullJpegRange: response.fullJpegRange || null,
        rangeSupported: response.rangeSupported,
        isAlreadyFull: Boolean(response.isAlreadyFull) && !forGridThumb,
        signature: response.signature,
        decodeMs: processed.decodeMs
      };
    }

    const decoded = await decodeHeicToJpegBlob(bytes);
    const processed = forGridThumb
      ? await processImageBlob(decoded.jpegBlob, { maxDim: GRID_THUMB_MAX_PX })
      : {
          blob: decoded.jpegBlob,
          objectUrl: URL.createObjectURL(decoded.jpegBlob),
          width: decoded.width,
          height: decoded.height,
          decodeMs: decoded.decodeMs
        };

    return {
      jpegBlob: processed.blob,
      objectUrl: processed.objectUrl,
      width: processed.width,
      height: processed.height,
      formatLabel: resolveFormatLabel(filename, response.formatLabel || "HEIC"),
      byteLength: response.byteLength,
      previewByteLength: null,
      exif: response.exif || {},
      jpegHasOrientation: true,
      fullJpegRange: null,
      rangeSupported: false,
      isAlreadyFull: !forGridThumb,
      signature: response.signature,
      decodeMs: processed.decodeMs
    };
  }

  function formatBytes(n) {
    if (!n || n < 0) return "0 B";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function buildDownloadFilename(originalName, fileId) {
    const base = (originalName || `drive-${fileId}`)
      .replace(SUPPORTED_EXT_RE, "")
      .replace(/[/\\:*?"<>|]/g, "_")
      .trim();
    return `${base || fileId}.jpg`;
  }

  function isUrlUsedInThumbCache(url) {
    for (const v of thumbCache.values()) {
      if (v && v.objectUrl === url) return true;
    }
    return false;
  }

  function isUrlUsedInFullCache(url) {
    for (const v of fullCache.values()) {
      if (v && v.objectUrl === url) return true;
    }
    return false;
  }

  // --- Lightbox Modal ---

  function closeModal({ keepDriveViewer = false } = {}) {
    requestSeq++;
    abortModalRequest();
    const prevModal = modalState;
    if (prevModal) {
      if (prevModal.cleanupPan) prevModal.cleanupPan();
      if (prevModal.resizeObserver) prevModal.resizeObserver.disconnect();
    }
    const existing = document.getElementById(MODAL_ID);
    if (existing) existing.remove();
    document.removeEventListener("keydown", onModalKeyDown, true);
    modalState = null;

    if (!keepDriveViewer && prevModal?.openedFromDriveViewer) {
      const closingFileId = prevModal.target?.fileId || null;
      const viewerRoot = findDriveNativeViewerRoot();
      const underlyingInfo = viewerRoot ? extractDriveNativeViewerInfo(viewerRoot) : null;
      dismissedDriveViewerFileId = underlyingInfo?.fileId || closingFileId;
      if (dismissedDriveViewerFileId) {
        handoffIgnoreFileId = dismissedDriveViewerFileId;
        handoffIgnoreUntil = Date.now() + 800;
      }
      closeDriveNativeViewer();
    }

    pumpThumbQueue();
  }

  function updateRotateBadge() {
    if (!modalState || !modalState.rotateBadgeEl) return;
    const rot = modalState.rotation || 0;
    if (rot) {
      modalState.rotateBadgeEl.textContent = `${rot}°`;
      modalState.rotateBadgeEl.style.display = "inline-flex";
    } else {
      modalState.rotateBadgeEl.style.display = "none";
    }
  }

  function updateZoomBadge() {
    if (!modalState || !modalState.zoomBadgeEl) return;
    if (modalState.zoomMode === "custom" && modalState.zoomScale) {
      modalState.zoomBadgeEl.textContent = `${Math.round(modalState.zoomScale * 100)}%`;
      modalState.zoomBadgeEl.style.display = "inline-flex";
    } else {
      modalState.zoomBadgeEl.style.display = "none";
    }
  }

  function applyZoom(mode, { scale: customScale = null, anchorX = null, anchorY = null } = {}) {
    if (!modalState || !modalState.imgEl || !modalState.stageEl || !modalState.entry) return;

    const { body, stageEl, imgEl, entry, zoomFitBtn, zoom100Btn, zoom200Btn } = modalState;
    const rot = modalState.rotation || 0;
    const swapped = rot === 90 || rot === 270;
    const effW = swapped ? entry.height : entry.width;
    const effH = swapped ? entry.width : entry.height;
    const availW = Math.max(1, body.clientWidth);
    const availH = Math.max(1, body.clientHeight);
    const fitScale = Math.min(1, availW / effW, availH / effH);

    let resolvedMode = mode;
    let scale = fitScale;
    if (mode === "100") {
      scale = 1;
    } else if (mode === "200") {
      scale = 2;
    } else if (mode === "custom") {
      scale = Math.max(fitScale, Math.min(4, customScale || modalState.zoomScale || 1));
      if (scale <= fitScale * 1.02) {
        resolvedMode = "fit";
        scale = fitScale;
      }
    }

    // Capture cursor anchor BEFORE resizing for smooth cursor-pinned pinch/wheel zoom
    let relX = 0.5;
    let relY = 0.5;
    let cursorX = availW / 2;
    let cursorY = availH / 2;
    const hasAnchor = anchorX !== null && anchorY !== null;
    if (hasAnchor && resolvedMode !== "fit") {
      const bodyRect = body.getBoundingClientRect();
      const imgRect = imgEl.getBoundingClientRect();
      cursorX = anchorX - bodyRect.left;
      cursorY = anchorY - bodyRect.top;
      if (imgRect.width > 0 && imgRect.height > 0) {
        relX = Math.max(0, Math.min(1, (anchorX - imgRect.left) / imgRect.width));
        relY = Math.max(0, Math.min(1, (anchorY - imgRect.top) / imgRect.height));
      }
    }

    modalState.zoomMode = resolvedMode;
    modalState.zoomScale = scale;

    zoomFitBtn.classList.toggle("raw-drive-btn--active", resolvedMode === "fit");
    zoom100Btn.classList.toggle(
      "raw-drive-btn--active",
      resolvedMode === "100" || (resolvedMode === "custom" && Math.abs(scale - 1) < 0.03)
    );
    zoom200Btn.classList.toggle(
      "raw-drive-btn--active",
      resolvedMode === "200" || (resolvedMode === "custom" && Math.abs(scale - 2) < 0.03)
    );
    updateZoomBadge();

    if (resolvedMode === "fit") {
      body.classList.remove("raw-drive-body--zoomed", "raw-drive-body--dragging");
      stageEl.classList.remove("raw-drive-media-stage--zoomed");
      imgEl.classList.remove("raw-drive-media--zoomed");
      body.scrollLeft = 0;
      body.scrollTop = 0;

      if (rot === 0) {
        stageEl.style.width = "";
        stageEl.style.height = "";
        imgEl.style.width = "";
        imgEl.style.height = "";
        imgEl.style.maxWidth = "";
        imgEl.style.maxHeight = "";
        imgEl.style.transform = "";
      } else {
        const boxW = Math.max(1, Math.round(effW * fitScale));
        const boxH = Math.max(1, Math.round(effH * fitScale));
        const imgW = Math.max(1, Math.round(entry.width * fitScale));
        const imgH = Math.max(1, Math.round(entry.height * fitScale));
        stageEl.style.width = `${boxW}px`;
        stageEl.style.height = `${boxH}px`;
        imgEl.style.width = `${imgW}px`;
        imgEl.style.height = `${imgH}px`;
        imgEl.style.maxWidth = "none";
        imgEl.style.maxHeight = "none";
        imgEl.style.transform = `rotate(${rot}deg)`;
      }
    } else {
      const boxW = Math.max(1, Math.round(effW * scale));
      const boxH = Math.max(1, Math.round(effH * scale));
      const imgW = Math.max(1, Math.round(entry.width * scale));
      const imgH = Math.max(1, Math.round(entry.height * scale));
      body.classList.add("raw-drive-body--zoomed");
      stageEl.classList.add("raw-drive-media-stage--zoomed");
      imgEl.classList.add("raw-drive-media--zoomed");
      stageEl.style.width = `${boxW}px`;
      stageEl.style.height = `${boxH}px`;
      imgEl.style.width = `${imgW}px`;
      imgEl.style.height = `${imgH}px`;
      imgEl.style.maxWidth = "none";
      imgEl.style.maxHeight = "none";
      imgEl.style.transform = rot ? `rotate(${rot}deg)` : "";

      if (hasAnchor) {
        const padX = Math.max(0, (body.clientWidth - boxW) / 2);
        body.scrollLeft = Math.max(0, padX + relX * boxW - cursorX);
        body.scrollTop = Math.max(0, relY * boxH - cursorY);
      } else {
        requestAnimationFrame(() => {
          body.scrollLeft = Math.max(0, (boxW - body.clientWidth) / 2);
          body.scrollTop = Math.max(0, (boxH - body.clientHeight) / 2);
        });
      }
    }
  }

  function rotateModal(deltaDeg) {
    if (!modalState || !modalState.entry) return;
    modalState.rotation = ((modalState.rotation + deltaDeg) % 360 + 360) % 360;
    updateRotateBadge();
    applyZoom(modalState.zoomMode, { scale: modalState.zoomScale });
  }

  function wirePanHandlers(body) {
    let dragging = false;
    let moved = false;
    let startX = 0;
    let startY = 0;
    let startScrollLeft = 0;
    let startScrollTop = 0;

    body.addEventListener("mousedown", (e) => {
      if (!modalState || modalState.zoomMode === "fit" || e.button !== 0) return;
      dragging = true;
      moved = false;
      startX = e.clientX;
      startY = e.clientY;
      startScrollLeft = body.scrollLeft;
      startScrollTop = body.scrollTop;
      body.classList.add("raw-drive-body--dragging");
      e.preventDefault();
    });

    // Trackpad pinch-to-zoom & Ctrl+Scroll wheel zoom pinned to cursor
    const onWheel = (e) => {
      if (!e.ctrlKey || !modalState || !modalState.entry || !modalState.imgEl) return;
      e.preventDefault();
      e.stopPropagation();

      const currentScale = modalState.zoomScale || 1;
      // Exponential factor handles both smooth touchpad pinch deltas and discrete mouse wheel ticks
      const clampedDelta = Math.max(-120, Math.min(120, e.deltaY));
      const factor = Math.exp(-clampedDelta * 0.0085);
      const nextScale = currentScale * factor;
      applyZoom("custom", {
        scale: nextScale,
        anchorX: e.clientX,
        anchorY: e.clientY
      });
    };
    body.addEventListener("wheel", onWheel, { passive: false });

    const onMove = (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
      body.scrollLeft = startScrollLeft - dx;
      body.scrollTop = startScrollTop - dy;
    };

    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      body.classList.remove("raw-drive-body--dragging");
      if (modalState) modalState.suppressNextClick = moved;
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);

    return () => {
      body.removeEventListener("wheel", onWheel);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }

  async function rotateJpegBlob(blob, rotationDeg) {
    const rot = ((rotationDeg % 360) + 360) % 360;
    if (!rot) return blob;
    const srcUrl = URL.createObjectURL(blob);
    try {
      const img = new Image();
      await new Promise((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error("Failed to decode image for rotation."));
        img.src = srcUrl;
      });
      const srcW = img.naturalWidth;
      const srcH = img.naturalHeight;
      const swapped = rot === 90 || rot === 270;
      const canvas = document.createElement("canvas");
      canvas.width = swapped ? srcH : srcW;
      canvas.height = swapped ? srcW : srcH;
      const ctx = canvas.getContext("2d");
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate((rot * Math.PI) / 180);
      ctx.drawImage(img, -srcW / 2, -srcH / 2, srcW, srcH);
      return await new Promise((resolve, reject) => {
        canvas.toBlob(
          (b) => (b ? resolve(b) : reject(new Error("Failed to encode rotated JPEG."))),
          "image/jpeg",
          0.95
        );
      });
    } finally {
      URL.revokeObjectURL(srcUrl);
    }
  }

  async function triggerJpgDownload() {
    if (!modalState || !modalState.entry || !modalState.entry.jpegBlob) return;
    const { entry, target, rotation, downloadBtn } = modalState;
    downloadBtn.disabled = true;
    try {
      const blobToSave = rotation ? await rotateJpegBlob(entry.jpegBlob, rotation) : entry.jpegBlob;
      const url = URL.createObjectURL(blobToSave);
      const a = document.createElement("a");
      a.href = url;
      a.download = buildDownloadFilename(target.filename, target.fileId);
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (err) {
      console.error(`${LOG_PREFIX} JPG export failed:`, err);
    } finally {
      if (modalState && modalState.downloadBtn && modalState.entry) {
        modalState.downloadBtn.disabled = false;
      }
    }
  }

  function triggerOriginalDownload() {
    if (!modalState || !modalState.target || !modalState.target.fileId) return;
    const { fileId, resourceKey } = modalState.target;
    const url = buildOriginalDownloadUrl(fileId, getAuthUser(), resourceKey);
    const a = document.createElement("a");
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function syncModalIndicesForTarget(fileId) {
    if (!modalState || !fileId) return;
    const rawIdx = modalState.folderItems.findIndex((it) => it.fileId === fileId);
    if (rawIdx !== -1) modalState.currentIndex = rawIdx;

    let allIdx = modalState.allDriveItems.findIndex((it) => it.fileId === fileId);
    if (allIdx === -1) {
      const fresh = collectAllDriveFiles();
      if (fresh.length > 0) {
        modalState.allDriveItems = fresh;
        allIdx = fresh.findIndex((it) => it.fileId === fileId);
      }
    }
    modalState.allDriveIndex = allIdx;
  }

  function updateRawOnlyButtonUI() {
    if (!modalState || !modalState.rawOnlyBtn) return;
    modalState.rawOnlyBtn.classList.toggle("raw-drive-btn--active", rawOnlyNav);
    modalState.rawOnlyBtn.title = rawOnlyNav
      ? "RAW Only: On — Prev/Next shows RAW & HEIC files only. Click to follow Google Drive order."
      : "RAW Only: Off — Prev/Next follows Google Drive order (hands back to Drive on normal files). Click for RAW only.";
  }

  function applyRawOnlyNavState(enabled, persist = true) {
    rawOnlyNav = Boolean(enabled);
    if (persist) saveRawOnlyPref(rawOnlyNav);
    else {
      try {
        window.localStorage.setItem(RAW_ONLY_STORAGE_KEY, rawOnlyNav ? "1" : "0");
      } catch {
        // Ignore
      }
    }
    if (modalState) {
      syncModalIndicesForTarget(modalState.target?.fileId);
      updateModalNavButtons();
    }
  }

  function toggleRawOnlyNav() {
    applyRawOnlyNavState(!rawOnlyNav, true);
  }

  function handOffToDriveViewer(targetItem, delta) {
    const currentFileId = modalState?.target?.fileId || null;
    const viewerRoot = findDriveNativeViewerRoot();
    const isViewerSynced = Boolean(
      viewerRoot && currentFileId && modalState?.driveViewerSyncedFileId === currentFileId
    );

    if (currentFileId) {
      handoffIgnoreFileId = currentFileId;
      handoffIgnoreUntil = Date.now() + 1000;
    }

    if (isViewerSynced) {
      closeModal({ keepDriveViewer: true });
      stepDriveNativeViewer(delta);
      return true;
    }

    if (targetItem?.fileId) {
      if (viewerRoot) {
        closeModal({ keepDriveViewer: false });
        const openAfterClose = (attempt = 0) => {
          if (findDriveNativeViewerRoot() && attempt < 4) {
            setTimeout(() => openAfterClose(attempt + 1), 100);
            return;
          }
          openDriveCardInNativeViewer(targetItem.fileId);
        };
        setTimeout(() => openAfterClose(0), 160);
        return true;
      }
      closeModal({ keepDriveViewer: true });
      if (openDriveCardInNativeViewer(targetItem.fileId)) {
        return true;
      }
    }

    if (viewerRoot) {
      closeModal({ keepDriveViewer: true });
      stepDriveNativeViewer(delta);
      return true;
    }

    return false;
  }

  function jumpToFolderIndex(idx) {
    if (!modalState) return;
    if (idx < 0 || idx >= modalState.folderItems.length || idx === modalState.currentIndex) return;
    modalState.currentIndex = idx;
    modalState.driveViewerSyncedFileId = null;
    const target = modalState.folderItems[idx];
    syncModalIndicesForTarget(target.fileId);
    loadModalTarget(target);
  }

  function stepFolder(delta) {
    if (!modalState) return;

    // Mode 1: RAW Only ON -> cycle RAW/HEIC files only
    if (rawOnlyNav) {
      if (modalState.folderItems.length < 2) return;
      const nextIdx = modalState.currentIndex + delta;
      if (nextIdx < 0 || nextIdx >= modalState.folderItems.length) return;
      modalState.currentIndex = nextIdx;
      modalState.driveViewerSyncedFileId = null;
      const nextTarget = modalState.folderItems[nextIdx];
      syncModalIndicesForTarget(nextTarget.fileId);
      loadModalTarget(nextTarget);
      return;
    }

    // Mode 2: RAW Only OFF -> follow Google Drive folder order seamlessly
    const currentFileId = modalState.target?.fileId || null;
    syncModalIndicesForTarget(currentFileId);

    const allItems = modalState.allDriveItems;
    const allIdx = modalState.allDriveIndex;
    const nextAllIdx = allIdx >= 0 ? allIdx + delta : -1;
    const nextAllItem =
      nextAllIdx >= 0 && nextAllIdx < allItems.length ? allItems[nextAllIdx] : null;

    if (nextAllItem) {
      if (nextAllItem.isSupported) {
        const viewerRoot = findDriveNativeViewerRoot();
        if (viewerRoot && currentFileId && modalState.driveViewerSyncedFileId === currentFileId) {
          if (stepDriveNativeViewer(delta)) {
            modalState.driveViewerSyncedFileId = nextAllItem.fileId;
          } else {
            modalState.driveViewerSyncedFileId = null;
          }
        } else {
          modalState.driveViewerSyncedFileId = null;
        }

        let rawIdx = modalState.folderItems.findIndex((it) => it.fileId === nextAllItem.fileId);
        if (rawIdx === -1) {
          modalState.folderItems.push({
            fileId: nextAllItem.fileId,
            resourceKey: nextAllItem.resourceKey || null,
            filename: nextAllItem.filename,
            isSupported: true,
            source: "folder-nav"
          });
          rawIdx = modalState.folderItems.length - 1;
        }
        modalState.currentIndex = rawIdx;
        modalState.allDriveIndex = nextAllIdx;
        loadModalTarget(modalState.folderItems[rawIdx]);
        return;
      }

      if (handOffToDriveViewer(nextAllItem, delta)) {
        return;
      }
    }

    // Fallback when folder DOM is virtualized: delegate to open synced Drive viewer if it has Prev/Next
    const viewerRoot = findDriveNativeViewerRoot();
    if (
      viewerRoot &&
      currentFileId &&
      modalState.driveViewerSyncedFileId === currentFileId &&
      findDriveViewerControl(viewerRoot, delta > 0 ? "next" : "prev")
    ) {
      handOffToDriveViewer(null, delta);
      return;
    }

    // Final fallback: step within known RAW items if available
    const fallbackIdx = modalState.currentIndex + delta;
    if (fallbackIdx >= 0 && fallbackIdx < modalState.folderItems.length) {
      modalState.currentIndex = fallbackIdx;
      modalState.driveViewerSyncedFileId = null;
      const nextTarget = modalState.folderItems[fallbackIdx];
      syncModalIndicesForTarget(nextTarget.fileId);
      loadModalTarget(nextTarget);
    }
  }

  function toggleFilmstrip() {
    if (!modalState || !modalState.filmstripEl || modalState.folderItems.length < 2) return;
    filmstripOpen = !filmstripOpen;
    saveFilmstripPref(filmstripOpen);
    modalState.filmstripEl.classList.toggle("raw-drive-filmstrip--open", filmstripOpen);
    modalState.filmstripBtn.classList.toggle("raw-drive-btn--active", filmstripOpen);
    if (filmstripOpen) {
      updateFilmstripActive(false);
    }
    if (modalState.zoomMode === "fit" && modalState.rotation !== 0) {
      requestAnimationFrame(() => applyZoom("fit"));
    }
  }

  function onModalKeyDown(e) {
    if (!modalState || isDispatchingDriveKey) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeModal();
      return;
    }

    if (e.ctrlKey || e.metaKey || e.altKey) return;

    if (e.key === "ArrowLeft") {
      e.preventDefault();
      e.stopPropagation();
      stepFolder(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      e.stopPropagation();
      stepFolder(1);
    } else if (e.key === "0") {
      e.preventDefault();
      applyZoom("fit");
    } else if (e.key === "z" || e.key === "Z") {
      e.preventDefault();
      applyZoom(modalState.zoomMode === "fit" ? "100" : "fit");
    } else if (e.key === "+" || e.key === "=") {
      e.preventDefault();
      if (modalState.zoomMode === "fit") {
        applyZoom("100");
      } else if (modalState.zoomMode === "100") {
        applyZoom("200");
      } else {
        applyZoom("custom", { scale: Math.min(4, (modalState.zoomScale || 1) * 1.35) });
      }
    } else if (e.key === "-") {
      e.preventDefault();
      if (modalState.zoomMode === "200") {
        applyZoom("100");
      } else if (modalState.zoomMode === "custom" && (modalState.zoomScale || 1) > 1.05) {
        applyZoom("custom", { scale: Math.max(1, (modalState.zoomScale || 1) / 1.35) });
      } else {
        applyZoom("fit");
      }
    } else if (e.key === "r" || e.key === "R") {
      e.preventDefault();
      rotateModal(e.shiftKey ? -90 : 90);
    } else if (e.key === "i" || e.key === "I") {
      e.preventDefault();
      toggleInfoDrawer();
    } else if (e.key === "f" || e.key === "F") {
      e.preventDefault();
      toggleFilmstrip();
    } else if (e.key === "d" || e.key === "D") {
      e.preventDefault();
      if (e.shiftKey) {
        triggerOriginalDownload();
      } else {
        triggerJpgDownload();
      }
    }
  }

  function formatExifDate(rawDate) {
    if (!rawDate || typeof rawDate !== "string") return null;
    // EXIF format: "YYYY:MM:DD HH:MM:SS"
    const m = rawDate.trim().match(/^(\d{4}):(\d{2}):(\d{2})(?:\s+(\d{2}):(\d{2}):(\d{2}))?/);
    if (!m) return rawDate;
    const year = Number(m[1]);
    const month = Number(m[2]) - 1;
    const day = Number(m[3]);
    const hour = m[4] ? Number(m[4]) : 0;
    const min = m[5] ? Number(m[5]) : 0;
    const sec = m[6] ? Number(m[6]) : 0;
    const d = new Date(year, month, day, hour, min, sec);
    if (Number.isNaN(d.getTime())) return rawDate;
    try {
      return d.toLocaleString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
      });
    } catch {
      return rawDate;
    }
  }

  async function computeHistogramFromUrl(objectUrl) {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("Histogram image load failed"));
      img.src = objectUrl;
    });
    const maxSample = 320;
    const srcW = img.naturalWidth || 1;
    const srcH = img.naturalHeight || 1;
    const scale = Math.min(1, maxSample / Math.max(srcW, srcH));
    const w = Math.max(1, Math.round(srcW * scale));
    const h = Math.max(1, Math.round(srcH * scale));

    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;

    const r = new Uint32Array(256);
    const g = new Uint32Array(256);
    const b = new Uint32Array(256);
    const luma = new Uint32Array(256);
    const totalPixels = w * h;
    let shadowClip = 0;
    let highlightClip = 0;

    for (let i = 0; i < data.length; i += 4) {
      const rv = data[i];
      const gv = data[i + 1];
      const bv = data[i + 2];
      const lv = Math.min(255, Math.round(0.2126 * rv + 0.7152 * gv + 0.0722 * bv));
      r[rv]++;
      g[gv]++;
      b[bv]++;
      luma[lv]++;
      if (lv <= 2) shadowClip++;
      if (lv >= 253) highlightClip++;
    }

    return {
      r,
      g,
      b,
      luma,
      clipShadowPct: (shadowClip / totalPixels) * 100,
      clipHighlightPct: (highlightClip / totalPixels) * 100
    };
  }

  function drawHistogramCanvas(canvas, hist) {
    const cssW = 256;
    const cssH = 88;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = cssW * dpr;
    canvas.height = cssH * dpr;

    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cssW, cssH);

    // Subtle exposure quartile gridlines
    ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
    ctx.lineWidth = 1;
    for (const frac of [0.25, 0.5, 0.75]) {
      const x = Math.round(cssW * frac) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, cssH);
      ctx.stroke();
    }

    // Normalize against interior bins (2..253) so clipped borders don't crush the curve
    let peak = 0;
    for (let i = 2; i <= 253; i++) {
      if (hist.r[i] > peak) peak = hist.r[i];
      if (hist.g[i] > peak) peak = hist.g[i];
      if (hist.b[i] > peak) peak = hist.b[i];
      if (hist.luma[i] > peak) peak = hist.luma[i];
    }
    if (peak === 0) {
      for (let i = 0; i < 256; i++) {
        if (hist.luma[i] > peak) peak = hist.luma[i];
      }
    }
    if (peak === 0) return;

    const drawFilled = (bins, color) => {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(0, cssH);
      for (let i = 0; i < 256; i++) {
        const norm = Math.min(1, bins[i] / peak);
        const y = cssH - norm * (cssH - 4);
        ctx.lineTo(i, y);
      }
      ctx.lineTo(255, cssH);
      ctx.closePath();
      ctx.fill();
    };

    ctx.save();
    ctx.globalCompositeOperation = "screen";
    drawFilled(hist.r, "rgba(239, 68, 68, 0.58)");
    drawFilled(hist.g, "rgba(34, 197, 94, 0.58)");
    drawFilled(hist.b, "rgba(59, 130, 246, 0.58)");
    ctx.restore();

    // Crisp luminance curve outline
    ctx.strokeStyle = "rgba(244, 244, 245, 0.8)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i < 256; i++) {
      const norm = Math.min(1, hist.luma[i] / peak);
      const y = cssH - norm * (cssH - 4);
      if (i === 0) ctx.moveTo(i, y);
      else ctx.lineTo(i, y);
    }
    ctx.stroke();
  }

  function populateHistogramSection(canvas, statsEl, entry) {
    if (!entry || !entry.objectUrl) return;
    const apply = (hist) => {
      if (!modalState || modalState.entry !== entry || !canvas.isConnected) return;
      drawHistogramCanvas(canvas, hist);
      const sh = hist.clipShadowPct;
      const hi = hist.clipHighlightPct;
      statsEl.replaceChildren();
      const leftSpan = document.createElement("span");
      leftSpan.textContent = `Shadows ${sh.toFixed(1)}%`;
      if (sh >= 2) leftSpan.className = "raw-drive-hist-warn";
      const rightSpan = document.createElement("span");
      rightSpan.textContent = `Highlights ${hi.toFixed(1)}%`;
      if (hi >= 2) rightSpan.className = "raw-drive-hist-warn";
      statsEl.append(leftSpan, rightSpan);
    };

    if (entry._histogram) {
      apply(entry._histogram);
      return;
    }

    computeHistogramFromUrl(entry.objectUrl)
      .then((hist) => {
        entry._histogram = hist;
        apply(hist);
      })
      .catch(() => {
        if (statsEl.isConnected) statsEl.textContent = "Histogram unavailable";
      });
  }

  function toggleInfoDrawer() {
    if (!modalState) return;
    infoDrawerOpen = !infoDrawerOpen;
    modalState.infoDrawer.classList.toggle("raw-drive-info-drawer--open", infoDrawerOpen);
    modalState.infoBtn.classList.toggle("raw-drive-btn--active", infoDrawerOpen);
    if (infoDrawerOpen && modalState.entry && modalState.histCanvas && modalState.histStatsEl) {
      populateHistogramSection(modalState.histCanvas, modalState.histStatsEl, modalState.entry);
    }
    if (modalState.zoomMode === "fit" && modalState.rotation !== 0) {
      requestAnimationFrame(() => applyZoom("fit"));
    }
  }

  function renderInfoDrawer(entry, target) {
    if (!modalState) return;
    const drawer = modalState.infoDrawer;
    drawer.replaceChildren();
    modalState.histCanvas = null;
    modalState.histStatsEl = null;
    if (!entry) return;

    // Live RGB / Luminance Histogram section
    const histSec = document.createElement("div");
    histSec.className = "raw-drive-info-section";
    const histHead = document.createElement("div");
    histHead.className = "raw-drive-info-heading";
    histHead.textContent = "Histogram (RGB + Luma)";
    const histWrap = document.createElement("div");
    histWrap.className = "raw-drive-histogram-box";
    const histCanvas = document.createElement("canvas");
    histCanvas.className = "raw-drive-histogram-canvas";
    histWrap.appendChild(histCanvas);
    const histStats = document.createElement("div");
    histStats.className = "raw-drive-histogram-stats";
    histStats.textContent = infoDrawerOpen ? "Analyzing tones..." : "";
    histSec.append(histHead, histWrap, histStats);
    drawer.appendChild(histSec);
    modalState.histCanvas = histCanvas;
    modalState.histStatsEl = histStats;

    if (infoDrawerOpen) {
      populateHistogramSection(histCanvas, histStats, entry);
    }

    const exif = entry.exif || {};
    const mp = entry.width && entry.height
      ? `${((entry.width * entry.height) / 1e6).toFixed(1)} MP`
      : null;

    const camera = exif.model
      ? exif.make && !exif.model.toLowerCase().startsWith(exif.make.toLowerCase())
        ? `${exif.make} ${exif.model}`
        : exif.model
      : exif.make;

    const focalDisplay = exif.focalLength && exif.focalLength35mm && exif.focalLength !== exif.focalLength35mm
      ? `${exif.focalLength} (${exif.focalLength35mm} equiv.)`
      : exif.focalLength || exif.focalLength35mm;

    const sections = [
      {
        heading: "Capture Details",
        rows: [
          ["Date Captured", formatExifDate(exif.dateTime)],
          ["GPS Location", exif.gps]
        ]
      },
      {
        heading: "Camera & Lens",
        rows: [
          ["Camera", camera],
          ["Lens", exif.lens],
          ["Focal Length", focalDisplay],
          ["Software / Firmware", exif.software],
          ["Artist", exif.artist],
          ["Copyright", exif.copyright]
        ]
      },
      {
        heading: "Exposure & Settings",
        rows: [
          ["Aperture", exif.aperture],
          ["Shutter Speed", exif.exposure],
          ["ISO", exif.iso],
          ["Exposure Bias", exif.exposureBias],
          ["Exposure Mode", exif.exposureProgram],
          ["Metering Mode", exif.meteringMode],
          ["Flash", exif.flash],
          ["White Balance", exif.whiteBalance],
          ["Color Space", exif.colorSpace]
        ]
      },
      {
        heading: "File Details",
        rows: [
          ["File Name", target?.filename || `File ${target?.fileId || ""}`],
          ["Format", resolveFormatLabel(target?.filename, entry.formatLabel)],
          ["Dimensions", entry.width && entry.height ? `${entry.width} × ${entry.height} px${mp ? ` (${mp})` : ""}` : null],
          ["Original File Size", formatBytes(entry.byteLength)],
          ["Extracted Preview", entry.previewByteLength ? formatBytes(entry.previewByteLength) : null]
        ]
      }
    ];

    for (const sec of sections) {
      const validRows = sec.rows.filter(([, val]) => val !== null && val !== undefined && val !== "");
      if (validRows.length === 0) continue;

      const secEl = document.createElement("div");
      secEl.className = "raw-drive-info-section";

      const headEl = document.createElement("div");
      headEl.className = "raw-drive-info-heading";
      headEl.textContent = sec.heading;
      secEl.appendChild(headEl);

      for (const [label, value] of validRows) {
        const rowEl = document.createElement("div");
        rowEl.className = "raw-drive-info-row";

        const labelEl = document.createElement("div");
        labelEl.className = "raw-drive-info-label";
        labelEl.textContent = label;

        const valEl = document.createElement("div");
        valEl.className = "raw-drive-info-value";
        valEl.textContent = String(value);

        rowEl.append(labelEl, valEl);
        secEl.appendChild(rowEl);
      }

      drawer.appendChild(secEl);
    }
  }

  function setFilmstripTileThumb(tile, objectUrl) {
    if (!tile || !objectUrl) return;
    let img = tile.querySelector("img");
    if (!img) {
      img = document.createElement("img");
      img.className = "raw-drive-filmstrip-img";
      img.alt = "";
      img.decoding = "async";
      const placeholder = tile.querySelector(".raw-drive-filmstrip-placeholder");
      if (placeholder) placeholder.remove();
      tile.insertBefore(img, tile.firstChild);
    }
    if (img.src !== objectUrl) {
      img.src = objectUrl;
    }
  }

  function updateFilmstripTile(fileId, entry) {
    if (!modalState || !modalState.filmstripTiles || !entry?.objectUrl) return;
    const tile = modalState.filmstripTiles.get(fileId);
    if (tile) setFilmstripTileThumb(tile, entry.objectUrl);
  }

  function updateFilmstripActive(smooth = true) {
    if (!modalState || !modalState.filmstripEl) return;
    const tiles = modalState.filmstripEl.querySelectorAll(".raw-drive-filmstrip-item");
    let activeTile = null;
    tiles.forEach((tile) => {
      const isCurrent = Number(tile.dataset.index) === modalState.currentIndex;
      tile.classList.toggle("raw-drive-filmstrip-item--active", isCurrent);
      if (isCurrent) activeTile = tile;
    });
    if (activeTile && filmstripOpen) {
      activeTile.scrollIntoView({
        behavior: smooth ? "smooth" : "auto",
        block: "nearest",
        inline: "center"
      });
    }
  }

  function warmFilmstripFromIdb(folderItems) {
    const missing = [];
    for (const item of folderItems) {
      if (thumbCache.has(item.fileId) || fullCache.has(item.fileId)) continue;
      missing.push(item.fileId);
    }
    if (!missing.length) return;
    const t0 = performance.now();
    idbGetThumbsBatch(missing.slice(0, 120))
      .then((results) => {
        if (!modalState) return;
        for (const [fileId, stored] of results.entries()) {
          if (!stored || stored.unsupported || !stored.jpegBlob) continue;
          const match = folderItems.find((it) => it.fileId === fileId);
          if (isStaleHeifCacheRecord(stored, match?.filename || null)) continue;
          let entry = thumbCache.get(fileId);
          if (!entry) {
            entry = storedToThumbEntry(stored, match?.filename || null, t0);
            lruSet(thumbCache, fileId, entry, MAX_THUMB_CACHE, (evicted) => {
              if (evicted?.objectUrl && !isUrlUsedInFullCache(evicted.objectUrl)) {
                URL.revokeObjectURL(evicted.objectUrl);
              }
            });
          }
          updateFilmstripTile(fileId, entry);
        }
      })
      .catch(() => {});
  }

  function buildFilmstrip(folderItems, currentIndex) {
    const strip = document.createElement("div");
    strip.className = folderItems.length > 1 && filmstripOpen
      ? "raw-drive-filmstrip raw-drive-filmstrip--open"
      : "raw-drive-filmstrip";
    strip.setAttribute("aria-label", "Folder filmstrip");

    strip.addEventListener(
      "wheel",
      (e) => {
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          e.preventDefault();
          strip.scrollLeft += e.deltaY;
        }
      },
      { passive: false }
    );

    const tileMap = new Map();
    folderItems.forEach((item, idx) => {
      const tile = document.createElement("button");
      tile.type = "button";
      tile.className = idx === currentIndex
        ? "raw-drive-filmstrip-item raw-drive-filmstrip-item--active"
        : "raw-drive-filmstrip-item";
      tile.dataset.index = String(idx);
      tile.dataset.fileId = item.fileId;
      tile.title = item.filename || `Photo ${idx + 1}`;
      tile.addEventListener("click", () => jumpToFolderIndex(idx));

      const cached = thumbCache.get(item.fileId) || fullCache.get(item.fileId);
      if (cached?.objectUrl) {
        setFilmstripTileThumb(tile, cached.objectUrl);
      } else {
        const ph = document.createElement("span");
        ph.className = "raw-drive-filmstrip-placeholder";
        ph.textContent = getExtLabel(item.filename);
        tile.appendChild(ph);
      }

      const idxBadge = document.createElement("span");
      idxBadge.className = "raw-drive-filmstrip-idx";
      idxBadge.textContent = String(idx + 1);
      tile.appendChild(idxBadge);

      strip.appendChild(tile);
      tileMap.set(item.fileId, tile);
    });

    return { strip, tileMap };
  }

  function buildModalShell(folderItems, currentIndex, { allDriveItems = [], allDriveIndex = -1, fromDriveViewer = false, driveViewerSyncedFileId = null } = {}) {
    closeModal({ keepDriveViewer: true });

    const overlay = document.createElement("div");
    overlay.id = MODAL_ID;
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) closeModal();
    });

    const panel = document.createElement("div");
    panel.className = "raw-drive-panel";

    const header = document.createElement("div");
    header.className = "raw-drive-header";

    const titleWrap = document.createElement("div");
    titleWrap.className = "raw-drive-title-wrap";
    const titleEl = document.createElement("span");
    titleEl.className = "raw-drive-title";
    const counterEl = document.createElement("span");
    counterEl.className = "raw-drive-counter";
    const upgradingEl = document.createElement("span");
    upgradingEl.className = "raw-drive-upgrading";
    upgradingEl.style.display = "none";
    upgradingEl.textContent = "Loading full-res...";
    titleWrap.append(titleEl, counterEl, upgradingEl);

    const actions = document.createElement("div");
    actions.className = "raw-drive-actions";

    const makeBtn = (text, title, onClick) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "raw-drive-btn";
      b.textContent = text;
      b.title = title;
      b.addEventListener("click", onClick);
      return b;
    };

    const prevBtn = makeBtn("Prev", "Previous file (Left Arrow)", () => stepFolder(-1));
    const nextBtn = makeBtn("Next", "Next file (Right Arrow)", () => stepFolder(1));
    const rawOnlyBtn = makeBtn(
      "RAW Only",
      "RAW Only: On skips non-RAW files; Off follows Google Drive order",
      toggleRawOnlyNav
    );
    if (rawOnlyNav) rawOnlyBtn.classList.add("raw-drive-btn--active");
    const sep1 = document.createElement("span");
    sep1.className = "raw-drive-sep";
    const zoomFitBtn = makeBtn("Fit", "Fit to screen (0)", () => applyZoom("fit"));
    const zoom100Btn = makeBtn("100%", "Actual pixels 1:1 (Z)", () => applyZoom("100"));
    const zoom200Btn = makeBtn("200%", "Zoom 200% (+)", () => applyZoom("200"));
    const sep2 = document.createElement("span");
    sep2.className = "raw-drive-sep";
    const rotLeftBtn = makeBtn("↺", "Rotate 90° CCW (Shift+R)", () => rotateModal(-90));
    const rotRightBtn = makeBtn("↻", "Rotate 90° CW (R)", () => rotateModal(90));
    const sep3 = document.createElement("span");
    sep3.className = "raw-drive-sep";
    const downloadBtn = makeBtn("Save JPG", "Save decoded image locally as JPG (D)", triggerJpgDownload);
    const originalBtn = makeBtn("Original", "Download untouched original file from Drive (Shift+D)", triggerOriginalDownload);
    const filmstripBtn = makeBtn("Strip", "Toggle folder filmstrip (F)", toggleFilmstrip);
    if (folderItems.length < 2) {
      filmstripBtn.style.display = "none";
    } else if (filmstripOpen) {
      filmstripBtn.classList.add("raw-drive-btn--active");
    }
    const infoBtn = makeBtn("Info", "Show histogram, capture date & EXIF metadata (I)", toggleInfoDrawer);
    if (infoDrawerOpen) infoBtn.classList.add("raw-drive-btn--active");
    const closeBtn = makeBtn("Close", "Close preview (Esc)", () => closeModal());

    actions.append(
      prevBtn, nextBtn, rawOnlyBtn, sep1,
      zoomFitBtn, zoom100Btn, zoom200Btn, sep2,
      rotLeftBtn, rotRightBtn, sep3,
      downloadBtn, originalBtn, filmstripBtn, infoBtn, closeBtn
    );
    header.append(titleWrap, actions);

    const main = document.createElement("div");
    main.className = "raw-drive-main";

    const body = document.createElement("div");
    body.className = "raw-drive-body";
    const cleanupPan = wirePanHandlers(body);

    const resizeObserver = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          if (modalState && modalState.zoomMode === "fit" && modalState.rotation !== 0) {
            applyZoom("fit");
          }
        })
      : null;
    if (resizeObserver) resizeObserver.observe(body);

    const infoDrawer = document.createElement("aside");
    infoDrawer.className = infoDrawerOpen
      ? "raw-drive-info-drawer raw-drive-info-drawer--open"
      : "raw-drive-info-drawer";
    infoDrawer.setAttribute("aria-label", "Photo metadata details");

    main.append(body, infoDrawer);

    const { strip: filmstripEl, tileMap: filmstripTiles } = buildFilmstrip(folderItems, currentIndex);

    const prevArrow = document.createElement("button");
    prevArrow.type = "button";
    prevArrow.className = "raw-drive-nav-arrow raw-drive-nav-arrow--prev";
    prevArrow.textContent = "‹";
    prevArrow.title = "Previous (Left Arrow)";
    prevArrow.addEventListener("click", (e) => {
      e.stopPropagation();
      stepFolder(-1);
    });

    const nextArrow = document.createElement("button");
    nextArrow.type = "button";
    nextArrow.className = "raw-drive-nav-arrow raw-drive-nav-arrow--next";
    nextArrow.textContent = "›";
    nextArrow.title = "Next (Right Arrow)";
    nextArrow.addEventListener("click", (e) => {
      e.stopPropagation();
      stepFolder(1);
    });

    const footer = document.createElement("div");
    footer.className = "raw-drive-footer";
    const metaLeft = document.createElement("div");
    metaLeft.className = "raw-drive-meta-left";
    const exifEl = document.createElement("div");
    exifEl.className = "raw-drive-exif";
    footer.append(metaLeft, exifEl);

    panel.append(header, main, filmstripEl, footer);
    overlay.appendChild(panel);
    document.body.appendChild(overlay);
    document.addEventListener("keydown", onModalKeyDown, true);

    modalState = {
      overlay,
      titleEl,
      counterEl,
      upgradingEl,
      body,
      infoDrawer,
      filmstripEl,
      filmstripTiles,
      metaLeft,
      exifEl,
      rotateBadgeEl: null,
      zoomBadgeEl: null,
      zoomScale: null,
      histCanvas: null,
      histStatsEl: null,
      prevBtn,
      nextBtn,
      rawOnlyBtn,
      prevArrow,
      nextArrow,
      zoomFitBtn,
      zoom100Btn,
      zoom200Btn,
      rotLeftBtn,
      rotRightBtn,
      downloadBtn,
      originalBtn,
      filmstripBtn,
      infoBtn,
      folderItems,
      currentIndex,
      allDriveItems,
      allDriveIndex,
      openedFromDriveViewer: Boolean(fromDriveViewer),
      driveViewerSyncedFileId: fromDriveViewer ? driveViewerSyncedFileId : null,
      target: null,
      entry: null,
      stageEl: null,
      imgEl: null,
      zoomMode: "fit",
      rotation: 0,
      suppressNextClick: false,
      cleanupPan,
      resizeObserver
    };

    updateRawOnlyButtonUI();

    if (folderItems.length > 1) {
      warmFilmstripFromIdb(folderItems);
      requestAnimationFrame(() => updateFilmstripActive(false));
    }
  }

  function updateModalNavButtons() {
    if (!modalState) return;
    updateRawOnlyButtonUI();

    let hasPrev = false;
    let hasNext = false;
    let counterText = "";

    if (rawOnlyNav) {
      const total = modalState.folderItems.length;
      const idx = modalState.currentIndex;
      hasPrev = total > 1 && idx > 0;
      hasNext = total > 1 && idx >= 0 && idx < total - 1;
      counterText = total > 1 && idx >= 0 ? `${idx + 1} / ${total}` : "";
    } else {
      const allTotal = modalState.allDriveItems.length;
      const allIdx = modalState.allDriveIndex;
      if (allTotal > 1 && allIdx >= 0) {
        hasPrev = allIdx > 0;
        hasNext = allIdx < allTotal - 1;
        counterText = `${allIdx + 1} / ${allTotal}`;
      } else {
        const total = modalState.folderItems.length;
        const idx = modalState.currentIndex;
        hasPrev = total > 1 && idx > 0;
        hasNext = total > 1 && idx >= 0 && idx < total - 1;
        counterText = total > 1 && idx >= 0 ? `${idx + 1} / ${total}` : "";
      }

      const viewerRoot = findDriveNativeViewerRoot();
      if (viewerRoot && modalState.driveViewerSyncedFileId === modalState.target?.fileId) {
        if (!hasPrev && findDriveViewerControl(viewerRoot, "prev")) hasPrev = true;
        if (!hasNext && findDriveViewerControl(viewerRoot, "next")) hasNext = true;
      }
    }

    modalState.counterEl.textContent = counterText;
    modalState.prevBtn.disabled = !hasPrev;
    modalState.nextBtn.disabled = !hasNext;
    modalState.prevArrow.style.display = hasPrev ? "inline-flex" : "none";
    modalState.nextArrow.style.display = hasNext ? "inline-flex" : "none";
    updateFilmstripActive(true);
  }

  function renderExifTags(exifEl, exif) {
    exifEl.replaceChildren();
    if (!exif) return;

    const camera = exif.model
      ? exif.make && !exif.model.toLowerCase().startsWith(exif.make.toLowerCase())
        ? `${exif.make} ${exif.model}`
        : exif.model
      : exif.make;

    const items = [camera, exif.lens, exif.focalLength, exif.aperture, exif.exposure, exif.iso].filter(Boolean);
    for (const text of items) {
      const tag = document.createElement("span");
      tag.className = "raw-drive-tag";
      tag.textContent = text;
      exifEl.appendChild(tag);
    }
  }

  function renderModalEntry(entry, { isUpgrading = false, preserveZoom = false } = {}) {
    if (!modalState) return;
    const prevZoom = preserveZoom ? modalState.zoomMode : "fit";
    const prevScale = preserveZoom ? modalState.zoomScale : null;
    if (!preserveZoom) {
      modalState.rotation = 0;
    }
    modalState.entry = entry;
    modalState.upgradingEl.style.display = isUpgrading ? "inline-flex" : "none";
    modalState.downloadBtn.disabled = false;
    modalState.originalBtn.disabled = !modalState.target?.fileId;
    modalState.zoomFitBtn.disabled = false;
    modalState.zoom100Btn.disabled = false;
    modalState.zoom200Btn.disabled = false;
    modalState.rotLeftBtn.disabled = false;
    modalState.rotRightBtn.disabled = false;

    if (preserveZoom && modalState.imgEl && modalState.stageEl) {
      modalState.imgEl.src = entry.objectUrl;
      applyZoom(prevZoom, { scale: prevScale });
    } else {
      const stage = document.createElement("div");
      stage.className = "raw-drive-media-stage";

      const img = document.createElement("img");
      img.className = "raw-drive-media";
      img.src = entry.objectUrl;
      img.alt = modalState.target?.filename || "Preview";
      img.draggable = false;
      img.addEventListener("click", () => {
        if (!modalState) return;
        if (modalState.suppressNextClick) {
          modalState.suppressNextClick = false;
          return;
        }
        applyZoom(modalState.zoomMode === "fit" ? "100" : "fit");
      });

      stage.appendChild(img);
      modalState.stageEl = stage;
      modalState.imgEl = img;
      modalState.body.replaceChildren();
      modalState.body.append(modalState.prevArrow, modalState.nextArrow, stage);
      applyZoom("fit");
    }

    if (modalState.target?.fileId) {
      updateFilmstripTile(modalState.target.fileId, entry);
    }

    const sizePart = entry.previewByteLength
      ? `RAW ${formatBytes(entry.byteLength)} (JPEG ${formatBytes(entry.previewByteLength)})`
      : formatBytes(entry.byteLength);

    modalState.metaLeft.replaceChildren();
    const badge = document.createElement("span");
    badge.className = "raw-drive-tag";
    const displayFormat = resolveFormatLabel(modalState.target?.filename, entry.formatLabel);
    badge.textContent = isUpgrading ? `${displayFormat} Preview` : displayFormat;
    const rotBadge = document.createElement("span");
    rotBadge.className = "raw-drive-tag raw-drive-mono";
    rotBadge.style.display = "none";
    modalState.rotateBadgeEl = rotBadge;
    updateRotateBadge();
    const zoomBadge = document.createElement("span");
    zoomBadge.className = "raw-drive-tag raw-drive-mono";
    zoomBadge.style.display = "none";
    modalState.zoomBadgeEl = zoomBadge;
    updateZoomBadge();
    const details = document.createElement("span");
    details.className = "raw-drive-mono";
    details.textContent = `${entry.width} × ${entry.height} px  ·  ${sizePart}`;
    modalState.metaLeft.append(badge, rotBadge, zoomBadge, details);

    renderExifTags(modalState.exifEl, entry.exif);
    renderInfoDrawer(entry, modalState.target);
  }

  function renderModalStatus(message, { isError = false, retryTarget = null, showRetry = true } = {}) {
    if (!modalState) return;
    modalState.entry = null;
    modalState.stageEl = null;
    modalState.imgEl = null;
    modalState.rotation = 0;
    modalState.rotateBadgeEl = null;
    modalState.zoomBadgeEl = null;
    modalState.zoomScale = null;
    modalState.histCanvas = null;
    modalState.histStatsEl = null;
    modalState.upgradingEl.style.display = "none";
    modalState.body.classList.remove("raw-drive-body--zoomed", "raw-drive-body--dragging");
    modalState.downloadBtn.disabled = true;
    modalState.originalBtn.disabled = !modalState.target?.fileId;
    modalState.zoomFitBtn.disabled = true;
    modalState.zoom100Btn.disabled = true;
    modalState.zoom200Btn.disabled = true;
    modalState.rotLeftBtn.disabled = true;
    modalState.rotRightBtn.disabled = true;

    const box = document.createElement("div");
    box.className = "raw-drive-status-box";

    const text = document.createElement("div");
    text.className = isError ? "raw-drive-error" : "raw-drive-status";
    text.textContent = message;
    box.appendChild(text);

    if (isError) {
      const btnRow = document.createElement("div");
      btnRow.className = "raw-drive-status-actions";
      if (showRetry && retryTarget) {
        const retryBtn = document.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "raw-drive-btn";
        retryBtn.textContent = "Try Again";
        retryBtn.addEventListener("click", () => loadModalTarget(retryTarget));
        btnRow.appendChild(retryBtn);
      }
      if (modalState.target?.fileId) {
        const dlBtn = document.createElement("button");
        dlBtn.type = "button";
        dlBtn.className = "raw-drive-btn";
        dlBtn.textContent = "Download Original";
        dlBtn.addEventListener("click", triggerOriginalDownload);
        btnRow.appendChild(dlBtn);
      }
      if (btnRow.childElementCount > 0) {
        box.appendChild(btnRow);
      }
    }

    modalState.body.replaceChildren();
    modalState.body.append(modalState.prevArrow, modalState.nextArrow, box);
    modalState.metaLeft.textContent = "";
    modalState.exifEl.replaceChildren();
    modalState.infoDrawer.replaceChildren();
  }

  function predecodeUrl(objectUrl) {
    if (!objectUrl) return;
    const img = new Image();
    img.decoding = "async";
    img.src = objectUrl;
    if (typeof img.decode === "function") {
      img.decode().catch(() => {});
    }
  }

  function abortThumbRequest(fileId) {
    const reqId = activeThumbReqIds.get(fileId);
    if (!reqId) return;
    activeThumbReqIds.delete(fileId);
    sendRuntimeMessage({ type: "ABORT_MEDIA", requestIds: [reqId] }).catch(() => {});
  }

  function abortAllInFlightThumbs() {
    if (activeThumbReqIds.size === 0) return;
    activeThumbReqIds.clear();
    sendRuntimeMessage({ type: "ABORT_MEDIA", mode: "thumb" }).catch(() => {});
  }

  function prefetchNextInFolder() {
    if (!modalState) return;
    const offsets = [1, 2, -1];
    for (const offset of offsets) {
      if (prefetchInFlight.size >= MAX_CONCURRENT_MODAL_PREFETCH) break;
      const neighbor = modalState.folderItems[modalState.currentIndex + offset];
      if (!neighbor) continue;
      const { fileId } = neighbor;
      if (fullCache.has(fileId) || unsupportedFiles.has(fileId) || prefetchInFlight.has(fileId)) continue;

      prefetchInFlight.add(fileId);
      const thumbHint = thumbCache.get(fileId);
      const hint = thumbHint
        ? {
            fullJpegRange: thumbHint.fullJpegRange,
            rangeSupported: thumbHint.rangeSupported,
            exif: thumbHint.exif,
            formatLabel: thumbHint.formatLabel,
            totalBytes: thumbHint.byteLength,
            signature: thumbHint.signature
          }
        : {};

      sendRuntimeMessage({
          type: "FETCH_MEDIA",
          fileId,
          authUser: getAuthUser(),
          resourceKey: neighbor.resourceKey || getResourceKey(),
          mode: "full",
          hint
        })
        .then((res) =>
          res && res.ok ? responseToEntry(res, { forGridThumb: false, filename: neighbor.filename }) : null
        )
        .then((entry) => {
          if (!entry) return;
          predecodeUrl(entry.objectUrl);
          lruSet(fullCache, fileId, entry, MAX_FULL_CACHE, (evicted) => {
            if (evicted?.objectUrl && !isUrlUsedInThumbCache(evicted.objectUrl)) {
              URL.revokeObjectURL(evicted.objectUrl);
            }
          });
          updateFilmstripTile(fileId, entry);
        })
        .catch(() => {})
        .finally(() => {
          prefetchInFlight.delete(fileId);
          if (modalState) prefetchNextInFolder();
        });
    }
  }

  async function loadModalTarget(target) {
    if (!modalState || !target) return;
    abortModalRequest();
    const seq = ++requestSeq;
    const t0 = performance.now();
    modalState.target = target;
    modalState.titleEl.textContent = target.filename || `File ${target.fileId}`;
    updateModalNavButtons();

    const authUser = getAuthUser();
    const resourceKey = target.resourceKey || getResourceKey();
    console.log(`${LOG_PREFIX}[Stage 1] Opening file`, {
      fileId: target.fileId,
      source: target.source,
      filename: target.filename,
      hasResourceKey: Boolean(resourceKey)
    });

    // 0. Known unsupported file (e.g., Canon HDR PQ CR3) -> instant friendly explanation
    const knownUnsupported = unsupportedFiles.get(target.fileId);
    if (knownUnsupported) {
      renderModalStatus(knownUnsupported.reason, { isError: true, showRetry: false });
      return;
    }

    // 1. Instant hit from full-res LRU cache (0 ms)
    const cachedFull = lruGet(fullCache, target.fileId);
    if (cachedFull) {
      renderModalEntry(cachedFull, { isUpgrading: false });
      prefetchNextInFolder();
      return;
    }

    // 2. Instant first-paint from Grid thumbCache if available (0 ms!), then upgrade to full-res
    const cachedThumb = lruGet(thumbCache, target.fileId);
    let hint = {};
    let hasPaintedQuick = false;

    if (cachedThumb) {
      hint = {
        fullJpegRange: cachedThumb.fullJpegRange,
        rangeSupported: cachedThumb.rangeSupported,
        exif: cachedThumb.exif,
        formatLabel: cachedThumb.formatLabel,
        totalBytes: cachedThumb.byteLength,
        signature: cachedThumb.signature
      };
      renderModalEntry(cachedThumb, { isUpgrading: true });
      hasPaintedQuick = true;
    } else {
      renderModalStatus("Loading preview from Google Drive...");
      try {
        const quickReqId = `modal-quick-${seq}-${target.fileId}`;
        activeModalReqId = quickReqId;
        const quickRes = await sendRuntimeMessage({
          type: "FETCH_MEDIA",
          fileId: target.fileId,
          authUser,
          resourceKey,
          mode: "quick",
          requestId: quickReqId
        });
        if (activeModalReqId === quickReqId) activeModalReqId = null;

        if (seq !== requestSeq || !modalState) return;

        if (quickRes && quickRes.ok) {
          const entry = await responseToEntry(quickRes, { forGridThumb: false, filename: target.filename });
          if (seq !== requestSeq || !modalState) {
            URL.revokeObjectURL(entry.objectUrl);
            return;
          }

          if (entry.isAlreadyFull) {
            lruSet(fullCache, target.fileId, entry, MAX_FULL_CACHE, (evicted) => {
              if (evicted?.objectUrl && !isUrlUsedInThumbCache(evicted.objectUrl)) {
                URL.revokeObjectURL(evicted.objectUrl);
              }
            });
            renderModalEntry(entry, { isUpgrading: false });
            prefetchNextInFolder();
            return;
          }

          hint = {
            fullJpegRange: entry.fullJpegRange,
            rangeSupported: entry.rangeSupported,
            exif: entry.exif,
            formatLabel: entry.formatLabel,
            totalBytes: entry.byteLength,
            signature: entry.signature
          };
          renderModalEntry(entry, { isUpgrading: true });
          hasPaintedQuick = true;
          console.log(`${LOG_PREFIX}[Stage 4] Fast preview painted in ${Math.round(performance.now() - t0)} ms`);
        } else if (quickRes && quickRes.permanentUnsupported) {
          unsupportedFiles.set(target.fileId, {
            label: quickRes.isHdrPq ? "HDR PQ" : "No Preview",
            reason: quickRes.error
          });
          renderModalStatus(quickRes.error, { isError: true, showRetry: false });
          return;
        } else if (quickRes && quickRes.noQuickPreview) {
          hint = {
            fullJpegRange: quickRes.fullJpegRange,
            rangeSupported: quickRes.rangeSupported,
            exif: quickRes.exif,
            formatLabel: quickRes.formatLabel,
            totalBytes: quickRes.totalBytes
          };
        } else if (quickRes && !quickRes.ok) {
          recordDiagnosticError("modal-quick", quickRes.error, target);
          renderModalStatus(quickRes.error, { isError: true, retryTarget: target });
          return;
        }
      } catch (err) {
        console.warn(`${LOG_PREFIX}[Stage 3] Quick probe error:`, err);
      }
    }

    if (!hasPaintedQuick) {
      renderModalStatus("Loading full-resolution preview...");
    }

    try {
      const fullReqId = `modal-full-${seq}-${target.fileId}`;
      activeModalReqId = fullReqId;
      const fullRes = await sendRuntimeMessage({
        type: "FETCH_MEDIA",
        fileId: target.fileId,
        authUser,
        resourceKey,
        mode: "full",
        hint,
        requestId: fullReqId
      });
      if (activeModalReqId === fullReqId) activeModalReqId = null;

      if (seq !== requestSeq || !modalState) return;

      if (!fullRes || !fullRes.ok) {
        if (fullRes && fullRes.permanentUnsupported) {
          unsupportedFiles.set(target.fileId, {
            label: fullRes.isHdrPq ? "HDR PQ" : "No Preview",
            reason: fullRes.error
          });
        }
        if (hasPaintedQuick) {
          modalState.upgradingEl.style.display = "none";
          return;
        }
        const errMsg = fullRes?.error || "Couldn't load this file from Google Drive. Please try again.";
        recordDiagnosticError("modal-full", errMsg, target);
        console.error(`${LOG_PREFIX}[Stage 3] Fetch failed`, errMsg);
        renderModalStatus(errMsg, {
          isError: true,
          retryTarget: target,
          showRetry: !(fullRes && fullRes.permanentUnsupported)
        });
        return;
      }

      const fullEntry = await responseToEntry(fullRes, { forGridThumb: false, filename: target.filename });
      if (seq !== requestSeq || !modalState) {
        URL.revokeObjectURL(fullEntry.objectUrl);
        return;
      }

      lruSet(fullCache, target.fileId, fullEntry, MAX_FULL_CACHE, (evicted) => {
        if (evicted?.objectUrl && !isUrlUsedInThumbCache(evicted.objectUrl)) {
          URL.revokeObjectURL(evicted.objectUrl);
        }
      });

      console.log(`${LOG_PREFIX}[Stage 4] Full-res ready in ${Math.round(performance.now() - t0)} ms`, {
        format: fullEntry.formatLabel,
        width: fullEntry.width,
        height: fullEntry.height
      });

      renderModalEntry(fullEntry, { isUpgrading: false, preserveZoom: hasPaintedQuick });
      prefetchNextInFolder();
    } catch (err) {
      if (seq !== requestSeq || !modalState) return;
      if (hasPaintedQuick) {
        modalState.upgradingEl.style.display = "none";
        return;
      }
      const errMsg = err instanceof Error ? err.message : "Something went wrong while decoding this photo.";
      recordDiagnosticError("modal-decode", errMsg, target);
      console.error(`${LOG_PREFIX}[Stage 4] Decode error`, err);
      renderModalStatus(errMsg, { isError: true, retryTarget: target });
    }
  }

  function openPreviewForTarget(target, { fromDriveViewer = false } = {}) {
    if (!target) return;
    // Free up all network slots immediately so the lightbox opens at full speed
    abortAllInFlightThumbs();
    const allDriveItems = collectAllDriveFiles();
    const folderItems = collectFolderItems();
    let idx = folderItems.findIndex((item) => item.fileId === target.fileId);
    if (idx === -1) {
      folderItems.unshift({
        fileId: target.fileId,
        resourceKey: target.resourceKey || getResourceKey(),
        filename: target.filename,
        isSupported: true,
        source: target.source
      });
      idx = 0;
    }
    const allDriveIndex = allDriveItems.findIndex((item) => item.fileId === target.fileId);
    const hasOpenDriveViewer = fromDriveViewer || Boolean(findDriveNativeViewerRoot());
    buildModalShell(folderItems, idx, {
      allDriveItems,
      allDriveIndex,
      fromDriveViewer: hasOpenDriveViewer,
      driveViewerSyncedFileId: hasOpenDriveViewer ? target.fileId : null
    });
    loadModalTarget(target);
  }

  // --- Inline Grid & List View Thumbnails (Virtual-Scroll Resilient + Viewport-Priority Queue) ---

  function resolveVisualTarget(idNode) {
    let el = idNode;
    for (let depth = 0; depth < 4 && el; depth++) {
      const r = el.getBoundingClientRect();
      if (r.width >= 130 && r.width <= 440 && r.height >= 120 && r.height <= 420) {
        return { el, kind: "grid" };
      }
      const isRowRole =
        el.tagName === "TR" ||
        el.getAttribute("role") === "row" ||
        el.getAttribute("role") === "listitem";
      if (r.height >= 28 && r.height <= 80 && ((isRowRole && r.width >= 320) || r.width > 450)) {
        return { el, kind: "list" };
      }
      el = el.parentElement;
    }
    return null;
  }

  function findGridThumbSlot(card) {
    const cardRect = card.getBoundingClientRect();
    if (cardRect.width < 130 || cardRect.height < 120) return null;

    let bestInsetBox = null;
    let bestInsetArea = Infinity;
    let bestAnyBox = null;
    let bestAnyArea = Infinity;

    const divs = card.querySelectorAll("div");
    for (const div of divs) {
      if (div.classList.contains("raw-drive-thumb-layer")) continue;
      const r = div.getBoundingClientRect();
      if (r.width < cardRect.width * 0.7) continue;
      if (r.height < 75) continue;
      if (r.top < cardRect.top + 28) continue;
      if (r.bottom > cardRect.bottom + 2) continue;

      const area = r.width * r.height;
      const isInsetFromEdges =
        r.left >= cardRect.left + 4 &&
        r.right <= cardRect.right - 4 &&
        r.bottom <= cardRect.bottom - 4;

      if (isInsetFromEdges) {
        if (area < bestInsetArea) {
          bestInsetArea = area;
          bestInsetBox = div;
        }
      } else if (area < bestAnyArea) {
        bestAnyArea = area;
        bestAnyBox = div;
      }
    }

    if (bestInsetBox) {
      return { host: bestInsetBox, mode: "exact" };
    }
    if (bestAnyBox) {
      const cs = window.getComputedStyle(bestAnyBox);
      const padLeft = parseFloat(cs.paddingLeft) || 0;
      const padRight = parseFloat(cs.paddingRight) || 0;
      const padBottom = parseFloat(cs.paddingBottom) || 0;
      const padTop = parseFloat(cs.paddingTop) || 0;
      if (padLeft >= 4 || padRight >= 4 || padBottom >= 4) {
        return {
          host: bestAnyBox,
          mode: "padded",
          insets: { top: padTop, right: padRight, bottom: padBottom, left: padLeft }
        };
      }
      return { host: bestAnyBox, mode: "inset" };
    }
    return { host: card, mode: "card-fallback" };
  }

  function findListThumbSlot(row) {
    const rowRect = row.getBoundingClientRect();
    if (rowRect.width < 320 || rowRect.height < 28 || rowRect.height > 80) return null;

    const icons = row.querySelectorAll("svg, img:not(.raw-drive-grid-thumb)");
    for (const icon of icons) {
      if (icon.closest('[role="checkbox"], [aria-checked], button')) continue;
      const r = icon.getBoundingClientRect();
      if (r.width < 14 || r.width > 36 || r.height < 14 || r.height > 36) continue;
      if (r.left - rowRect.left > 120 || r.left < rowRect.left - 2) continue;

      const parent = icon.parentElement;
      if (!parent) continue;
      const pr = parent.getBoundingClientRect();
      if (pr.width <= 48 && pr.height <= 48 && pr.width >= 16 && pr.height >= 16) {
        return { host: parent, centered: true };
      }
      if (pr.width > 48 && pr.height <= 80) {
        const left = Math.max(0, Math.round(r.left - pr.left + (r.width - 26) / 2));
        const top = Math.max(0, Math.round(r.top - pr.top + (r.height - 26) / 2));
        return { host: parent, centered: false, left, top };
      }
    }
    return null;
  }

  function applyGridSlotStyling(layer, slot, isInfoOnly = false) {
    if (slot.mode === "card-fallback") {
      layer.classList.add("raw-drive-thumb-layer--card-fallback");
    } else if (slot.mode === "inset") {
      layer.classList.add("raw-drive-thumb-layer--inset");
    } else if (slot.mode === "padded" && slot.insets) {
      layer.style.top = `${slot.insets.top}px`;
      layer.style.right = `${slot.insets.right}px`;
      layer.style.bottom = `${slot.insets.bottom}px`;
      layer.style.left = `${slot.insets.left}px`;
    }

    if (!isInfoOnly) {
      try {
        const cs = window.getComputedStyle(slot.host);
        if (cs.borderRadius && cs.borderRadius !== "0px") {
          layer.style.borderRadius = cs.borderRadius;
        }
        const bg = cs.backgroundColor;
        if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") {
          layer.style.backgroundColor = bg;
        }
      } catch {
        // Keep CSS defaults
      }
    }
  }

  function removeThumbOverlayFromVisual(visual) {
    if (!visual?.el) return;
    visual.el.querySelectorAll(".raw-drive-thumb-layer").forEach((el) => el.remove());
  }

  function applyThumbToCard(idNode, thumbEntry, filename) {
    if (!idNode || !idNode.isConnected) return;
    const visual = resolveVisualTarget(idNode);
    if (!visual) return;

    // Never cover Google Drive's own native preview (e.g. .HIF / .JPG / native thumbnails)
    if (cardAlreadyHasNativePreview(visual)) {
      removeThumbOverlayFromVisual(visual);
      return;
    }
    if (visual.el.querySelector(".raw-drive-thumb-layer")) return;

    if (visual.kind === "list") {
      const slot = findListThumbSlot(visual.el);
      if (!slot) return;
      slot.host.classList.add("raw-drive-thumb-host");

      const layer = document.createElement("div");
      layer.className = slot.centered
        ? "raw-drive-thumb-layer raw-drive-thumb-layer--list raw-drive-thumb-layer--list-centered"
        : "raw-drive-thumb-layer raw-drive-thumb-layer--list";
      if (!slot.centered) {
        layer.style.left = `${slot.left}px`;
        layer.style.top = `${slot.top}px`;
      }

      const img = document.createElement("img");
      img.className = "raw-drive-grid-thumb";
      img.decoding = "sync";
      img.src = thumbEntry.objectUrl;
      img.alt = "";

      layer.appendChild(img);
      slot.host.appendChild(layer);
      return;
    }

    const slot = findGridThumbSlot(visual.el);
    if (!slot) return;

    slot.host.classList.add("raw-drive-thumb-host");

    const layer = document.createElement("div");
    layer.className = "raw-drive-thumb-layer";
    applyGridSlotStyling(layer, slot, false);

    const img = document.createElement("img");
    img.className = "raw-drive-grid-thumb";
    img.decoding = "sync";
    img.src = thumbEntry.objectUrl;
    img.alt = "";

    const badge = document.createElement("span");
    badge.className = "raw-drive-thumb-badge";
    badge.textContent = resolveFormatLabel(filename, thumbEntry.formatLabel);

    layer.append(img, badge);
    slot.host.appendChild(layer);
  }

  function applyUnsupportedBadgeToCard(idNode, info) {
    if (!idNode || !idNode.isConnected) return;
    const visual = resolveVisualTarget(idNode);
    if (!visual || visual.kind !== "grid") return;
    if (cardAlreadyHasNativePreview(visual)) {
      removeThumbOverlayFromVisual(visual);
      return;
    }
    if (visual.el.querySelector(".raw-drive-thumb-layer")) return;

    const slot = findGridThumbSlot(visual.el);
    if (!slot) return;

    slot.host.classList.add("raw-drive-thumb-host");
    const layer = document.createElement("div");
    layer.className = "raw-drive-thumb-layer raw-drive-thumb-layer--info";
    applyGridSlotStyling(layer, slot, true);

    const badge = document.createElement("span");
    badge.className = "raw-drive-thumb-badge raw-drive-thumb-badge--muted";
    badge.textContent = info.label || "HDR PQ";
    layer.appendChild(badge);
    slot.host.appendChild(layer);
  }

  function isStaleHeifCacheRecord(stored, filename) {
    if (!stored || stored.unsupported) return false;
    const fmt = (stored.formatLabel || getExtLabel(filename) || "").toUpperCase();
    return (fmt === "HEIC" || fmt === "HEIF" || fmt === "HIF") && !stored.hdrToneV1;
  }

  function storedToThumbEntry(stored, filename, t0) {
    return {
      jpegBlob: stored.jpegBlob,
      objectUrl: URL.createObjectURL(stored.jpegBlob),
      width: stored.width,
      height: stored.height,
      formatLabel: resolveFormatLabel(filename, stored.formatLabel || "RAW"),
      byteLength: stored.byteLength,
      previewByteLength: stored.previewByteLength,
      exif: stored.exif || {},
      jpegHasOrientation: true,
      fullJpegRange: stored.fullJpegRange || null,
      rangeSupported: stored.rangeSupported,
      isAlreadyFull: false,
      signature: stored.signature,
      decodeMs: Math.round(performance.now() - t0)
    };
  }

  // Fast batched IndexedDB pre-warm (single readonly transaction, outside network concurrency slots!)
  function warmBatchFromIdb(items) {
    const toCheck = [];
    const filenameById = new Map();
    for (const item of items) {
      const { fileId, filename } = item;
      if (
        !fileId ||
        thumbCache.has(fileId) ||
        unsupportedFiles.has(fileId) ||
        idbChecking.has(fileId) ||
        idbCheckedMiss.has(fileId) ||
        filenameById.has(fileId)
      ) {
        continue;
      }
      idbChecking.add(fileId);
      filenameById.set(fileId, filename);
      toCheck.push(fileId);
    }

    if (toCheck.length === 0) return;

    const t0 = performance.now();
    idbGetThumbsBatch(toCheck)
      .then((results) => {
        for (const fileId of toCheck) {
          const stored = results.get(fileId);
          const filename = filenameById.get(fileId);
          if (!stored) {
            idbCheckedMiss.add(fileId);
            continue;
          }
          if (stored.unsupported) {
            const info = {
              label: stored.isHdrPq ? "HDR PQ" : "No Preview",
              reason: stored.reason || "No embedded JPEG preview."
            };
            unsupportedFiles.set(fileId, info);
            visibleCards.delete(fileId);
            prefetchCards.delete(fileId);
            document.querySelectorAll(`[data-id="${CSS.escape(fileId)}"]`).forEach((el) => {
              applyUnsupportedBadgeToCard(el, info);
            });
            continue;
          }
          if (stored.jpegBlob && !isStaleHeifCacheRecord(stored, filename)) {
            const entry = storedToThumbEntry(stored, filename, t0);
            predecodeUrl(entry.objectUrl);
            lruSet(thumbCache, fileId, entry, MAX_THUMB_CACHE, (evicted) => {
              if (evicted?.objectUrl && !isUrlUsedInFullCache(evicted.objectUrl)) {
                URL.revokeObjectURL(evicted.objectUrl);
              }
            });
            visibleCards.delete(fileId);
            prefetchCards.delete(fileId);
            document.querySelectorAll(`[data-id="${CSS.escape(fileId)}"]`).forEach((el) => {
              applyThumbToCard(el, entry, filename);
            });
          }
        }
      })
      .catch(() => {
        for (const fileId of toCheck) {
          idbCheckedMiss.add(fileId);
        }
      })
      .finally(() => {
        for (const fileId of toCheck) {
          idbChecking.delete(fileId);
        }
        pumpThumbQueue();
      });
  }

  async function fetchThumbEntry(fileId, filename = null, requestId = null, resourceKey = null) {
    const t0 = performance.now();

    // 1. Check persistent IndexedDB cache first if not already checked (~2 ms, zero network!)
    if (!idbCheckedMiss.has(fileId)) {
      const stored = await idbGetThumb(fileId);
      if (stored) {
        if (stored.unsupported) {
          const err = new Error(stored.reason || "No embedded JPEG preview.");
          err.permanentUnsupported = true;
          err.isHdrPq = Boolean(stored.isHdrPq);
          throw err;
        }
        if (stored.jpegBlob && !isStaleHeifCacheRecord(stored, filename)) {
          return storedToThumbEntry(stored, filename, t0);
        }
      }
      idbCheckedMiss.add(fileId);
    }

    // 2. Fast 128 KB network probe (THMB + full EXIF)
    const response = await sendRuntimeMessage({
      type: "FETCH_MEDIA",
      fileId,
      authUser: getAuthUser(),
      resourceKey: resourceKey || getResourceKey(),
      mode: "thumb",
      requestId
    });

    if (!response || !response.ok) {
      const err = new Error(response?.error || "Thumbnail fetch failed");
      err.aborted = Boolean(response?.aborted);
      err.permanentUnsupported = Boolean(response?.permanentUnsupported);
      err.isHdrPq = Boolean(response?.isHdrPq);
      if (err.permanentUnsupported) {
        idbCheckedMiss.delete(fileId);
        idbPutThumb({
          fileId,
          unsupported: true,
          isHdrPq: err.isHdrPq,
          label: err.isHdrPq ? "HDR PQ" : "No Preview",
          reason: err.message
        });
      }
      throw err;
    }

    const entry = await responseToEntry(response, { forGridThumb: true, filename });
    idbCheckedMiss.delete(fileId);
    idbPutThumb({
      fileId,
      unsupported: false,
      hdrToneV1: true,
      jpegBlob: entry.jpegBlob,
      width: entry.width,
      height: entry.height,
      formatLabel: entry.formatLabel,
      byteLength: entry.byteLength,
      previewByteLength: entry.previewByteLength,
      exif: entry.exif,
      fullJpegRange: entry.fullJpegRange,
      rangeSupported: entry.rangeSupported,
      signature: entry.signature
    });

    console.log(`${LOG_PREFIX}[Thumb] Ready in ${Math.round(performance.now() - t0)} ms`, {
      fileId,
      format: entry.formatLabel,
      dims: `${entry.width}x${entry.height}`
    });
    return entry;
  }

  function viewportDistanceScore(idNode) {
    const r = idNode.getBoundingClientRect();
    const vh = window.innerHeight;
    if (r.bottom >= 0 && r.top <= vh) {
      // Inside viewport: load top-to-bottom, left-to-right
      return Math.max(0, r.top) + Math.max(0, r.left) * 0.01;
    }
    if (r.top > vh) {
      // Below viewport: nearest row first
      return r.top - vh;
    }
    // Above viewport: slightly lower priority than below-viewport scroll-ahead
    return (0 - r.bottom) * 1.4;
  }

  function pickClosestFromMap(map) {
    let best = null;
    let bestScore = Infinity;

    for (const [fileId, item] of map.entries()) {
      if (!item.idNode.isConnected) {
        map.delete(fileId);
        continue;
      }
      if (thumbInFlight.has(fileId) || idbChecking.has(fileId)) continue;
      if (thumbCache.has(fileId)) {
        applyThumbToCard(item.idNode, lruGet(thumbCache, fileId), item.filename);
        map.delete(fileId);
        continue;
      }
      if (unsupportedFiles.has(fileId)) {
        applyUnsupportedBadgeToCard(item.idNode, unsupportedFiles.get(fileId));
        map.delete(fileId);
        continue;
      }
      const score = viewportDistanceScore(item.idNode);
      if (score < bestScore) {
        bestScore = score;
        best = {
          fileId,
          idNode: item.idNode,
          filename: item.filename,
          resourceKey: item.resourceKey || null
        };
      }
    }
    return best;
  }

  function pickNextThumbJob() {
    // Tier 1: Visible cards ALWAYS take top priority (up to MAX_CONCURRENT_THUMBS)
    const visibleJob = pickClosestFromMap(visibleCards);
    if (visibleJob) return visibleJob;

    // Tier 2: Lookahead overscan cards (gentle concurrency so scrolling stays snappy)
    if (activeThumbJobs < MAX_CONCURRENT_PREFETCH_THUMBS) {
      return pickClosestFromMap(prefetchCards);
    }
    return null;
  }

  function pumpThumbQueue() {
    if (!thumbsEnabled || modalState) return;

    while (activeThumbJobs < MAX_CONCURRENT_THUMBS) {
      const job = pickNextThumbJob();
      if (!job) break;

      const { fileId, filename, resourceKey } = job;
      const requestId = `thumb-${++thumbReqSeq}`;
      thumbInFlight.add(fileId);
      activeThumbReqIds.set(fileId, requestId);
      activeThumbJobs++;

      fetchThumbEntry(fileId, filename, requestId, resourceKey)
        .then((entry) => {
          predecodeUrl(entry.objectUrl);
          lruSet(thumbCache, fileId, entry, MAX_THUMB_CACHE, (evicted) => {
            if (evicted?.objectUrl && !isUrlUsedInFullCache(evicted.objectUrl)) {
              URL.revokeObjectURL(evicted.objectUrl);
            }
          });
          visibleCards.delete(fileId);
          prefetchCards.delete(fileId);
          document.querySelectorAll(`[data-id="${CSS.escape(fileId)}"]`).forEach((el) => {
            applyThumbToCard(el, entry, filename);
          });
        })
        .catch((err) => {
          if (err && err.aborted) {
            return;
          }
          visibleCards.delete(fileId);
          prefetchCards.delete(fileId);
          if (err && err.permanentUnsupported) {
            const info = {
              label: err.isHdrPq ? "HDR PQ" : "No Preview",
              reason: err.message
            };
            unsupportedFiles.set(fileId, info);
            document.querySelectorAll(`[data-id="${CSS.escape(fileId)}"]`).forEach((el) => {
              applyUnsupportedBadgeToCard(el, info);
            });
          } else {
            recordDiagnosticError("thumb", err?.message || String(err), { fileId, filename });
            console.warn(`${LOG_PREFIX}[Thumb] Skipped for ${fileId}:`, err.message || err);
          }
        })
        .finally(() => {
          if (activeThumbReqIds.get(fileId) === requestId) {
            activeThumbReqIds.delete(fileId);
          }
          thumbInFlight.delete(fileId);
          activeThumbJobs--;
          pumpThumbQueue();
        });
    }
  }

  // Tier 1 Observer: Visible viewport cards (high priority)
  const thumbObserver = new IntersectionObserver(
    (entries) => {
      const idbBatch = [];
      for (const entry of entries) {
        const idNode = entry.target;
        const target = extractTargetFromCard(idNode);
        if (!target) continue;

        if (entry.isIntersecting) {
          const visual = resolveVisualTarget(idNode);
          if (visual && cardAlreadyHasNativePreview(visual)) {
            removeThumbOverlayFromVisual(visual);
            visibleCards.delete(target.fileId);
            prefetchCards.delete(target.fileId);
            continue;
          }
          // Always re-apply immediately if already cached (handles Drive's virtualized DOM re-creation!)
          const cached = lruGet(thumbCache, target.fileId);
          if (cached) {
            applyThumbToCard(idNode, cached, target.filename);
            continue;
          }
          const unsup = unsupportedFiles.get(target.fileId);
          if (unsup) {
            applyUnsupportedBadgeToCard(idNode, unsup);
            continue;
          }
          prefetchCards.delete(target.fileId);
          visibleCards.set(target.fileId, {
            idNode,
            filename: target.filename,
            resourceKey: target.resourceKey || null
          });
          idbBatch.push(target);
        } else {
          visibleCards.delete(target.fileId);
        }
      }
      if (idbBatch.length) warmBatchFromIdb(idbBatch);
      pumpThumbQueue();
    },
    { rootMargin: VISIBLE_ROOT_MARGIN }
  );

  // Tier 2 Observer: Lookahead overscan zone (~6-8 rows ahead, ~3 rows above)
  const prefetchObserver = new IntersectionObserver(
    (entries) => {
      const idbBatch = [];
      for (const entry of entries) {
        const idNode = entry.target;
        const target = extractTargetFromCard(idNode);
        if (!target) continue;

        if (entry.isIntersecting) {
          const visual = resolveVisualTarget(idNode);
          if (visual && cardAlreadyHasNativePreview(visual)) {
            removeThumbOverlayFromVisual(visual);
            visibleCards.delete(target.fileId);
            prefetchCards.delete(target.fileId);
            continue;
          }
          const cached = lruGet(thumbCache, target.fileId);
          if (cached) {
            applyThumbToCard(idNode, cached, target.filename);
            continue;
          }
          const unsup = unsupportedFiles.get(target.fileId);
          if (unsup) {
            applyUnsupportedBadgeToCard(idNode, unsup);
            continue;
          }
          if (!visibleCards.has(target.fileId)) {
            prefetchCards.set(target.fileId, {
              idNode,
              filename: target.filename,
              resourceKey: target.resourceKey || null
            });
          }
          idbBatch.push(target);
        } else {
          prefetchCards.delete(target.fileId);
          // Cancel in-flight fetch if user fling-scrolled far past this card
          if (!visibleCards.has(target.fileId)) {
            abortThumbRequest(target.fileId);
          }
        }
      }
      if (idbBatch.length) warmBatchFromIdb(idbBatch);
      pumpThumbQueue();
    },
    { rootMargin: PREFETCH_ROOT_MARGIN }
  );

  function isDriveNativeThumbImg(img) {
    const src = img.currentSrc || img.getAttribute("src") || "";
    if (!src) return false;
    if (
      src.includes("drive-thirdparty.googleusercontent.com") ||
      src.includes("ssl.gstatic.com") ||
      src.includes("fonts.gstatic.com") ||
      src.includes("/icons/")
    ) {
      return false;
    }
    return (
      src.includes("googleusercontent.com") ||
      src.includes("drive.google.com/thumbnail") ||
      src.startsWith("blob:") ||
      src.startsWith("data:image/")
    );
  }

  function cardAlreadyHasNativePreview(visual) {
    if (visual.kind === "list") {
      const imgs = visual.el.querySelectorAll("img:not(.raw-drive-grid-thumb)");
      for (const img of imgs) {
        if (img.complete && img.naturalWidth >= 60 && isDriveNativeThumbImg(img)) {
          return true;
        }
      }
      return false;
    }
    const card = visual.el;
    const cardRect = card.getBoundingClientRect();
    const imgs = card.querySelectorAll("img:not(.raw-drive-grid-thumb)");
    for (const img of imgs) {
      const r = img.getBoundingClientRect();
      // Ignore the small file-type icon in the card header
      if (r.top < cardRect.top + 20 && r.height <= 36) continue;
      if (r.width > 0 && r.width <= 36 && r.height > 0 && r.height <= 36) continue;

      // 1. Loaded native thumbnail (supports BOTH portrait and landscape aspect ratios)
      if (img.complete && img.naturalWidth >= 40 && img.naturalHeight >= 40) {
        if (Math.max(r.width, r.height) >= 50) {
          return true;
        }
      }

      // 2. Native Drive thumbnail still loading — defer to Drive instead of racing to overwrite it
      if (!img.complete && isDriveNativeThumbImg(img)) {
        if (!img.dataset.rawDriveNativeWatched) {
          img.dataset.rawDriveNativeWatched = "1";
          const onSettled = () => {
            setTimeout(() => {
              reattachCachedThumbs();
              scanGridCardsForThumbs();
            }, 60);
          };
          img.addEventListener("load", onSettled, { once: true });
          img.addEventListener("error", onSettled, { once: true });
        }
        return true;
      }
    }

    // 3. Fallback check if Drive renders a native preview via inline CSS background-image
    const styled = card.querySelectorAll('[style*="background-image"]');
    for (const el of styled) {
      const bg = el.style.backgroundImage || "";
      if (!bg || (!bg.includes("googleusercontent.com") && !bg.includes("drive.google.com/thumbnail"))) continue;
      if (bg.includes("drive-thirdparty") || bg.includes("gstatic.com")) continue;
      const r = el.getBoundingClientRect();
      if (Math.max(r.width, r.height) >= 50 && r.top >= cardRect.top + 20) {
        return true;
      }
    }
    return false;
  }

  // Ultra-fast cached-only re-attachment on animation frame (prevents flicker when Drive recycles card DOM)
  function reattachCachedThumbs() {
    if (!thumbsEnabled || (thumbCache.size === 0 && unsupportedFiles.size === 0)) return;
    const nodes = document.querySelectorAll("[data-id]");
    for (const idNode of nodes) {
      const fileId = idNode.getAttribute("data-id");
      if (!fileId) continue;
      const cached = thumbCache.get(fileId);
      const unsup = cached ? null : unsupportedFiles.get(fileId);
      if (!cached && !unsup) continue;

      const visual = resolveVisualTarget(idNode);
      if (!visual) continue;

      if (cardAlreadyHasNativePreview(visual)) {
        removeThumbOverlayFromVisual(visual);
        continue;
      }
      if (visual.el.querySelector(".raw-drive-thumb-layer")) continue;

      if (cached) {
        applyThumbToCard(idNode, cached, extractTargetFromCard(idNode)?.filename || null);
      } else if (unsup) {
        applyUnsupportedBadgeToCard(idNode, unsup);
      }
    }
  }

  function scanGridCardsForThumbs() {
    if (!thumbsEnabled) return;
    const nodes = document.querySelectorAll("[data-id]");
    const idbBatch = [];
    for (const idNode of nodes) {
      const target = extractTargetFromCard(idNode);
      if (!target) continue;

      const visual = resolveVisualTarget(idNode);
      if (!visual) continue;

      // Never overwrite cards where Google Drive provides a native thumbnail (e.g. .HIF)
      if (cardAlreadyHasNativePreview(visual)) {
        removeThumbOverlayFromVisual(visual);
        visibleCards.delete(target.fileId);
        prefetchCards.delete(target.fileId);
        continue;
      }

      // Always check actual DOM presence of `.raw-drive-thumb-layer` (Drive wipes inner HTML on scroll!)
      if (visual.el.querySelector(".raw-drive-thumb-layer")) continue;

      const cached = lruGet(thumbCache, target.fileId);
      if (cached) {
        applyThumbToCard(idNode, cached, target.filename);
        continue;
      }

      const unsup = unsupportedFiles.get(target.fileId);
      if (unsup) {
        applyUnsupportedBadgeToCard(idNode, unsup);
        continue;
      }

      if (!observedNodes.has(idNode)) {
        observedNodes.add(idNode);
        thumbObserver.observe(idNode);
        prefetchObserver.observe(idNode);
      } else {
        // Already observed node — classify into visible or lookahead bounds directly
        const r = visual.el.getBoundingClientRect();
        if (r.bottom >= -150 && r.top <= window.innerHeight + 150) {
          prefetchCards.delete(target.fileId);
          visibleCards.set(target.fileId, {
            idNode,
            filename: target.filename,
            resourceKey: target.resourceKey || null
          });
          idbBatch.push(target);
        } else if (r.bottom >= -800 && r.top <= window.innerHeight + 2000) {
          if (!visibleCards.has(target.fileId)) {
            prefetchCards.set(target.fileId, {
              idNode,
              filename: target.filename,
              resourceKey: target.resourceKey || null
            });
            idbBatch.push(target);
          }
        }
      }
    }
    if (idbBatch.length) warmBatchFromIdb(idbBatch);
    pumpThumbQueue();
  }

  // --- Direct Open Handlers (Double-Click & Enter) ---

  function onDocumentDblClick(e) {
    if (document.getElementById(MODAL_ID)) return;
    const target = extractTargetFromCard(e.target);
    if (!target) return;

    e.preventDefault();
    e.stopPropagation();
    target.source = "direct-dblclick";
    openPreviewForTarget(target);
  }

  function onDocumentKeyDown(e) {
    if (e.key !== "Enter" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if (document.getElementById(MODAL_ID)) return;

    const active = document.activeElement;
    if (
      active &&
      (active.tagName === "INPUT" ||
        active.tagName === "TEXTAREA" ||
        active.isContentEditable)
    ) {
      return;
    }

    const target = extractFromSelection();
    if (!target) return;

    e.preventDefault();
    e.stopPropagation();
    target.source = "direct-enter";
    openPreviewForTarget(target);
  }

  function syncStorageFromExtensionPopup() {
    if (!chrome?.storage?.local) return;
    chrome.storage.local.get({ thumbsEnabled: null, rawOnlyNav: null }, (data) => {
      if (typeof data.thumbsEnabled === "boolean" && data.thumbsEnabled !== thumbsEnabled) {
        applyThumbsEnabledState(data.thumbsEnabled, false);
      } else if (data.thumbsEnabled === null) {
        chrome.storage.local.set({ thumbsEnabled });
      }
      if (typeof data.rawOnlyNav === "boolean" && data.rawOnlyNav !== rawOnlyNav) {
        applyRawOnlyNavState(data.rawOnlyNav, false);
      } else if (data.rawOnlyNav === null) {
        chrome.storage.local.set({ rawOnlyNav });
      }
    });

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") return;
      if (changes.thumbsEnabled && typeof changes.thumbsEnabled.newValue === "boolean") {
        if (changes.thumbsEnabled.newValue !== thumbsEnabled) {
          applyThumbsEnabledState(changes.thumbsEnabled.newValue, false);
        }
      }
      if (changes.rawOnlyNav && typeof changes.rawOnlyNav.newValue === "boolean") {
        if (changes.rawOnlyNav.newValue !== rawOnlyNav) {
          applyRawOnlyNavState(changes.rawOnlyNav.newValue, false);
        }
      }
      if (changes.cacheClearNonce) {
        clearAllThumbnailCaches();
      }
    });
  }

  function detectDriveViewMode() {
    let gridCount = 0;
    let listCount = 0;
    const nodes = document.querySelectorAll("[data-id]");
    for (const node of nodes) {
      const visual = resolveVisualTarget(node);
      if (!visual) continue;
      if (visual.kind === "grid") gridCount++;
      else if (visual.kind === "list") listCount++;
      if (gridCount >= 3 || listCount >= 3) break;
    }
    if (gridCount > 0 && gridCount >= listCount) return "grid";
    if (listCount > 0) return "list";
    return "unknown";
  }

  function wirePopupDiagnosticsListener() {
    if (!chrome?.runtime?.onMessage) return;
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || message.type !== "GET_DIAGNOSTICS") return false;
      getIdbCacheStats()
        .then((cacheStats) => {
          if (chrome?.storage?.local) {
            chrome.storage.local.set({ cacheStats });
          }
          sendResponse({
            ok: true,
            cacheStats,
            viewMode: detectDriveViewMode(),
            supportedOnPage: collectFolderItems().length,
            memThumbCount: thumbCache.size,
            memFullCount: fullCache.size,
            unsupportedCount: unsupportedFiles.size,
            heifLoaded: Boolean(heifInstance || resolveGlobalLibheif()),
            thumbsEnabled,
            rawOnlyNav,
            authUser: getAuthUser(),
            hasResourceKey: Boolean(getResourceKey()),
            lastError: lastDiagnosticError,
            recentErrors: recentDiagnosticErrors.slice()
          });
        })
        .catch((err) => {
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
        });
      return true;
    });
  }

  function startObservers() {
    syncStorageFromExtensionPopup();
    wirePopupDiagnosticsListener();
    scheduleCacheStatsSync(250);
    syncThumbsBodyClass();
    scanGridCardsForThumbs();
    updateControls();

    let lastHref = window.location.href;
    window.setInterval(() => {
      if (window.location.href !== lastHref) {
        lastHref = window.location.href;
        visibleCards.clear();
        prefetchCards.clear();
        knownDriveItemsById.clear();
        dismissedDriveViewerFileId = null;
        handoffIgnoreFileId = null;
        handoffIgnoreUntil = 0;
        lastDriveViewerKey = null;
        abortAllInFlightThumbs();
        scanGridCardsForThumbs();
        updateControls();
      } else if (!modalState) {
        checkDriveNativeViewerAutoOpen();
      }
    }, 500);

    let scanTimer = null;
    const scheduleScan = (delay = 150) => {
      if (scanTimer) return;
      scanTimer = setTimeout(() => {
        scanTimer = null;
        scanGridCardsForThumbs();
        updateControls();
      }, delay);
    };

    let rafReattach = 0;
    const scheduleReattach = () => {
      if (rafReattach) return;
      rafReattach = requestAnimationFrame(() => {
        rafReattach = 0;
        reattachCachedThumbs();
      });
    };

    const domObserver = new MutationObserver(() => {
      scheduleReattach();
      scheduleScan(120);
      if (!modalState) scheduleDriveViewerCheck(45);
    });
    if (document.body) {
      domObserver.observe(document.body, { childList: true, subtree: true });
    }

    // Fast scroll re-attachment: instantly restores cached thumbs on Drive's virtualized grid!
    let scrollTimer = null;
    document.addEventListener(
      "scroll",
      () => {
        scheduleReattach();
        if (scrollTimer) return;
        scrollTimer = setTimeout(() => {
          scrollTimer = null;
          scanGridCardsForThumbs();
        }, 60);
      },
      true
    );

    document.addEventListener("dblclick", onDocumentDblClick, true);
    document.addEventListener("keydown", onDocumentKeyDown, true);
    document.addEventListener(
      "click",
      () => {
        scheduleDriveViewerCheck(50);
        setTimeout(checkDriveNativeViewerAutoOpen, 220);
        setTimeout(updateControls, 140);
      },
      true
    );
    document.addEventListener(
      "keyup",
      (e) => {
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          scheduleDriveViewerCheck(50);
          setTimeout(checkDriveNativeViewerAutoOpen, 180);
        }
        setTimeout(updateControls, 140);
      },
      true
    );
    window.addEventListener("popstate", updateControls);
    window.addEventListener("hashchange", updateControls);
  }

  startObservers();
})();
