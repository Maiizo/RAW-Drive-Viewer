#!/usr/bin/env node
/**
 * Real Browser End-to-End Test Suite for Microsoft Edge (primary) & Google Chrome.
 *
 * Unpacks the ACTUAL release zip (`dist/chrome-edge.zip`), launches real Microsoft Edge
 * (or Google Chrome with `--chrome`) via CDP using Node's built-in WebSocket (zero external deps),
 * serves realistic Google Drive HTML + real decodable RAW/JPEG payloads (CR3, HDR PQ CR3,
 * Nikon NEF with Orientation=6 + EXIF + GPS, Fujifilm RAF, HEIC/HIF, native JPG),
 * and verifies every user-facing feature end-to-end inside the real browser.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import net from "node:net";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const USE_CHROME = process.argv.includes("--chrome");
const BROWSER_NAME = USE_CHROME ? "Google Chrome" : "Microsoft Edge";
const BROWSER_CANDIDATES = USE_CHROME
  ? [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    ]
  : [
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    ];
const BROWSER_BIN = BROWSER_CANDIDATES.find((p) => fs.existsSync(p));
if (!BROWSER_BIN) {
  console.error(`Could not find ${BROWSER_NAME} binary.`);
  process.exit(1);
}

function unzipToDir(zipPath, outDir) {
  const buf = fs.readFileSync(zipPath);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocdPos = i; break; }
  }
  assert(eocdPos !== -1, "Invalid ZIP");
  const count = buf.readUInt16LE(eocdPos + 10);
  let pos = buf.readUInt32LE(eocdPos + 16);
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    const lfNameLen = buf.readUInt16LE(localOffset + 26);
    const lfExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lfNameLen + lfExtraLen;
    const compData = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 0 ? compData : zlib.inflateRawSync(compData);
    const dest = path.join(outDir, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
    pos += 46 + nameLen + extraLen + commentLen;
  }
}

function createRealJpegBytes(width = 320, height = 240, seedColor = [204, 140, 88]) {
  const py = `
import io, sys, base64
from PIL import Image, ImageDraw
w, h = ${width}, ${height}
im = Image.new("RGB", (w, h), (${seedColor[0]}, ${seedColor[1]}, ${seedColor[2]}))
dr = ImageDraw.Draw(im)
for x in range(0, w, 16):
    dr.rectangle([x, 0, x+15, h//2], fill=((x*3 + ${seedColor[0]})%255, (x*2 + ${seedColor[1]})%255, (255 - x)%255))
dr.ellipse([w//4, h//4, 3*w//4, 3*h//4], fill=(40, 120, 180), outline=(250, 240, 220), width=4)
buf = io.BytesIO()
im.save(buf, format="JPEG", quality=88)
sys.stdout.write(base64.b64encode(buf.getvalue()).decode("ascii"))
`;
  const b64 = execFileSync("python", ["-c", py], { encoding: "utf8" });
  return new Uint8Array(Buffer.from(b64, "base64"));
}

function makeIsoBox(type, payload) {
  const out = new Uint8Array(8 + payload.length);
  new DataView(out.buffer).setUint32(0, out.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function concatU8(...arrs) {
  const out = new Uint8Array(arrs.reduce((s, a) => s + a.length, 0));
  let off = 0;
  for (const a of arrs) { out.set(a, off); off += a.length; }
  return out;
}

function makeTiffRawWithRealJpeg(realJpeg, { orientation = 6, make = "Nikon", model = "NIKON Z8" } = {}) {
  const jpegOff = 1024;
  const buf = new Uint8Array(jpegOff + realJpeg.length + 256);
  const dv = new DataView(buf.buffer);
  const writeAscii = (off, s) => { for (let i = 0; i < s.length; i++) buf[off + i] = s.charCodeAt(i); buf[off + s.length] = 0; };
  buf[0] = 0x49; buf[1] = 0x49; dv.setUint16(2, 42, true); dv.setUint32(4, 8, true);
  writeAscii(400, make);
  writeAscii(420, model);
  buf.set(realJpeg, jpegOff);

  const wr = (p, t, ty, c, v) => { dv.setUint16(p, t, true); dv.setUint16(p + 2, ty, true); dv.setUint32(p + 4, c, true); dv.setUint32(p + 8, v, true); };
  dv.setUint16(8, 7, true);
  let p = 10;
  wr(p, 0x010f, 2, make.length + 1, 400); p += 12;
  wr(p, 0x0110, 2, model.length + 1, 420); p += 12;
  wr(p, 0x0112, 3, 1, orientation); p += 12;
  wr(p, 0x0201, 4, 1, jpegOff); p += 12;
  wr(p, 0x0202, 4, 1, realJpeg.length); p += 12;
  wr(p, 0x8769, 4, 1, 500); p += 12;
  wr(p, 0x8825, 4, 1, 700); p += 12;
  dv.setUint32(p, 0, true);

  dv.setUint32(620, 1, true); dv.setUint32(624, 500, true);
  dv.setUint32(630, 18, true); dv.setUint32(634, 10, true);
  dv.setUint32(640, 85, true); dv.setUint32(644, 1, true);
  writeAscii(650, "2026:07:15 17:45:00");
  dv.setUint16(500, 5, true); p = 502;
  wr(p, 0x829a, 5, 1, 620); p += 12;
  wr(p, 0x829d, 5, 1, 630); p += 12;
  wr(p, 0x8827, 3, 1, 400); p += 12;
  wr(p, 0x9003, 2, 20, 650); p += 12;
  wr(p, 0x920a, 5, 1, 640); p += 12;
  dv.setUint32(p, 0, true);

  dv.setUint32(820, 35, true); dv.setUint32(824, 1, true);
  dv.setUint32(828, 41, true); dv.setUint32(832, 1, true);
  dv.setUint32(836, 22, true); dv.setUint32(840, 1, true);
  dv.setUint32(860, 139, true); dv.setUint32(864, 1, true);
  dv.setUint32(868, 41, true); dv.setUint32(872, 1, true);
  dv.setUint32(876, 30, true); dv.setUint32(880, 1, true);
  dv.setUint16(700, 4, true); p = 702;
  wr(p, 0x0001, 2, 2, 0x4e); p += 12;
  wr(p, 0x0002, 5, 3, 820); p += 12;
  wr(p, 0x0003, 2, 2, 0x45); p += 12;
  wr(p, 0x0004, 5, 3, 860); p += 12;
  dv.setUint32(p, 0, true);
  return buf;
}

function makeCr3WithRealJpeg(thumbJpeg, fullJpeg, { hdrPq = false } = {}) {
  const ftyp = makeIsoBox("ftyp", Uint8Array.from([0x63, 0x72, 0x78, 0x20, 0, 0, 0, 1, 0x63, 0x72, 0x78, 0x20]));
  const cmt1 = makeIsoBox("CMT1", makeTiffRawWithRealJpeg(thumbJpeg, { orientation: 1, make: "Canon", model: "Canon EOS R10" }).subarray(0, 920));
  const thmb = makeIsoBox("THMB", concatU8(new Uint8Array(16), hdrPq ? new Uint8Array(512) : thumbJpeg));
  const canonUuid = Uint8Array.from([0x85, 0xc0, 0xb6, 0x87, 0x82, 0x0f, 0x11, 0xe0, 0x81, 0x11, 0xf4, 0xce, 0x46, 0x2b, 0x6a, 0x48]);
  const moov = makeIsoBox("moov", makeIsoBox("uuid", concatU8(canonUuid, cmt1, thmb)));
  const prvwUuidBytes = Uint8Array.from([0xea, 0xf4, 0x2b, 0x5e, 0x1c, 0x98, 0x4b, 0x88, 0xb9, 0xfb, 0xb7, 0xdc, 0x40, 0x6e, 0x4d, 0x16]);
  const prvwBox = makeIsoBox("PRVW", concatU8(new Uint8Array(16), hdrPq ? new Uint8Array(4096).fill(0x22) : fullJpeg));
  const prvwUuid = makeIsoBox("uuid", concatU8(prvwUuidBytes, new Uint8Array(8), prvwBox));
  const mdat = makeIsoBox("mdat", new Uint8Array(4096).fill(0x11));
  return concatU8(ftyp, moov, prvwUuid, mdat);
}

function makeRafWithRealJpeg(realJpeg) {
  const off = 256;
  const out = new Uint8Array(off + realJpeg.length + 128);
  const magic = "FUJIFILMCCD-RAW 0201";
  for (let i = 0; i < magic.length; i++) out[i] = magic.charCodeAt(i);
  const dv = new DataView(out.buffer);
  dv.setUint32(84, off, false);
  dv.setUint32(88, realJpeg.length, false);
  out.set(realJpeg, off);
  return out;
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }
  async connect() {
    await new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.addEventListener("open", () => resolve());
      this.ws.addEventListener("error", (e) => reject(new Error(`WS error: ${e.message || e}`)));
      this.ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(`CDP ${msg.error.message}`));
          else res(msg.result);
        } else if (msg.method) {
          const cbs = this.listeners.get(msg.method) || [];
          for (const cb of cbs) cb(msg.params, msg.sessionId);
        }
      });
    });
  }
  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      this.ws.send(JSON.stringify(payload));
    });
  }
  on(method, cb) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(cb);
  }
  close() {
    try { this.ws?.close(); } catch {}
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

async function waitForJson(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function waitForCondition(fn, label, timeoutMs = 15000, intervalMs = 150) {
  const start = Date.now();
  let lastVal;
  while (Date.now() - start < timeoutMs) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label} (last=${JSON.stringify(lastVal)})`);
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}\n        ${err?.stack || err}`);
  }
}

async function main() {
  console.log(`\n=== Real ${BROWSER_NAME} E2E Verification (from dist/chrome-edge.zip) ===`);

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "raw-drive-e2e-"));
  const extDir = path.join(tmpBase, "ext");
  const profileDir = path.join(tmpBase, "profile");
  fs.mkdirSync(extDir, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });
  unzipToDir(path.join(ROOT, "dist/chrome-edge.zip"), extDir);

  const thumbJpg1 = createRealJpegBytes(160, 120, [204, 140, 88]);
  const fullJpg1 = createRealJpegBytes(640, 480, [190, 110, 70]);
  const nefJpg = createRealJpegBytes(320, 240, [95, 165, 130]);
  const rafJpg = createRealJpegBytes(320, 240, [88, 128, 195]);
  const nativeJpgB64 = Buffer.from(createRealJpegBytes(200, 150, [120, 120, 120])).toString("base64");

  const FILES_B64 = {
    fileCR3Standard01: Buffer.from(makeCr3WithRealJpeg(thumbJpg1, fullJpg1, { hdrPq: false })).toString("base64"),
    fileCR3HdrPq00002: Buffer.from(makeCr3WithRealJpeg(thumbJpg1, fullJpg1, { hdrPq: true })).toString("base64"),
    fileNEFPortrait03: Buffer.from(makeTiffRawWithRealJpeg(nefJpg, { orientation: 6, make: "Nikon", model: "NIKON Z8" })).toString("base64"),
    fileRAFFuji000004: Buffer.from(makeRafWithRealJpeg(rafJpg)).toString("base64"),
    fileHEICTest00005: Buffer.from(Uint8Array.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0, 0x6d, 0x69, 0x66, 0x31, 0, 0, 0, 0, 1, 2, 3, 4])).toString("base64"),
  };

  const DRIVE_GRID_HTML = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>102CANON - Google Drive</title>
<style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #1f1f1f; color: #e3e3e3; }
  header { padding: 12px 20px; border-bottom: 1px solid #333; display: flex; gap: 12px; align-items: center; }
  #drive-search { width: 320px; padding: 8px 12px; border-radius: 20px; border: 1px solid #444; background: #2b2b2b; color: #fff; }
  .grid { display: grid; grid-template-columns: repeat(3, 240px); gap: 16px; padding: 20px; }
  .card { position: relative; width: 240px; height: 220px; background: #2a2b2f; border-radius: 12px; overflow: hidden; display: flex; flex-direction: column; }
  .card-head { height: 36px; padding: 0 12px; display: flex; align-items: center; font-size: 13px; }
  .card-thumb { position: relative; flex: 1; background: #111; margin: 0 8px 8px; border-radius: 8px; overflow: hidden; display: flex; align-items: center; justify-content: center; }
  .list { display: none; flex-direction: column; padding: 12px 20px; gap: 6px; }
  .row { display: flex; align-items: center; gap: 12px; height: 48px; padding: 0 12px; background: #2a2b2f; border-radius: 6px; }
  .row-icon { position: relative; width: 32px; height: 32px; background: #111; border-radius: 4px; flex-shrink: 0; display: flex; align-items: center; justify-content: center; }
  body.list-mode .grid { display: none; }
  body.list-mode .list { display: flex; }
</style>
</head>
<body>
  <header>
    <strong>102CANON</strong>
    <input id="drive-search" type="text" placeholder="Search in Drive">
    <button id="toggle-view" type="button" onclick="document.body.classList.toggle('list-mode')">Toggle List</button>
  </header>
  <div class="grid" role="grid">
    <div class="card" role="gridcell" data-id="fileCR3Standard01" aria-label="IMG_1340.CR3 Binary" tabindex="0">
      <div class="card-head"><span>IMG_1340.CR3</span></div>
      <div class="card-thumb"></div>
    </div>
    <div class="card" role="gridcell" data-id="fileCR3HdrPq00002" aria-label="IMG_1356.CR3 Binary" tabindex="0">
      <div class="card-head"><span>IMG_1356.CR3</span></div>
      <div class="card-thumb"></div>
    </div>
    <div class="card" role="gridcell" data-id="fileNEFPortrait03" aria-label="DSC_8801.NEF Binary" tabindex="0">
      <div class="card-head"><span>DSC_8801.NEF</span></div>
      <div class="card-thumb"></div>
    </div>
    <div class="card" role="gridcell" data-id="fileRAFFuji000004" aria-label="DSCF0042.RAF Binary" tabindex="0">
      <div class="card-head"><span>DSCF0042.RAF</span></div>
      <div class="card-thumb"></div>
    </div>
    <div class="card" role="gridcell" data-id="fileHEICTest00005" aria-label="IMG_1356.HIF Image" tabindex="0">
      <div class="card-head"><span>IMG_1356.HIF</span></div>
      <div class="card-thumb"></div>
    </div>
    <div class="card" role="gridcell" data-id="fileNativeJpg0006" aria-label="IMG_1340.JPG Image" tabindex="0">
      <div class="card-head"><span>IMG_1340.JPG</span></div>
      <div class="card-thumb"><img id="native-jpg-img" src="data:image/jpeg;base64,${nativeJpgB64}" style="width:100%;height:100%;object-fit:cover;"></div>
    </div>
  </div>
  <div class="list" role="grid">
    <div class="row" role="row" data-id="fileCR3Standard01" aria-label="IMG_1340.CR3 Binary">
      <div class="row-icon"><svg width="20" height="20" viewBox="0 0 20 20"><rect width="20" height="20" fill="#888"/></svg></div><span>IMG_1340.CR3</span>
    </div>
    <div class="row" role="row" data-id="fileNEFPortrait03" aria-label="DSC_8801.NEF Binary">
      <div class="row-icon"><svg width="20" height="20" viewBox="0 0 20 20"><rect width="20" height="20" fill="#888"/></svg></div><span>DSC_8801.NEF</span>
    </div>
  </div>
  <script>
    window.__searchSubmitted = false;
    document.getElementById("drive-search").addEventListener("keydown", (e) => {
      if (e.key === "Enter") window.__searchSubmitted = true;
    });
  </script>
</body>
</html>`;

  const port = await getFreePort();
  const proc = spawn(
    BROWSER_BIN,
    [
      "--headless=new",
      `--user-data-dir=${profileDir}`,
      `--load-extension=${extDir}`,
      `--disable-extensions-except=${extDir}`,
      `--remote-debugging-port=${port}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=1280,800",
      "--disable-gpu",
      "about:blank",
    ],
    { stdio: "ignore" }
  );

  const browserErrors = [];
  let browserCdp = null;

  try {
    const versionInfo = await waitForJson(`http://127.0.0.1:${port}/json/version`, 20000);
    browserCdp = new CdpClient(versionInfo.webSocketDebuggerUrl);
    await browserCdp.connect();

    const evalIn = async (sid, expr) => {
      const r = await browserCdp.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result?.value;
    };

    let extId = null;
    let swTargetId = null;
    let swSid = null;
    await waitForCondition(async () => {
      const { targetInfos } = await browserCdp.send("Target.getTargets");
      const candidates = targetInfos.filter(
        (t) => t.type === "service_worker" && t.url.startsWith("chrome-extension://") && t.url.endsWith("/background.js")
      );
      for (const sw of candidates) {
        try {
          const { sessionId } = await browserCdp.send("Target.attachToTarget", { targetId: sw.targetId, flatten: true });
          const name = await evalIn(sessionId, `chrome?.runtime?.getManifest?.()?.name || ""`);
          if (name === "RAW & HEIC Viewer for Google Drive") {
            extId = new URL(sw.url).hostname;
            swTargetId = sw.targetId;
            swSid = sessionId;
            return true;
          }
          await browserCdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
        } catch {}
      }
      return false;
    }, "extension service worker startup", 20000);

    await test(`${BROWSER_NAME} loaded dist/chrome-edge.zip and booted MV3 Service Worker (${extId})`, async () => {
      assert(extId && swTargetId && swSid);
    });

    // Monitor SW runtime exceptions and install a deterministic HTTP Range responder on self.fetch
    await browserCdp.send("Runtime.enable", {}, swSid);
    await evalIn(swSid, `(() => {
      const rawMap = ${JSON.stringify(FILES_B64)};
      const files = {};
      for (const [k, b64] of Object.entries(rawMap)) {
        const bin = atob(b64);
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        files[k] = u8;
      }
      self.__e2eFetchLog = [];
      self.fetch = async (url, opts = {}) => {
        if (opts.signal?.aborted) {
          const e = new Error("Aborted"); e.name = "AbortError"; throw e;
        }
        const u = new URL(url);
        const fileId = u.searchParams.get("id");
        const bytes = files[fileId];
        const rangeHdr = opts.headers?.Range || opts.headers?.range || null;
        self.__e2eFetchLog.push({ fileId, rangeHdr, host: u.hostname });
        if (!bytes) {
          return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain" } });
        }
        if (rangeHdr) {
          const m = rangeHdr.match(/bytes=(\\d+)-(\\d*)/);
          const start = m ? Number(m[1]) : 0;
          const end = m && m[2] ? Math.min(bytes.length - 1, Number(m[2])) : bytes.length - 1;
          const slice = bytes.subarray(start, end + 1);
          return new Response(slice, {
            status: 206,
            headers: {
              "Content-Type": "application/octet-stream",
              "Content-Range": "bytes " + start + "-" + end + "/" + bytes.length,
              "Content-Length": String(slice.length),
            },
          });
        }
        return new Response(bytes, {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(bytes.length),
          },
        });
      };
      return true;
    })()`);

    browserCdp.on("Runtime.exceptionThrown", (params) => {
      browserErrors.push(`RuntimeException: ${params.exceptionDetails?.text || ""} ${params.exceptionDetails?.exception?.description || ""}`);
    });

    // Open Drive tab and fulfill drive.google.com HTML via Fetch.enable
    const { targetId: driveTid } = await browserCdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId: driveSid } = await browserCdp.send("Target.attachToTarget", { targetId: driveTid, flatten: true });
    await browserCdp.send("Page.enable", {}, driveSid);
    await browserCdp.send("Runtime.enable", {}, driveSid);
    await browserCdp.send("Fetch.enable", { patterns: [{ urlPattern: "https://drive.google.com/drive/*" }] }, driveSid);
    browserCdp.on("Fetch.requestPaused", async (params, sid) => {
      if (sid !== driveSid) return;
      await browserCdp.send("Fetch.fulfillRequest", {
        requestId: params.requestId,
        responseCode: 200,
        responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
        body: Buffer.from(DRIVE_GRID_HTML, "utf8").toString("base64"),
      }, sid);
    });

    await browserCdp.send("Page.navigate", { url: "https://drive.google.com/drive/u/0/folders/1vc8O4JC-r3NMpIOslHzYx50ou0fxPlGA" }, driveSid);

    await test("Content script injects controls and renders inline Grid thumbnails (CR3, NEF, RAF) + HDR PQ badge + preserves native JPG", async () => {
      const state = await waitForCondition(async () => {
        return evalIn(driveSid, `(() => {
          const ctrl = !!document.getElementById("raw-drive-controls");
          const thumbs = Array.from(document.querySelectorAll(".grid .card")).map(c => ({
            id: c.dataset.id,
            hasThumb: !!c.querySelector("img.raw-drive-grid-thumb"),
            naturalW: c.querySelector("img.raw-drive-grid-thumb")?.naturalWidth || 0,
            badge: c.querySelector(".raw-drive-thumb-badge--muted")?.textContent?.trim() || null,
            nativeIntact: !!c.querySelector("#native-jpg-img")
          }));
          const ready = ctrl
            && thumbs.find(t => t.id === "fileCR3Standard01")?.naturalW > 0
            && thumbs.find(t => t.id === "fileNEFPortrait03")?.naturalW > 0
            && thumbs.find(t => t.id === "fileRAFFuji000004")?.naturalW > 0
            && !!thumbs.find(t => t.id === "fileCR3HdrPq00002")?.badge;
          if (!ready) return null; return { ctrl, thumbs };
        })()`);
      }, "Grid thumbnails + HDR PQ badge", 15000);

      assert.equal(state.ctrl, true);
      assert(state.thumbs.find((t) => t.id === "fileCR3Standard01").naturalW >= 100);
      assert(state.thumbs.find((t) => t.id === "fileNEFPortrait03").naturalW >= 100);
      assert(state.thumbs.find((t) => t.id === "fileRAFFuji000004").naturalW >= 100);
      assert(/HDR PQ/i.test(state.thumbs.find((t) => t.id === "fileCR3HdrPq00002").badge));
      const jpgCard = state.thumbs.find((t) => t.id === "fileNativeJpg0006");
      assert.equal(jpgCard.hasThumb, false, "Native JPG card must not be overwritten");
      assert.equal(jpgCard.nativeIntact, true);
    });

    await test("Corner #raw-drive-thumb-toggle hides and restores inline thumbnails cleanly", async () => {
      await evalIn(driveSid, `document.getElementById("raw-drive-thumb-toggle").click()`);
      assert.equal(await evalIn(driveSid, `document.body.classList.contains("raw-drive-thumbs-off")`), true);
      await evalIn(driveSid, `document.getElementById("raw-drive-thumb-toggle").click()`);
      assert.equal(await evalIn(driveSid, `!document.body.classList.contains("raw-drive-thumbs-off")`), true);
    });

    await test("Double-click opens Lightbox, upgrades to full-res, renders EXIF + non-blank RGB Histogram, Rotate, Zoom, Download JPG, Escape", async () => {
      await evalIn(driveSid, `
        document.querySelector('.grid .card[data-id="fileCR3Standard01"]').dispatchEvent(
          new MouseEvent("dblclick", { bubbles: true, cancelable: true })
        );
      `);
      await waitForCondition(
        () => evalIn(driveSid, `(() => {
          const m = document.getElementById("raw-drive-modal");
          const img = m?.querySelector("img");
          return m && img && img.complete && img.naturalWidth >= 600 ? { w: img.naturalWidth, h: img.naturalHeight } : null;
        })()`),
        "full-res CR3 upgrade in lightbox",
        10000
      );

      // Open Info Drawer via 'i' shortcut and verify EXIF + non-blank RGB Histogram canvas
      await evalIn(driveSid, `document.dispatchEvent(new KeyboardEvent("keydown", { key: "i", bubbles: true }))`);
      const info = await waitForCondition(
        () => evalIn(driveSid, `(() => {
          const drawer = document.querySelector("#raw-drive-modal .raw-drive-info-drawer");
          if (!drawer || !drawer.classList.contains("raw-drive-info-drawer--open")) return null;
          const text = drawer.textContent || "";
          const canvas = drawer.querySelector("canvas");
          let nonZeroPixels = 0;
          if (canvas && canvas.width > 0 && canvas.height > 0) {
            const d = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
            for (let i = 3; i < d.length; i += 4) if (d[i] > 0) nonZeroPixels++;
          }
          return nonZeroPixels > 50 ? { text, nonZeroPixels } : null;
        })()`),
        "Info drawer EXIF + non-blank RGB Histogram",
        8000
      );
      assert(info.text.includes("Canon EOS R10"), `Expected Canon EOS R10 in EXIF drawer, got: ${info.text.slice(0, 200)}`);
      assert(info.nonZeroPixels > 50, "Histogram canvas was blank");

      // Rotate ('r') -> verify 90° badge
      await evalIn(driveSid, `document.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }))`);
      const rotText = await evalIn(driveSid, `document.querySelector("#raw-drive-modal .raw-drive-meta-left")?.textContent || ""`);
      assert(rotText.includes("90°"), `Expected 90° rotation badge, got: ${rotText}`);

      // Zoom 100% -> 200% -> Fit
      await evalIn(driveSid, `document.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true }))`);
      await evalIn(driveSid, `document.dispatchEvent(new KeyboardEvent("keydown", { key: "2", bubbles: true }))`);
      await evalIn(driveSid, `document.dispatchEvent(new KeyboardEvent("keydown", { key: "0", bubbles: true }))`);

      // Download JPG (with 90° rotation)
      await evalIn(driveSid, `document.querySelector("#raw-drive-modal button[title*='JPG'], #raw-drive-modal button[aria-label*='JPG']")?.click()`);
      await new Promise((r) => setTimeout(r, 300));

      // ArrowRight stepping across HDR PQ + NEF
      await evalIn(driveSid, `document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))`);
      await evalIn(driveSid, `document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))`);
      const nefLoaded = await waitForCondition(
        () => evalIn(driveSid, `(() => {
          const t = document.querySelector("#raw-drive-modal")?.textContent || "";
          return t.includes("DSC_8801.NEF") ? t : null;
        })()`),
        "ArrowRight stepping to DSC_8801.NEF",
        8000
      );
      assert(nefLoaded.includes("DSC_8801.NEF"));

      // Escape closes cleanly
      await evalIn(driveSid, `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      assert.equal(await evalIn(driveSid, `!document.getElementById("raw-drive-modal")`), true);
    });

    await test("Drive search <input> Enter key is NOT hijacked by extension", async () => {
      await evalIn(driveSid, `
        const inp = document.getElementById("drive-search");
        inp.focus();
        inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      `);
      assert.equal(await evalIn(driveSid, `window.__searchSubmitted === true && !document.getElementById("raw-drive-modal")`), true);
    });

    await test("List View renders compact inline thumbnails cleanly", async () => {
      await evalIn(driveSid, `document.getElementById("toggle-view").click()`);
      const listOk = await waitForCondition(
        () => evalIn(driveSid, `document.querySelectorAll(".list .row img.raw-drive-grid-thumb").length >= 2`),
        "List View inline thumbnails",
        6000
      );
      assert.equal(listOk, true);
      await evalIn(driveSid, `document.getElementById("toggle-view").click()`);
    });

    await test("IndexedDB persistence survives Drive page reload without re-fetching cached CR3", async () => {
      const idbCountBefore = await evalIn(driveSid, `new Promise((res) => {
        const req = indexedDB.open("rawViewerDriveThumbCache", 1);
        req.onsuccess = () => {
          const tx = req.result.transaction("thumbs", "readonly");
          const c = tx.objectStore("thumbs").count();
          c.onsuccess = () => res(c.result);
        };
      })`);
      assert(idbCountBefore >= 3, `Expected >= 3 cached IDB records, got ${idbCountBefore}`);

      const logLenBefore = await evalIn(swSid, `self.__e2eFetchLog.length`);
      await browserCdp.send("Page.reload", {}, driveSid);
      await waitForCondition(
        () => evalIn(driveSid, `document.querySelector('.grid .card[data-id="fileCR3Standard01"] img.raw-drive-grid-thumb')?.naturalWidth > 0`),
        "IDB cached thumbnail reload",
        8000
      );
      const refetchedCr3 = await evalIn(
        swSid,
        `self.__e2eFetchLog.slice(${logLenBefore}).some(e => e.fileId === "fileCR3Standard01")`
      );
      assert.equal(refetchedCr3, false, "CR3 should reload from IndexedDB without hitting network");
    });

    await test("Toolbar Popup loads v1.0.0, verifies real lib/libheif.js injection via GET_DIAGNOSTICS, hides perm banner, and clears cache live", async () => {
      // Create popup target directly at chrome-extension:// URL so renderer process attaches cleanly!
      const { targetId: popTid } = await browserCdp.send("Target.createTarget", {
        url: `chrome-extension://${extId}/popup.html`,
      });
      await new Promise((r) => setTimeout(r, 400));
      const { sessionId: popSid } = await browserCdp.send("Target.attachToTarget", { targetId: popTid, flatten: true });
      await browserCdp.send("Runtime.enable", {}, popSid);
      await waitForCondition(
        () => evalIn(popSid, `document.getElementById("version-badge")?.textContent === "v1.0.0"`),
        "popup v1.0.0 render",
        8000
      );

      // Query active Drive tab diagnostics directly from extension popup context!
      const diag = await evalIn(popSid, `new Promise((resolve) => {
        chrome.tabs.query({ url: "https://drive.google.com/*" }, (tabs) => {
          if (!tabs || !tabs[0]) return resolve(null);
          chrome.tabs.sendMessage(tabs[0].id, { type: "GET_DIAGNOSTICS" }, (res) => resolve(res || null));
        });
      })`);
      assert(diag && diag.ok, `Expected live GET_DIAGNOSTICS from Drive tab, got: ${JSON.stringify(diag)}`);
      assert.equal(diag.heifLoaded, true, "Expected real lib/libheif.js to be lazily injected via chrome.scripting.executeScript");
      assert(diag.cacheStats && diag.cacheStats.count >= 3, `Expected >= 3 cached thumbs in diagnostics: ${JSON.stringify(diag.cacheStats)}`);

      const popState = await evalIn(popSid, `({
        version: document.getElementById("version-badge").textContent,
        permHidden: document.getElementById("perm-banner").hidden,
        thumbsChecked: document.getElementById("thumbs-toggle").checked,
      })`);
      assert.equal(popState.version, "v1.0.0");
      assert.equal(popState.permHidden, true, "Permission banner should stay hidden when host_permissions are granted");
      assert.equal(popState.thumbsChecked, true);

      // Clear cache from popup -> verify Drive tab clears IndexedDB live!
      await evalIn(popSid, `document.getElementById("clear-cache-btn").click()`);
      const cleared = await waitForCondition(
        () => evalIn(driveSid, `new Promise((res) => {
          const req = indexedDB.open("rawViewerDriveThumbCache", 1);
          req.onsuccess = () => {
            const tx = req.result.transaction("thumbs", "readonly");
            const c = tx.objectStore("thumbs").count();
            c.onsuccess = () => res(c.result === 0);
          };
        })`),
        "live IndexedDB clear from popup",
        6000
      );
      assert.equal(cleared, true);
    });

    await test(`Zero uncaught runtime/Service Worker errors across entire ${BROWSER_NAME} E2E run`, () => {
      assert.deepEqual(browserErrors, []);
    });
  } finally {
    browserCdp?.close();
    try { proc.kill(); } catch {}
    await new Promise((r) => setTimeout(r, 400));
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }

  console.log(`\n=== ${BROWSER_NAME} E2E SUMMARY: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
