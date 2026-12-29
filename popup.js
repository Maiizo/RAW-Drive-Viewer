(() => {
  "use strict";

  const toggle = document.getElementById("thumbs-toggle");
  const versionBadge = document.getElementById("version-badge");
  const cacheStatsEl = document.getElementById("cache-stats-val");
  const statusDotEl = document.getElementById("status-dot");
  const diagStatusEl = document.getElementById("diag-status-val");
  const lastErrorEl = document.getElementById("last-error-box");
  const clearBtn = document.getElementById("clear-cache-btn");
  const copyDebugBtn = document.getElementById("copy-debug-btn");
  const statusEl = document.getElementById("status-msg");
  const permBannerEl = document.getElementById("perm-banner");
  const grantPermBtn = document.getElementById("grant-perm-btn");

  const extApi = typeof browser !== "undefined" ? browser : chrome;
  const manifest = extApi.runtime.getManifest();
  const requiredOrigins = Array.isArray(manifest?.host_permissions)
    ? manifest.host_permissions
    : [
        "https://drive.google.com/*",
        "https://drive.usercontent.google.com/*",
        "https://*.googleusercontent.com/*"
      ];
  if (versionBadge && manifest?.version) {
    versionBadge.textContent = `v${manifest.version}`;
  }

  let statusTimer = null;
  function flashStatus(msg) {
    statusEl.textContent = msg;
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      statusEl.textContent = "";
    }, 2400);
  }

  let latestSnapshot = {
    version: manifest?.version || "unknown",
    thumbsEnabled: true,
    cacheStats: null,
    liveTab: null,
    lastError: null,
    recentErrors: []
  };

  function formatBytes(n) {
    if (!n || n < 0) return "0 B";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function renderDiagnostics() {
    const stats = latestSnapshot.liveTab?.cacheStats || latestSnapshot.cacheStats;
    if (stats) {
      const files = stats.count || 0;
      const label = files === 1 ? "1 file" : `${files} files`;
      cacheStatsEl.textContent = files > 0 ? `${label} · ${formatBytes(stats.bytes || 0)}` : "Empty";
    } else {
      cacheStatsEl.textContent = "—";
    }

    const lastErr = latestSnapshot.liveTab?.lastError || latestSnapshot.lastError;
    if (lastErr && lastErr.message) {
      statusDotEl.className = "dot dot--warn";
      diagStatusEl.textContent = "Error";
      const prefix = lastErr.format ? `[${lastErr.format}] ` : "";
      lastErrorEl.textContent = `${prefix}${lastErr.message}`;
      lastErrorEl.title = `${prefix}${lastErr.message}`;
      lastErrorEl.hidden = false;
    } else if (latestSnapshot.liveTab) {
      const view = latestSnapshot.liveTab.viewMode;
      const viewTag = view === "grid" ? "Grid" : view === "list" ? "List" : "Active";
      const heifTag = latestSnapshot.liveTab.heifLoaded ? "HEIC loaded" : "HEIC idle";
      statusDotEl.className = "dot dot--ok";
      diagStatusEl.textContent = `${viewTag} · ${heifTag}`;
      lastErrorEl.hidden = true;
    } else {
      statusDotEl.className = "dot";
      diagStatusEl.textContent = "Not on Drive";
      lastErrorEl.hidden = true;
    }
  }

  function queryActiveDriveTab() {
    if (!chrome.tabs?.query) return;
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs && tabs[0];
      if (!tab || typeof tab.id !== "number") return;
      chrome.tabs.sendMessage(tab.id, { type: "GET_DIAGNOSTICS" }, (res) => {
        if (chrome.runtime.lastError || !res || !res.ok) return;
        latestSnapshot.liveTab = res;
        if (res.cacheStats) latestSnapshot.cacheStats = res.cacheStats;
        if (res.lastError) latestSnapshot.lastError = res.lastError;
        if (Array.isArray(res.recentErrors)) latestSnapshot.recentErrors = res.recentErrors;
        renderDiagnostics();
      });
    });
  }

  function checkHostPermissions() {
    if (!permBannerEl || !extApi.permissions?.contains) return;
    const onResult = (granted) => {
      permBannerEl.hidden = Boolean(granted);
    };
    try {
      if (typeof browser !== "undefined" && browser.permissions?.contains) {
        browser.permissions.contains({ origins: requiredOrigins }).then(onResult).catch(() => {});
      } else {
        chrome.permissions.contains({ origins: requiredOrigins }, (granted) => {
          if (!chrome.runtime.lastError) onResult(granted);
        });
      }
    } catch {
      // Ignore on unsupported environments
    }
  }

  if (grantPermBtn && extApi.permissions?.request) {
    grantPermBtn.addEventListener("click", () => {
      const onDone = (granted) => {
        if (granted) {
          permBannerEl.hidden = true;
          flashStatus("Drive access granted");
          queryActiveDriveTab();
        } else {
          flashStatus("Access not granted");
        }
      };
      try {
        if (typeof browser !== "undefined" && browser.permissions?.request) {
          browser.permissions.request({ origins: requiredOrigins }).then(onDone).catch(() => {
            flashStatus("Access request failed");
          });
        } else {
          chrome.permissions.request({ origins: requiredOrigins }, (granted) => {
            if (chrome.runtime.lastError) flashStatus("Access request failed");
            else onDone(granted);
          });
        }
      } catch {
        flashStatus("Access request failed");
      }
    });
  }

  checkHostPermissions();

  chrome.storage.local.get(
    { thumbsEnabled: true, cacheStats: null, lastError: null, recentErrors: [] },
    (data) => {
      latestSnapshot.thumbsEnabled = data.thumbsEnabled !== false;
      latestSnapshot.cacheStats = data.cacheStats || null;
      latestSnapshot.lastError = data.lastError || null;
      latestSnapshot.recentErrors = Array.isArray(data.recentErrors) ? data.recentErrors : [];
      toggle.checked = latestSnapshot.thumbsEnabled;
      renderDiagnostics();
      queryActiveDriveTab();
    }
  );

  toggle.addEventListener("change", () => {
    const enabled = toggle.checked;
    latestSnapshot.thumbsEnabled = enabled;
    chrome.storage.local.set({ thumbsEnabled: enabled }, () => {
      flashStatus(enabled ? "Thumbnails on" : "Thumbnails paused");
    });
  });

  clearBtn.addEventListener("click", () => {
    const emptyStats = { count: 0, unsupportedCount: 0, bytes: 0, updatedAt: Date.now() };
    chrome.storage.local.set(
      {
        cacheClearNonce: Date.now(),
        cacheStats: emptyStats,
        lastError: null,
        recentErrors: []
      },
      () => {
        latestSnapshot.cacheStats = emptyStats;
        latestSnapshot.lastError = null;
        latestSnapshot.recentErrors = [];
        if (latestSnapshot.liveTab) {
          latestSnapshot.liveTab.cacheStats = emptyStats;
          latestSnapshot.liveTab.lastError = null;
          latestSnapshot.liveTab.recentErrors = [];
        }
        renderDiagnostics();
        flashStatus("Cache cleared");
      }
    );
  });

  copyDebugBtn.addEventListener("click", async () => {
    const payload = {
      extension: manifest?.name || "RAW & HEIC Viewer for Google Drive",
      version: latestSnapshot.version,
      browser: navigator.userAgent,
      timestamp: new Date().toISOString(),
      thumbsEnabled: latestSnapshot.thumbsEnabled,
      cacheStats: latestSnapshot.liveTab?.cacheStats || latestSnapshot.cacheStats,
      driveTab: latestSnapshot.liveTab
        ? {
            viewMode: latestSnapshot.liveTab.viewMode,
            supportedOnPage: latestSnapshot.liveTab.supportedOnPage,
            memThumbCount: latestSnapshot.liveTab.memThumbCount,
            memFullCount: latestSnapshot.liveTab.memFullCount,
            unsupportedCount: latestSnapshot.liveTab.unsupportedCount,
            heifLoaded: latestSnapshot.liveTab.heifLoaded,
            hasResourceKey: latestSnapshot.liveTab.hasResourceKey,
            authUser: latestSnapshot.liveTab.authUser
          }
        : null,
      lastError: latestSnapshot.liveTab?.lastError || latestSnapshot.lastError,
      recentErrors: latestSnapshot.liveTab?.recentErrors || latestSnapshot.recentErrors
    };

    const text = JSON.stringify(payload, null, 2);
    try {
      await navigator.clipboard.writeText(text);
      flashStatus("Log copied");
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      flashStatus("Log copied");
    }
  });
})();
