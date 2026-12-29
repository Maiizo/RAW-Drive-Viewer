if (typeof importScripts === "function") {
  importScripts("lib/raw-parser.js");
}

const extApi = typeof browser !== "undefined" ? browser : chrome;

const LOG_PREFIX = "[RAW-Drive]";
const THUMB_FAST_BYTES = 128 * 1024; // 128 KB covers CR3 ftyp + moov (~75 KB) + THMB + full EXIF (~8x faster Grid!)
const PROBE_BYTES = 1024 * 1024;     // 1 MB covers CR3 PRVW (1620x1080) + TIFF/RAF headers
const MAX_STREAM_CUT = 18 * 1024 * 1024; // Safety cap for stream-cut full JPEG extraction
const RAW_TYPES = new Set(["cr3", "raf", "tiff", "jpeg"]);
const activeRequests = new Map(); // requestId -> { controller, mode }

function uint8ToBase64(bytes) {
  const chunkSize = 0x8000;
  const parts = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    parts.push(String.fromCharCode.apply(null, chunk));
  }
  return btoa(parts.join(""));
}

function concatChunks(chunks, totalLen) {
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function classifyHtmlResponse(htmlText, finalUrl, status) {
  const lower = htmlText.slice(0, 4000).toLowerCase();
  if (
    finalUrl.includes("accounts.google.com") ||
    lower.includes("servicelogin") ||
    lower.includes("sign in")
  ) {
    return "You need to be signed in to the Google account that owns this file. Refresh Google Drive and try again.";
  }
  if (
    lower.includes("virus scan") ||
    lower.includes("uc-download-link") ||
    lower.includes("download anyway")
  ) {
    return "Google Drive paused automatic download with a virus-scan check for this large file. Try downloading it directly from Drive.";
  }
  if (lower.includes("request access") || lower.includes("you need access")) {
    return "You don't have permission to download this file with the current Google account.";
  }
  return "Google Drive returned a web page instead of the image file. Refresh the page and try again.";
}

function friendlyMissingPreviewError(formatLabel, isHdrPq) {
  if (formatLabel === "CR3" && isHdrPq) {
    return "This Canon CR3 photo was shot in HDR PQ mode, which stores an internal 10-bit HEVC preview instead of a standard JPEG. Open the matching .HIF file if available, or download it to view in Canon DPP / Lightroom.";
  }
  return `This ${formatLabel || "RAW"} file doesn't contain a standard embedded JPEG preview that can be displayed in the browser. You can still download the original file directly from Google Drive.`;
}

function looksLikeHtml(bytes) {
  const head = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, 64))
    .trimStart()
    .toLowerCase();
  return head.startsWith("<!doctype") || head.startsWith("<html") || head.startsWith("<?xml");
}

function parseTotalSize(response, fallbackLen) {
  const cr = response.headers.get("content-range");
  if (cr) {
    const m = cr.match(/\/(\d+)$/);
    if (m) return Number(m[1]);
  }
  const cl = response.headers.get("content-length");
  if (cl && /^\d+$/.test(cl)) return Number(cl);
  return fallbackLen;
}

function buildUrls(fileId, authUser, resourceKey = null) {
  const encodedId = encodeURIComponent(fileId);
  const authSuffix = authUser !== null && authUser !== undefined && authUser !== ""
    ? `&authuser=${encodeURIComponent(String(authUser))}`
    : "";
  const rkSuffix = resourceKey && typeof resourceKey === "string"
    ? `&resourcekey=${encodeURIComponent(resourceKey)}`
    : "";
  return [
    `https://drive.usercontent.google.com/download?id=${encodedId}&export=download&confirm=t${authSuffix}${rkSuffix}`,
    `https://drive.google.com/uc?export=download&id=${encodedId}${authSuffix}${rkSuffix}`
  ];
}

/**
 * Streams a fetch response and stops early as soon as `shouldStop(accumulatedLen, chunks)` returns a stop result,
 * calling AbortController.abort() so we NEVER download unused 30-50 MB RAW sensor bytes.
 */
async function streamFetch(url, { rangeHeader = null, maxBytes = Infinity, onProgress = null, signal = null } = {}) {
  if (signal && signal.aborted) {
    return { ok: false, aborted: true, error: "Aborted" };
  }

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (signal) {
    signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const headers = rangeHeader ? { Range: rangeHeader } : undefined;

  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      credentials: "include",
      redirect: "follow",
      headers,
      signal: controller.signal
    });
  } catch (err) {
    if (signal) signal.removeEventListener("abort", onExternalAbort);
    if ((signal && signal.aborted) || err?.name === "AbortError") {
      return { ok: false, aborted: true, error: "Aborted" };
    }
    throw err;
  }

  const contentType = response.headers.get("content-type") || "(none)";
  const status = response.status;
  const finalUrl = response.url;

  if (!response.ok) {
    const snippet = await response.text().catch(() => "");
    controller.abort();
    if (signal) signal.removeEventListener("abort", onExternalAbort);
    const reason = contentType.toLowerCase().includes("text/html")
      ? classifyHtmlResponse(snippet, finalUrl, status)
      : status === 403
        ? "Access denied. Check that you have permission to view this file."
        : status === 404
          ? "This file could not be found in Google Drive (it may have been moved or deleted)."
          : status === 429
            ? "Google Drive is temporarily rate-limiting requests. Wait a moment and try again."
            : `Google Drive couldn't serve this file right now (error ${status}).`;
    return { ok: false, error: reason, status, contentType, finalUrl };
  }

  if (contentType.toLowerCase().includes("text/html")) {
    const html = await response.text().catch(() => "");
    controller.abort();
    if (signal) signal.removeEventListener("abort", onExternalAbort);
    return {
      ok: false,
      error: classifyHtmlResponse(html, finalUrl, status),
      status,
      contentType,
      finalUrl
    };
  }

  const reader = response.body ? response.body.getReader() : null;
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (signal) signal.removeEventListener("abort", onExternalAbort);
    return {
      ok: true,
      bytes,
      totalBytes: parseTotalSize(response, bytes.length),
      status,
      partial: status === 206,
      abortedEarly: false,
      contentType,
      finalUrl
    };
  }

  const chunks = [];
  let totalRead = 0;
  let abortedEarly = false;
  let dynamicLimit = maxBytes;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        totalRead += value.byteLength;

        if (onProgress) {
          const decision = onProgress(chunks, totalRead, status === 206);
          if (decision && decision.stop) {
            abortedEarly = true;
            controller.abort();
            break;
          }
          if (decision && typeof decision.newMaxBytes === "number") {
            dynamicLimit = decision.newMaxBytes;
          }
        }

        if (totalRead >= dynamicLimit) {
          abortedEarly = true;
          controller.abort();
          break;
        }
      }
    }
  } catch (err) {
    if (signal && signal.aborted) {
      return { ok: false, aborted: true, error: "Aborted" };
    }
    if (!abortedEarly && err?.name !== "AbortError") {
      throw err;
    }
  } finally {
    if (signal) signal.removeEventListener("abort", onExternalAbort);
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  if (signal && signal.aborted) {
    return { ok: false, aborted: true, error: "Aborted" };
  }

  const bytes = concatChunks(chunks, totalRead);
  if (bytes.length === 0) {
    return {
      ok: false,
      error: `Received 0 bytes from Drive (Content-Type: ${contentType}).`,
      status,
      contentType,
      finalUrl
    };
  }

  if (looksLikeHtml(bytes)) {
    const html = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 4000));
    return {
      ok: false,
      error: classifyHtmlResponse(html, finalUrl, status),
      status,
      contentType,
      finalUrl
    };
  }

  return {
    ok: true,
    bytes,
    totalBytes: parseTotalSize(response, bytes.length),
    status,
    partial: status === 206 || abortedEarly,
    abortedEarly,
    contentType,
    finalUrl
  };
}

/**
 * Fast header probe for `thumb` and `quick` modes.
 * Reads at most 768 KB (aborts early if a crisp preview >= 60 KB arrives sooner!).
 */
async function fetchQuickOrThumb(urls, mode, signal = null) {
  const t0 = Date.now();
  const isThumb = mode === "thumb";
  const initialLimit = isThumb ? THUMB_FAST_BYTES : PROBE_BYTES;
  const checkStep = isThumb ? 64 * 1024 : 160 * 1024;
  const minGoodSize = isThumb ? 2048 : 60 * 1024;

  async function runProbe(limitBytes) {
    let lastCheckedAt = 0;

    const checkStop = (chunks, totalRead) => {
      if (totalRead - lastCheckedAt < checkStep) return null;
      lastCheckedAt = totalRead;

      const head = concatChunks(chunks, totalRead);
      const detected = self.RawParser.detectContainer(head);
      if (!RAW_TYPES.has(detected.type)) {
        return { newMaxBytes: 15 * 1024 * 1024 };
      }

      const layout = self.RawParser.inspectRawLayout(head);
      if (layout.quickPreview && layout.quickPreview.length >= minGoodSize) {
        return { stop: true };
      }
      if (layout.isHdrPq) {
        return { stop: true };
      }
      return null;
    };

    const rangeRejectStatuses = new Set([400, 405, 416, 501]);
    const fatalStatuses = new Set([401, 403, 404, 429]);
    let res = { ok: false, error: "Failed to probe file from Google Drive." };

    for (let i = 0; i < urls.length; i++) {
      lastCheckedAt = 0;
      try {
        res = await streamFetch(urls[i], {
          rangeHeader: `bytes=0-${limitBytes - 1}`,
          maxBytes: limitBytes,
          onProgress: checkStop,
          signal
        });
      } catch (err) {
        if (signal && signal.aborted) return { ok: false, aborted: true, error: "Aborted" };
        res = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }

      if (res.ok || res.aborted) return res;

      if (res.status && rangeRejectStatuses.has(res.status)) {
        lastCheckedAt = 0;
        try {
          res = await streamFetch(urls[i], {
            rangeHeader: null,
            maxBytes: limitBytes,
            onProgress: checkStop,
            signal
          });
        } catch (err) {
          if (signal && signal.aborted) return { ok: false, aborted: true, error: "Aborted" };
          res = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        if (res.ok || res.aborted) return res;
      }

      // Don't burn fallback URLs on clear auth/permission/not-found/rate-limit/virus-scan responses
      if (
        (res.status && fatalStatuses.has(res.status)) ||
        (res.error && /(signed in|permission|virus-scan)/i.test(res.error))
      ) {
        return res;
      }
    }
    return res;
  }

  let res = await runProbe(initialLimit);
  if (!res.ok) {
    return res;
  }

  const detected = self.RawParser.detectContainer(res.bytes);

  // If 128 KB fast thumb probe was too short for a non-HDR-PQ RAW, widen to PROBE_BYTES
  // UNLESS the 128 KB header already gave us a compact fullJpegRange we can Range-fetch directly!
  if (isThumb && RAW_TYPES.has(detected.type)) {
    const fastLayout = self.RawParser.inspectRawLayout(res.bytes);
    const hasDirectRange =
      fastLayout.fullJpegRange &&
      res.status === 206 &&
      fastLayout.fullJpegRange.length <= 3 * 1024 * 1024;
    if (!fastLayout.quickPreview && !fastLayout.isHdrPq && !hasDirectRange && res.bytes.length < res.totalBytes) {
      res = await runProbe(PROBE_BYTES);
      if (!res.ok) return res;
    }
  }

  const elapsedMs = Date.now() - t0;

  if (!RAW_TYPES.has(detected.type)) {
    // If server honored 206 Range on a HEIC file, do a normal full fetch for HEIC
    if (res.status === 206 && res.bytes.length < res.totalBytes) {
      const fullHeic = await streamFetch(urls[0], { maxBytes: 25 * 1024 * 1024, signal });
      if (!fullHeic.ok) return fullHeic;
      return {
        ok: true,
        kind: "heic-raw",
        formatLabel: "HEIC",
        base64: uint8ToBase64(fullHeic.bytes),
        byteLength: fullHeic.bytes.length,
        exif: {},
        isAlreadyFull: true,
        rangeSupported: true,
        contentType: fullHeic.contentType,
        signature: detected.signature
      };
    }

    return {
      ok: true,
      kind: "heic-raw",
      formatLabel: "HEIC",
      base64: uint8ToBase64(res.bytes),
      byteLength: res.bytes.length,
      exif: {},
      isAlreadyFull: true,
      rangeSupported: res.status === 206,
      contentType: res.contentType,
      signature: detected.signature
    };
  }

  const layout = self.RawParser.inspectRawLayout(res.bytes);

  console.log(`${LOG_PREFIX}[Stage 2] ${mode} probe complete`, {
    elapsedMs,
    readBytes: res.bytes.length,
    totalBytes: res.totalBytes,
    status: res.status,
    abortedEarly: res.abortedEarly,
    format: layout.formatLabel,
    quickPreviewBytes: layout.quickPreview ? layout.quickPreview.length : 0,
    fullJpegRange: layout.fullJpegRange
  });

  if (!layout.quickPreview) {
    // Fast-fail Canon HDR PQ CR3s (moov + PRVW present, zero JPEG markers): don't waste bandwidth downloading the rest!
    if (layout.isHdrPq) {
      console.warn(`${LOG_PREFIX}[Stage 2] HDR PQ CR3 detected (no JPEG preview)`, {
        format: layout.formatLabel,
        readBytes: res.bytes.length,
        topBoxes: layout.topBoxes,
        soiCount: layout.soiCount
      });
      return {
        ok: false,
        permanentUnsupported: true,
        isHdrPq: true,
        error: friendlyMissingPreviewError(layout.formatLabel, true)
      };
    }

    // If fullJpegRange is known and small/nearby (e.g., TIFF/RAF where preview sits at ~1–3 MB), fetch that exact slice!
    if (layout.fullJpegRange && res.status === 206) {
      const { offset, length } = layout.fullJpegRange;
      if (length <= 12 * 1024 * 1024) {
        const rangeRes = await streamFetch(urls[0], {
          rangeHeader: `bytes=${offset}-${offset + length - 1}`,
          maxBytes: length,
          signal
        });
        if (rangeRes.aborted) return rangeRes;
        if (rangeRes.ok && self.RawParser.isJpegStart(rangeRes.bytes, 0)) {
          const jpegExif = self.RawParser.extractExifFromJpeg(rangeRes.bytes);
          const mergedExif = { ...layout.exif, ...jpegExif };
          return {
            ok: true,
            kind: "jpeg-preview",
            formatLabel: layout.formatLabel,
            base64: uint8ToBase64(rangeRes.bytes),
            byteLength: res.totalBytes,
            previewByteLength: rangeRes.bytes.length,
            exif: mergedExif,
            jpegHasOrientation: Boolean(jpegExif.orientation),
            isAlreadyFull: true,
            rangeSupported: true,
            contentType: res.contentType,
            signature: layout.signature
          };
        }
      }
    }

    return {
      ok: false,
      noQuickPreview: true,
      fullJpegRange: layout.fullJpegRange,
      rangeSupported: res.status === 206,
      exif: layout.exif,
      formatLabel: layout.formatLabel,
      totalBytes: res.totalBytes,
      error: friendlyMissingPreviewError(layout.formatLabel, false)
    };
  }

  const isAlreadyFull = Boolean(
    !layout.fullJpegRange ||
    layout.quickPreview.length >= layout.fullJpegRange.length * 0.9
  );

  return {
    ok: true,
    kind: "jpeg-preview",
    formatLabel: layout.formatLabel,
    base64: uint8ToBase64(layout.quickPreview),
    byteLength: res.totalBytes,
    previewByteLength: layout.quickPreview.length,
    exif: layout.exif,
    jpegHasOrientation: Boolean(layout.jpegHasOrientation),
    fullJpegRange: layout.fullJpegRange,
    isAlreadyFull,
    rangeSupported: res.status === 206,
    contentType: res.contentType,
    signature: layout.signature
  };
}

/**
 * Fast full-resolution fetch:
 * 1) If we know `fullJpegRange` and server supports `Range`, fetch ONLY those 1.5-4 MB bytes!
 * 2) Otherwise, stream from byte 0 with `getReader()`, inspect header at ~256 KB to discover `offset + length`,
 *    and ABORT the stream the instant the full-res JPEG finishes (skipping the remaining 30-50 MB RAW data!).
 */
async function fetchFullResolution(urls, hint = {}, signal = null) {
  const t0 = Date.now();

  // Fast Path 1: Targeted Range request for ONLY the full-res embedded JPEG bytes!
  if (hint.fullJpegRange && hint.rangeSupported !== false) {
    const { offset, length } = hint.fullJpegRange;
    if (offset > 0 && length > 1024 && length <= MAX_STREAM_CUT) {
      try {
        const rangeRes = await streamFetch(urls[0], {
          rangeHeader: `bytes=${offset}-${offset + length - 1}`,
          maxBytes: length,
          signal
        });
        if (rangeRes.aborted) return rangeRes;

        if (rangeRes.ok && rangeRes.status === 206 && self.RawParser.isJpegStart(rangeRes.bytes, 0)) {
          const jpegExif = self.RawParser.extractExifFromJpeg(rangeRes.bytes);
          const mergedExif = { ...(hint.exif || {}), ...jpegExif };
          console.log(`${LOG_PREFIX}[Stage 2] Fast Range full-res JPEG fetched`, {
            elapsedMs: Date.now() - t0,
            fetchedBytes: rangeRes.bytes.length,
            totalFileBytes: hint.totalBytes || rangeRes.totalBytes,
            savedBytes: Math.max(0, (hint.totalBytes || rangeRes.totalBytes) - rangeRes.bytes.length)
          });

          return {
            ok: true,
            kind: "jpeg-preview",
            formatLabel: hint.formatLabel || "RAW",
            base64: uint8ToBase64(rangeRes.bytes),
            byteLength: hint.totalBytes || rangeRes.totalBytes,
            previewByteLength: rangeRes.bytes.length,
            exif: mergedExif,
            jpegHasOrientation: Boolean(jpegExif.orientation),
            isAlreadyFull: true,
            contentType: rangeRes.contentType,
            signature: hint.signature || "range-jpeg"
          };
        }
      } catch (err) {
        console.warn(`${LOG_PREFIX}[Stage 2] Targeted Range full-res failed, falling back to stream-cut:`, err);
      }
    }
  }

  // Fast Path 2: Single stream with dynamic early abort right after `offset + length`!
  let inspectedHeader = false;
  let targetRange = hint.fullJpegRange || null;
  let headerLayout = null;

  const onProgress = (chunks, totalRead) => {
    if (!inspectedHeader && totalRead >= 256 * 1024) {
      inspectedHeader = true;
      const head = concatChunks(chunks, totalRead);
      const detected = self.RawParser.detectContainer(head);
      if (RAW_TYPES.has(detected.type)) {
        headerLayout = self.RawParser.inspectRawLayout(head);
        if (headerLayout.fullJpegRange) {
          targetRange = headerLayout.fullJpegRange;
        }
      }
    }

    if (targetRange) {
      const stopAt = targetRange.offset + targetRange.length;
      if (stopAt <= MAX_STREAM_CUT && totalRead >= stopAt) {
        return { stop: true };
      }
    }
    return null;
  };

  for (let i = 0; i < urls.length; i++) {
    inspectedHeader = false;
    headerLayout = null;
    try {
      const res = await streamFetch(urls[i], {
        rangeHeader: null,
        maxBytes: Infinity,
        onProgress,
        signal
      });

      if (res.aborted) return res;

      if (!res.ok) {
        if (i === urls.length - 1) return res;
        continue;
      }

      const detected = self.RawParser.detectContainer(res.bytes);
      if (RAW_TYPES.has(detected.type)) {
        // If we aborted early right after targetRange, slice directly!
        if (
          targetRange &&
          targetRange.offset + targetRange.length <= res.bytes.length &&
          self.RawParser.isJpegStart(res.bytes, targetRange.offset)
        ) {
          const jpegBytes = res.bytes.subarray(
            targetRange.offset,
            targetRange.offset + targetRange.length
          );
          const jpegExif = self.RawParser.extractExifFromJpeg(jpegBytes);
          const mergedExif = {
            ...(hint.exif || {}),
            ...(headerLayout ? headerLayout.exif : {}),
            ...jpegExif
          };
          console.log(`${LOG_PREFIX}[Stage 2] Stream-cut full-res JPEG extracted`, {
            elapsedMs: Date.now() - t0,
            downloadedBytes: res.bytes.length,
            totalFileBytes: res.totalBytes,
            previewBytes: jpegBytes.length,
            abortedEarly: res.abortedEarly
          });

          return {
            ok: true,
            kind: "jpeg-preview",
            formatLabel: (headerLayout && headerLayout.formatLabel) || hint.formatLabel || "RAW",
            base64: uint8ToBase64(jpegBytes),
            byteLength: res.totalBytes,
            previewByteLength: jpegBytes.length,
            exif: mergedExif,
            jpegHasOrientation: Boolean(jpegExif.orientation),
            isAlreadyFull: true,
            contentType: res.contentType,
            signature: detected.signature
          };
        }

        // Fallback full parse
        const parsed = self.RawParser.parseRawPreview(res.bytes);
        if (!parsed.jpeg) {
          console.warn(`${LOG_PREFIX}[Stage 2] Missing embedded JPEG in full file`, {
            format: parsed.formatLabel,
            signature: parsed.signature,
            byteLength: res.bytes.length,
            topBoxes: parsed.topBoxes,
            soiCount: parsed.soiCount
          });
          return {
            ok: false,
            permanentUnsupported: Boolean(parsed.isHdrPq),
            isHdrPq: Boolean(parsed.isHdrPq),
            error: friendlyMissingPreviewError(parsed.formatLabel, parsed.isHdrPq)
          };
        }

        return {
          ok: true,
          kind: "jpeg-preview",
          formatLabel: parsed.formatLabel,
          base64: uint8ToBase64(parsed.jpeg),
          byteLength: res.totalBytes,
          previewByteLength: parsed.jpeg.length,
          exif: parsed.exif,
          jpegHasOrientation: Boolean(parsed.jpegHasOrientation),
          isAlreadyFull: true,
          contentType: res.contentType,
          signature: parsed.signature
        };
      }

      // HEIC / HEIF
      return {
        ok: true,
        kind: "heic-raw",
        formatLabel: "HEIC",
        base64: uint8ToBase64(res.bytes),
        byteLength: res.bytes.length,
        exif: {},
        isAlreadyFull: true,
        contentType: res.contentType,
        signature: detected.signature
      };
    } catch (err) {
      if (i === urls.length - 1) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  }

  return { ok: false, error: "Failed to fetch file from Google Drive." };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message) return false;

  if (message.type === "ENSURE_LIBHEIF") {
    const tabId = sender?.tab?.id;
    if (typeof tabId !== "number") {
      sendResponse({ ok: false, error: "Missing tab context for HEIC decoder injection." });
      return false;
    }
    const target = typeof sender.frameId === "number"
      ? { tabId, frameIds: [sender.frameId] }
      : { tabId };
    extApi.scripting
      .executeScript({ target, files: ["lib/libheif.js"] })
      .then(() => sendResponse({ ok: true }))
      .catch((err) => {
        console.error(`${LOG_PREFIX}[HEIF] Failed to inject libheif.js:`, err);
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      });
    return true;
  }

  if (message.type === "ABORT_MEDIA") {
    const ids = Array.isArray(message.requestIds) ? message.requestIds : null;
    if (ids) {
      for (const id of ids) {
        const active = activeRequests.get(id);
        if (active) {
          active.controller.abort();
          activeRequests.delete(id);
        }
      }
    } else if (message.mode) {
      for (const [id, active] of activeRequests.entries()) {
        if (active.mode === message.mode) {
          active.controller.abort();
          activeRequests.delete(id);
        }
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type !== "FETCH_MEDIA") {
    return false;
  }

  const { fileId, authUser, resourceKey, mode, hint, requestId } = message;
  if (!fileId || typeof fileId !== "string") {
    sendResponse({ ok: false, error: "Invalid or missing FILE_ID." });
    return false;
  }

  const urls = buildUrls(fileId, authUser, resourceKey);
  const reqMode = mode || "full";
  const controller = requestId ? new AbortController() : null;
  if (controller && requestId) {
    activeRequests.set(requestId, { controller, mode: reqMode });
  }
  const signal = controller ? controller.signal : null;

  const task = reqMode === "thumb" || reqMode === "quick"
    ? fetchQuickOrThumb(urls, reqMode, signal)
    : fetchFullResolution(urls, hint || {}, signal);

  task
    .then((result) => sendResponse(result))
    .catch((err) => {
      if (signal && signal.aborted) {
        sendResponse({ ok: false, aborted: true, error: "Aborted" });
        return;
      }
      console.error(`${LOG_PREFIX}[Stage 2] Unexpected error:`, err);
      sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
    })
    .finally(() => {
      if (requestId) activeRequests.delete(requestId);
    });

  return true;
});
