#!/usr/bin/env node
/**
 * Comprehensive Automated Verification Suite for RAW & HEIC Viewer for Google Drive.
 * Zero external dependencies — runs on plain Node.js (>=18).
 *
 * Covers:
 *   1. Static store-policy & MV3 compliance linter (Edge + Chrome + Firefox)
 *   2. Release ZIP integrity & manifest validation (dist/chrome-edge.zip & dist/firefox.zip)
 *   3. lib/raw-parser.js binary parser tests (CR3, HDR PQ CR3, TIFF/CR2/NEF/ARW/DNG, RAF, ORF, RW2, HEIC, EXIF/GPS, adversarial fuzzing)
 *   4. background.js dual-runtime tests (Chromium Service Worker + Firefox Event Page + mocked Range/stream-cut/abort/error flows)
 *   5. lib/libheif.js real runtime version detection & smoke test
 */

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    failures.push({ name, err });
    console.error(`  FAIL  ${name}\n        ${err?.stack || err}`);
  }
}

// --- Tiny ZIP reader to verify actual packaged artifacts ---
function readZipEntries(zipBuf) {
  // Find End of Central Directory (0x06054b50)
  let eocdPos = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  assert(eocdPos !== -1, "Invalid ZIP: EOCD not found");
  const count = zipBuf.readUInt16LE(eocdPos + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdPos + 16);

  const entries = new Map();
  let pos = cdOffset;
  for (let i = 0; i < count; i++) {
    assert.equal(zipBuf.readUInt32LE(pos), 0x02014b50, "Invalid central directory signature");
    const method = zipBuf.readUInt16LE(pos + 10);
    const compSize = zipBuf.readUInt32LE(pos + 20);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const localOffset = zipBuf.readUInt32LE(pos + 42);
    const name = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");

    assert.equal(zipBuf.readUInt32LE(localOffset), 0x04034b50, `Invalid local header for ${name}`);
    const lfNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lfExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lfNameLen + lfExtraLen;
    const compData = zipBuf.subarray(dataStart, dataStart + compSize);
    const data = method === 0 ? compData : zlib.inflateRawSync(compData);
    entries.set(name, data);

    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

// --- Synthetic Binary Builders for lib/raw-parser.js ---
function makeTinyJpeg(payloadSize = 64) {
  const body = new Uint8Array(payloadSize);
  for (let i = 0; i < payloadSize; i++) body[i] = (i * 31) & 0x7f; // avoid accidental 0xFF
  const out = new Uint8Array(2 + 4 + payloadSize + 2);
  out[0] = 0xff; out[1] = 0xd8; // SOI
  out[2] = 0xff; out[3] = 0xe0; out[4] = 0x00; out[5] = 0x02; // empty APP0
  out.set(body, 6);
  out[out.length - 2] = 0xff; out[out.length - 1] = 0xd9; // EOI
  return out;
}

function makeIsoBox(type, payload) {
  const out = new Uint8Array(8 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function concatU8(...arrs) {
  const total = arrs.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrs) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function makeTiffWithExifAndJpeg({ orientation = 6, jpegSize = 8192 } = {}) {
  // Minimal valid little-endian TIFF with IFD0 (Make, Model, Orientation, JPEGInterchangeFormat/Length, ExifIFD, GPSIFD)
  const buf = new Uint8Array(2048 + jpegSize);
  const dv = new DataView(buf.buffer);
  const writeAscii = (off, str) => {
    for (let i = 0; i < str.length; i++) buf[off + i] = str.charCodeAt(i);
    buf[off + str.length] = 0;
  };
  // Header: II 42 offset=8
  buf[0] = 0x49; buf[1] = 0x49;
  dv.setUint16(2, 42, true);
  dv.setUint32(4, 8, true);

  const makeOff = 400; writeAscii(makeOff, "Canon");
  const modelOff = 420; writeAscii(modelOff, "Canon EOS R5");
  const exifIfdOff = 500;
  const gpsIfdOff = 700;
  const jpegOff = 1024;
  const jpeg = makeTinyJpeg(jpegSize - 8);
  buf.set(jpeg, jpegOff);

  const writeEntry = (pos, tag, type, count, valOrOff) => {
    dv.setUint16(pos, tag, true);
    dv.setUint16(pos + 2, type, true);
    dv.setUint32(pos + 4, count, true);
    dv.setUint32(pos + 8, valOrOff, true);
  };

  // IFD0 at 8: 7 entries
  dv.setUint16(8, 7, true);
  let p = 10;
  writeEntry(p, 0x010f, 2, 6, makeOff); p += 12;          // Make
  writeEntry(p, 0x0110, 2, 13, modelOff); p += 12;        // Model
  writeEntry(p, 0x0112, 3, 1, orientation); p += 12;      // Orientation
  writeEntry(p, 0x0201, 4, 1, jpegOff); p += 12;          // JPEGInterchangeFormat
  writeEntry(p, 0x0202, 4, 1, jpeg.length); p += 12;      // JPEGInterchangeFormatLength
  writeEntry(p, 0x8769, 4, 1, exifIfdOff); p += 12;       // ExifIFDPointer
  writeEntry(p, 0x8825, 4, 1, gpsIfdOff); p += 12;        // GPSInfoIFDPointer
  dv.setUint32(p, 0, true); // next IFD = 0

  // ExifIFD at 500: ExposureTime (1/250), FNumber (2.8), ISO (800), FocalLength (50)
  const expOff = 620; dv.setUint32(expOff, 1, true); dv.setUint32(expOff + 4, 250, true);
  const fnumOff = 630; dv.setUint32(fnumOff, 28, true); dv.setUint32(fnumOff + 4, 10, true);
  const flOff = 640; dv.setUint32(flOff, 50, true); dv.setUint32(flOff + 4, 1, true);
  const dateOff = 650; writeAscii(dateOff, "2026:05:10 14:30:00");
  dv.setUint16(exifIfdOff, 5, true);
  p = exifIfdOff + 2;
  writeEntry(p, 0x829a, 5, 1, expOff); p += 12;
  writeEntry(p, 0x829d, 5, 1, fnumOff); p += 12;
  writeEntry(p, 0x8827, 3, 1, 800); p += 12;
  writeEntry(p, 0x9003, 2, 20, dateOff); p += 12;
  writeEntry(p, 0x920a, 5, 1, flOff); p += 12;
  dv.setUint32(p, 0, true);

  // GPS IFD at 700: 37°46'30"N, 122°25'10"W
  const latOff = 820;
  dv.setUint32(latOff, 37, true); dv.setUint32(latOff + 4, 1, true);
  dv.setUint32(latOff + 8, 46, true); dv.setUint32(latOff + 12, 1, true);
  dv.setUint32(latOff + 16, 30, true); dv.setUint32(latOff + 20, 1, true);
  const lonOff = 860;
  dv.setUint32(lonOff, 122, true); dv.setUint32(lonOff + 4, 1, true);
  dv.setUint32(lonOff + 8, 25, true); dv.setUint32(lonOff + 12, 1, true);
  dv.setUint32(lonOff + 16, 10, true); dv.setUint32(lonOff + 20, 1, true);
  dv.setUint16(gpsIfdOff, 4, true);
  p = gpsIfdOff + 2;
  writeEntry(p, 0x0001, 2, 2, 0x4e); p += 12; // 'N\0'
  writeEntry(p, 0x0002, 5, 3, latOff); p += 12;
  writeEntry(p, 0x0003, 2, 2, 0x57); p += 12; // 'W\0'
  writeEntry(p, 0x0004, 5, 3, lonOff); p += 12;
  dv.setUint32(p, 0, true);

  return { bytes: buf, jpegOff, jpegLen: jpeg.length };
}

function makeSyntheticCr3({ hdrPq = false } = {}) {
  const ftypPayload = new Uint8Array(12);
  // major brand 'crx '
  ftypPayload.set([0x63, 0x72, 0x78, 0x20, 0, 0, 0, 1, 0x63, 0x72, 0x78, 0x20]);
  const ftyp = makeIsoBox("ftyp", ftypPayload);

  // Canon UUID box inside moov containing CMT1 (TIFF EXIF) and THMB
  const cmt1Tiff = makeTiffWithExifAndJpeg({ orientation: 1, jpegSize: 256 }).bytes.subarray(0, 920);
  const cmt1 = makeIsoBox("CMT1", cmt1Tiff);
  const thmbJpeg = makeTinyJpeg(4096);
  const thmbPayload = concatU8(new Uint8Array(16), hdrPq ? new Uint8Array(256) : thmbJpeg);
  const thmb = makeIsoBox("THMB", thmbPayload);

  // Canon moov UUID = 85c0b687 820f 11e0 8111 f4ce462b6a48
  const canonMoovUuid = Uint8Array.from([
    0x85, 0xc0, 0xb6, 0x87, 0x82, 0x0f, 0x11, 0xe0,
    0x81, 0x11, 0xf4, 0xce, 0x46, 0x2b, 0x6a, 0x48,
  ]);
  const moovUuid = makeIsoBox("uuid", concatU8(canonMoovUuid, cmt1, thmb));
  const moov = makeIsoBox("moov", moovUuid);

  // PRVW UUID box (eaf42b5e 1c98 4b88 b9fb b7dc406e4d16)
  const prvwUuidBytes = Uint8Array.from([
    0xea, 0xf4, 0x2b, 0x5e, 0x1c, 0x98, 0x4b, 0x88,
    0xb9, 0xfb, 0xb7, 0xdc, 0x40, 0x6e, 0x4d, 0x16,
  ]);
  const prvwInner = hdrPq
    ? new Uint8Array(2048).fill(0x22) // non-JPEG HEVC-like payload
    : makeTinyJpeg(9000);
  const prvwBox = makeIsoBox("PRVW", concatU8(new Uint8Array(16), prvwInner));
  const prvwUuid = makeIsoBox("uuid", concatU8(prvwUuidBytes, new Uint8Array(8), prvwBox));
  const mdat = makeIsoBox("mdat", new Uint8Array(128).fill(0x11));

  return concatU8(ftyp, moov, prvwUuid, mdat);
}

function makeSyntheticRaf() {
  const jpeg = makeTinyJpeg(4096);
  const jpegOff = 256;
  const out = new Uint8Array(jpegOff + jpeg.length + 128);
  const dv = new DataView(out.buffer);
  const magic = "FUJIFILMCCD-RAW 0201";
  for (let i = 0; i < magic.length; i++) out[i] = magic.charCodeAt(i);
  dv.setUint32(84, jpegOff, false);
  dv.setUint32(88, jpeg.length, false);
  out.set(jpeg, jpegOff);
  return { bytes: out, jpegOff, jpegLen: jpeg.length };
}

// =========================================================================
// SUITE 1: STATIC & STORE POLICY LINTER
// =========================================================================
console.log("\n=== Suite 1: Static & Store Policy Linter ===");

await test("All runtime JS files pass Node syntax check", () => {
  for (const f of ["background.js", "content.js", "popup.js", "lib/raw-parser.js", "scripts/package.mjs"]) {
    execFileSync(process.execPath, ["--check", path.join(ROOT, f)], { stdio: "pipe" });
  }
});

await test("manifest.json meets Edge, Chrome, and MV3 limits", () => {
  const m = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  assert.equal(m.manifest_version, 3);
  assert(m.name.length > 0 && m.name.length <= 45, `name length ${m.name.length} > 45`);
  assert(m.description.length > 0 && m.description.length <= 132, `description length ${m.description.length} > 132`);
  assert(/^\d+\.\d+\.\d+$/.test(m.version), `invalid version: ${m.version}`);
  assert.equal(m.update_url, undefined, "update_url must not be set");
  assert(!/\bchrome\b/i.test(m.name) && !/\bchrome\b/i.test(m.description), "manifest mentions Chrome");
  assert.deepEqual(m.permissions, ["storage", "scripting"]);
  assert(!m.host_permissions.includes("<all_urls>"), "over-broad <all_urls>");
});

await test("Icons have exact PNG dimensions (16, 48, 128)", () => {
  for (const size of [16, 48, 128]) {
    const buf = fs.readFileSync(path.join(ROOT, "icons", `icon${size}.png`));
    assert.equal(buf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", `icon${size} not valid PNG`);
    assert.equal(buf.readUInt32BE(16), size);
    assert.equal(buf.readUInt32BE(20), size);
  }
});

await test("Zero innerHTML assignments, zero eval/Function, zero Chrome brand strings in runtime files", () => {
  for (const f of ["background.js", "content.js", "popup.js", "popup.html", "lib/raw-parser.js"]) {
    const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert(!/\.innerHTML\s*=/.test(txt), `${f} contains .innerHTML =`);
    assert(!/\beval\s*\(/.test(txt), `${f} contains eval(`);
    assert(!/\bnew\s+Function\s*\(/.test(txt), `${f} contains new Function(`);
    assert(!/\b(chrome\s+web\s+store|google\s+chrome)\b/i.test(txt), `${f} references Chrome store/browser`);
  }
  const heifTxt = fs.readFileSync(path.join(ROOT, "lib/libheif.js"), "utf8");
  assert(!/\beval\s*\(/.test(heifTxt), "libheif.js contains eval(");
  assert(!/\bnew\s+Function\s*\(/.test(heifTxt), "libheif.js contains new Function(");
  assert(!/https?:\/\//.test(heifTxt), "libheif.js contains external HTTP(S) URLs");
});

// =========================================================================
// SUITE 2: PACKAGING SCRIPT & RELEASE ZIP INTEGRITY
// =========================================================================
console.log("\n=== Suite 2: Release Packaging & ZIP Integrity ===");

await test("scripts/package.mjs builds dist/chrome-edge.zip and dist/firefox.zip cleanly", () => {
  execFileSync(process.execPath, [path.join(ROOT, "scripts/package.mjs")], { stdio: "pipe" });
  assert(fs.existsSync(path.join(ROOT, "dist/chrome-edge.zip")));
  assert(fs.existsSync(path.join(ROOT, "dist/firefox.zip")));
});

await test("dist/chrome-edge.zip has root manifest, POSIX paths, lib/LICENSE, and zero dev/docs leakage", () => {
  const entries = readZipEntries(fs.readFileSync(path.join(ROOT, "dist/chrome-edge.zip")));
  assert(entries.has("manifest.json"), "manifest.json must be at zip root");
  assert(entries.has("lib/LICENSE"), "LGPL lib/LICENSE must be packaged");
  assert(entries.has("lib/libheif.js"));
  assert(entries.has("lib/raw-parser.js"));
  for (const name of entries.keys()) {
    assert(!name.includes("\\"), `Backslash in zip path: ${name}`);
    assert(!/^(docs|scripts|tests|store-assets|dist|\.git)\//.test(name), `Leaked dev file: ${name}`);
  }
  const m = JSON.parse(entries.get("manifest.json").toString("utf8"));
  assert.equal(m.background.service_worker, "background.js");
  assert.equal(m.browser_specific_settings, undefined);
});

await test("dist/firefox.zip has valid Firefox MV3 manifest (scripts array with raw-parser + gecko settings)", () => {
  const entries = readZipEntries(fs.readFileSync(path.join(ROOT, "dist/firefox.zip")));
  assert(entries.has("manifest.json"));
  const m = JSON.parse(entries.get("manifest.json").toString("utf8"));
  assert.equal(m.background.service_worker, undefined);
  assert.deepEqual(m.background.scripts, ["lib/raw-parser.js", "background.js"]);
  assert(m.browser_specific_settings?.gecko?.id, "Missing gecko.id");
  assert(m.browser_specific_settings?.gecko?.strict_min_version, "Missing strict_min_version");
  assert.deepEqual(m.browser_specific_settings?.gecko?.data_collection_permissions?.required, ["none"]);
  for (const name of entries.keys()) {
    assert(!name.includes("\\"), `Backslash in zip path: ${name}`);
  }
});

// =========================================================================
// SUITE 3: lib/raw-parser.js BINARY PARSING & ADVERSARIAL FUZZING
// =========================================================================
console.log("\n=== Suite 3: lib/raw-parser.js Unit & Adversarial Tests ===");

function loadRawParser() {
  const code = fs.readFileSync(path.join(ROOT, "lib/raw-parser.js"), "utf8");
  const ctx = { self: {}, globalThis: {}, TextDecoder };
  ctx.self = ctx;
  ctx.globalThis = ctx;
  vm.runInNewContext(code, ctx, { filename: "lib/raw-parser.js" });
  return ctx.RawParser;
}

const RawParser = loadRawParser();

await test("detectContainer recognizes CR3, HEIC, RAF, TIFF-LE/BE, ORF, RW2, JPEG, and unknown", () => {
  const mk = (arr) => {
    const b = new Uint8Array(Math.max(16, arr.length));
    b.set(arr);
    return b;
  };
  assert.equal(RawParser.detectContainer(mk([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x63, 0x72, 0x78, 0x20])).type, "cr3");
  assert.equal(RawParser.detectContainer(mk([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63])).type, "isobmff");
  assert.equal(RawParser.detectContainer(new TextEncoder().encode("FUJIFILMCCD-RAW 0201")).type, "raf");
  assert.equal(RawParser.detectContainer(mk([0x49, 0x49, 0x2a, 0x00, 0, 0, 0, 8])).type, "tiff");
  assert.equal(RawParser.detectContainer(mk([0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8])).type, "tiff");
  assert.equal(RawParser.detectContainer(mk([0x49, 0x49, 0x52, 0x4f, 8, 0, 0, 0])).type, "tiff"); // ORF
  assert.equal(RawParser.detectContainer(mk([0x49, 0x49, 0x55, 0x00, 8, 0, 0, 0])).type, "tiff"); // RW2
  assert.equal(RawParser.detectContainer(mk([0xff, 0xd8, 0xff, 0xe1])).type, "jpeg");
  assert.equal(RawParser.detectContainer(new TextEncoder().encode("<!DOCTYPE html><html>")).type, "unknown");
  assert.equal(RawParser.detectContainer(new Uint8Array(0)).type, "unknown");
});

await test("Standard Canon CR3 extracts EXIF, quickPreview, and full preview cleanly", () => {
  const cr3 = makeSyntheticCr3({ hdrPq: false });
  const layout = RawParser.inspectRawLayout(cr3);
  assert.equal(layout.formatLabel, "CR3");
  assert.equal(layout.isHdrPq, false);
  assert(layout.quickPreview && layout.quickPreview.length > 1000, "Missing CR3 quickPreview");
  assert.equal(layout.exif.make, "Canon");
  assert.equal(layout.exif.model, "Canon EOS R5");
  assert.equal(layout.exif.iso, "ISO 800");
  assert.equal(layout.exif.aperture, "f/2.8");
  assert.equal(layout.exif.exposure, "1/250s");
  assert.equal(layout.exif.dateTime, "2026:05:10 14:30:00");
  assert.equal(layout.exif.focalLength, "50mm");
  assert(layout.exif.gps && layout.exif.gps.includes("37.775"), `Unexpected GPS: ${layout.exif.gps}`);

  const full = RawParser.parseRawPreview(cr3);
  assert(full.jpeg && full.jpeg.length >= 8900, "Expected larger PRVW JPEG on full parse");
});

await test("Canon HDR PQ CR3 fast-fails with isHdrPq === true and zero JPEG", () => {
  const cr3Hdr = makeSyntheticCr3({ hdrPq: true });
  const layout = RawParser.inspectRawLayout(cr3Hdr);
  assert.equal(layout.formatLabel, "CR3");
  assert.equal(layout.quickPreview, null);
  assert.equal(layout.isHdrPq, true);
});

await test("TIFF-based RAW extracts EXIF, GPS, Orientation=6, and embedded JPEG range", () => {
  const { bytes, jpegOff, jpegLen } = makeTiffWithExifAndJpeg({ orientation: 6, jpegSize: 8192 });
  const layout = RawParser.inspectRawLayout(bytes);
  assert.equal(layout.exif.orientation, 6);
  assert.equal(layout.exif.model, "Canon EOS R5");
  assert(layout.fullJpegRange, "Expected fullJpegRange");
  assert.equal(layout.fullJpegRange.offset, jpegOff);
  assert.equal(layout.fullJpegRange.length, jpegLen);
  const full = RawParser.parseRawPreview(bytes);
  assert.equal(full.jpeg.length, jpegLen);
});

await test("Fujifilm RAF extracts embedded JPEG from exact header offset/length", () => {
  const { bytes, jpegOff, jpegLen } = makeSyntheticRaf();
  const layout = RawParser.inspectRawLayout(bytes);
  assert.equal(layout.formatLabel, "RAF");
  assert.equal(layout.fullJpegRange.offset, jpegOff);
  assert.equal(layout.fullJpegRange.length, jpegLen);
  assert.equal(layout.quickPreview.length, jpegLen);
});

await test("Adversarial/corrupt buffers never throw or infinite-loop", () => {
  const cases = [
    new Uint8Array(0),
    new Uint8Array(12).fill(0),
    new Uint8Array(128).fill(0xff),
    // Cyclic TIFF IFD pointing back to offset 8 forever
    (() => {
      const b = new Uint8Array(64);
      const dv = new DataView(b.buffer);
      b[0] = 0x49; b[1] = 0x49; dv.setUint16(2, 42, true); dv.setUint32(4, 8, true);
      dv.setUint16(8, 1, true);
      dv.setUint16(10, 0x014a, true); dv.setUint16(12, 4, true); dv.setUint32(14, 1, true); dv.setUint32(18, 8, true);
      dv.setUint32(22, 8, true);
      return b;
    })(),
    // Zero-size & huge-size CR3 boxes
    Uint8Array.from([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0x63, 0x72, 0x78, 0x20, 0, 0, 0, 0, 0x6d, 0x6f, 0x6f, 0x76, 0xff, 0xff, 0xff, 0xff, 0x75, 0x75, 0x69, 0x64]),
  ];
  const t0 = Date.now();
  for (const buf of cases) {
    RawParser.detectContainer(buf);
    RawParser.inspectRawLayout(buf);
    RawParser.parseRawPreview(buf);
  }
  assert(Date.now() - t0 < 500, "Adversarial parsing took too long");
});

// =========================================================================
// SUITE 4: background.js DUAL-RUNTIME & NETWORK MOCK TESTS
// =========================================================================
console.log("\n=== Suite 4: background.js Dual-Runtime (Chromium SW + Firefox Event Page) ===");

function createBackgroundHarness({ runtime = "chromium", mockFetch }) {
  let onMessageListener = null;
  const executedScripts = [];
  const rawParserCode = fs.readFileSync(path.join(ROOT, "lib/raw-parser.js"), "utf8");
  const bgCode = fs.readFileSync(path.join(ROOT, "background.js"), "utf8");

  const api = {
    runtime: {
      onMessage: {
        addListener(fn) {
          onMessageListener = fn;
        },
      },
    },
    scripting: {
      async executeScript(opts) {
        executedScripts.push(opts);
        return [];
      },
    },
  };

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    TextDecoder,
    Uint8Array,
    DataView,
    ArrayBuffer,
    Map,
    Set,
    AbortController,
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    fetch: mockFetch || (async () => { throw new Error("unexpected fetch"); }),
    chrome: api,
  };
  if (runtime === "firefox") {
    sandbox.browser = api;
    // Notice: NO importScripts in Firefox MV3 background event pages!
  } else {
    sandbox.importScripts = (rel) => {
      assert.equal(rel, "lib/raw-parser.js");
      vm.runInContext(rawParserCode, ctx, { filename: rel });
    };
  }
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  if (runtime === "firefox") {
    // Manifest loads lib/raw-parser.js before background.js
    vm.runInContext(rawParserCode, ctx, { filename: "lib/raw-parser.js" });
  }
  vm.runInContext(bgCode, ctx, { filename: "background.js" });

  function dispatchMessage(msg, sender = { tab: { id: 42 }, frameId: 0 }) {
    return new Promise((resolve) => {
      let responded = false;
      const ret = onMessageListener(msg, sender, (res) => {
        responded = true;
        resolve(res);
      });
      if (ret === false && !responded) resolve(undefined);
    });
  }

  return { ctx, dispatchMessage, executedScripts };
}

function makeMockResponse(bytes, { status = 200, headers = {}, url = "https://drive.usercontent.google.com/download" } = {}) {
  const hdrMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  let sent = false;
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: { get: (k) => hdrMap.get(k.toLowerCase()) ?? null },
    async text() { return new TextDecoder().decode(bytes); },
    async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
    body: {
      getReader() {
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: bytes };
          },
          releaseLock() {},
        };
      },
    },
  };
}

await test("background.js boots cleanly in Chromium Service Worker AND Firefox Event Page (no importScripts)", () => {
  const cr = createBackgroundHarness({ runtime: "chromium" });
  const ff = createBackgroundHarness({ runtime: "firefox" });
  assert(cr.ctx.RawParser && ff.ctx.RawParser);
});

await test("buildUrls preserves authuser=0/1 and resourcekey", () => {
  const { ctx } = createBackgroundHarness({ runtime: "chromium" });
  const urls = ctx.buildUrls("abc123456789", "1", "0-rkXYZ");
  assert(urls[0].includes("authuser=1") && urls[0].includes("resourcekey=0-rkXYZ"));
  assert(urls[1].includes("drive.google.com/uc") && urls[1].includes("authuser=1"));
});

await test("ENSURE_LIBHEIF injects lib/libheif.js into exact tabId and frameId", async () => {
  const { dispatchMessage, executedScripts } = createBackgroundHarness({ runtime: "firefox" });
  const res = await dispatchMessage({ type: "ENSURE_LIBHEIF" }, { tab: { id: 99 }, frameId: 3 });
  assert.equal(res.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(executedScripts[0])), {
    target: { tabId: 99, frameIds: [3] },
    files: ["lib/libheif.js"],
  });
});

await test("FETCH_MEDIA handles 206 CR3 quick probe, HDR PQ fast-fail, 403/404/429, and login/virus HTML", async () => {
  const cr3 = makeSyntheticCr3({ hdrPq: false });
  const cr3Hdr = makeSyntheticCr3({ hdrPq: true });

  // 1. Standard CR3 206 probe
  {
    const { dispatchMessage } = createBackgroundHarness({
      runtime: "chromium",
      mockFetch: async () =>
        makeMockResponse(cr3, {
          status: 206,
          headers: { "content-type": "application/octet-stream", "content-range": `bytes 0-${cr3.length - 1}/42000000` },
        }),
    });
    const res = await dispatchMessage({ type: "FETCH_MEDIA", fileId: "file123456789", mode: "thumb" });
    assert.equal(res.ok, true);
    assert.equal(res.kind, "jpeg-preview");
    assert.equal(res.formatLabel, "CR3");
    assert.equal(res.byteLength, 42000000);
    assert.equal(res.exif.model, "Canon EOS R5");
  }

  // 2. HDR PQ CR3 fast-fail
  {
    const { dispatchMessage } = createBackgroundHarness({
      runtime: "chromium",
      mockFetch: async () =>
        makeMockResponse(cr3Hdr, {
          status: 206,
          headers: { "content-type": "application/octet-stream", "content-range": `bytes 0-${cr3Hdr.length - 1}/45000000` },
        }),
    });
    const res = await dispatchMessage({ type: "FETCH_MEDIA", fileId: "hdr1234567890", mode: "quick" });
    assert.equal(res.ok, false);
    assert.equal(res.permanentUnsupported, true);
    assert.equal(res.isHdrPq, true);
    assert(/HDR PQ/i.test(res.error));
  }

  // 3. Login HTML redirect
  {
    const html = new TextEncoder().encode("<!doctype html><html><body>ServiceLogin Sign in</body></html>");
    const { dispatchMessage } = createBackgroundHarness({
      runtime: "chromium",
      mockFetch: async () =>
        makeMockResponse(html, {
          status: 200,
          url: "https://accounts.google.com/ServiceLogin",
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    });
    const res = await dispatchMessage({ type: "FETCH_MEDIA", fileId: "priv123456789", mode: "quick" });
    assert.equal(res.ok, false);
    assert(/signed in/i.test(res.error));
  }

  // 4. Virus scan interstitial HTML
  {
    const html = new TextEncoder().encode("<html><body>Google Drive can't scan this file for viruses. Download anyway</body></html>");
    const { dispatchMessage } = createBackgroundHarness({
      runtime: "chromium",
      mockFetch: async () =>
        makeMockResponse(html, { status: 200, headers: { "content-type": "text/html" } }),
    });
    const res = await dispatchMessage({ type: "FETCH_MEDIA", fileId: "big1234567890", mode: "quick" });
    assert.equal(res.ok, false);
    assert(/virus-scan/i.test(res.error));
  }

  // 5. HTTP 403 / 404 / 429
  for (const [code, rx] of [[403, /Access denied/i], [404, /not be found/i], [429, /rate-limiting/i]]) {
    const { dispatchMessage } = createBackgroundHarness({
      runtime: "chromium",
      mockFetch: async () =>
        makeMockResponse(new Uint8Array(0), { status: code, headers: { "content-type": "text/plain" } }),
    });
    const res = await dispatchMessage({ type: "FETCH_MEDIA", fileId: "err1234567890", mode: "full" });
    assert.equal(res.ok, false);
    assert(rx.test(res.error), `Expected ${rx} for HTTP ${code}, got: ${res.error}`);
  }

  // 6. Targeted Range Fast Path 1 in fetchFullResolution (fetches ONLY embedded JPEG range, not full 40 MB)
  {
    const { bytes, jpegOff, jpegLen } = makeTiffWithExifAndJpeg({ orientation: 1, jpegSize: 8192 });
    const seenRanges = [];
    const { dispatchMessage } = createBackgroundHarness({
      runtime: "chromium",
      mockFetch: async (_url, opts) => {
        seenRanges.push(opts?.headers?.Range || null);
        return makeMockResponse(bytes.subarray(jpegOff, jpegOff + jpegLen), {
          status: 206,
          headers: {
            "content-type": "application/octet-stream",
            "content-range": `bytes ${jpegOff}-${jpegOff + jpegLen - 1}/42000000`,
          },
        });
      },
    });
    const res = await dispatchMessage({
      type: "FETCH_MEDIA",
      fileId: "rng1234567890",
      mode: "full",
      hint: { fullJpegRange: { offset: jpegOff, length: jpegLen }, rangeSupported: true, totalBytes: 42000000, formatLabel: "NEF" },
    });
    assert.equal(res.ok, true);
    assert.equal(res.previewByteLength, jpegLen);
    assert.equal(res.byteLength, 42000000);
    assert.equal(seenRanges[0], `bytes=${jpegOff}-${jpegOff + jpegLen - 1}`);
  }

  // 7. HEIC 206 partial probe automatically escalates to full HEIC download
  {
    const heicHeader = Uint8Array.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0, 0x6d, 0x69, 0x66, 0x31, 0, 0, 0, 0]);
    const fullHeic = concatU8(heicHeader, new Uint8Array(5000).fill(0x55));
    let callCount = 0;
    const { dispatchMessage } = createBackgroundHarness({
      runtime: "firefox",
      mockFetch: async (_url, opts) => {
        callCount++;
        if (opts?.headers?.Range) {
          return makeMockResponse(fullHeic.subarray(0, 1024), {
            status: 206,
            headers: { "content-type": "image/heic", "content-range": `bytes 0-1023/${fullHeic.length}` },
          });
        }
        return makeMockResponse(fullHeic, {
          status: 200,
          headers: { "content-type": "image/heic", "content-length": String(fullHeic.length) },
        });
      },
    });
    const res = await dispatchMessage({ type: "FETCH_MEDIA", fileId: "heic123456789", mode: "thumb" });
    assert.equal(res.ok, true);
    assert.equal(res.kind, "heic-raw");
    assert.equal(res.byteLength, fullHeic.length);
    assert.equal(callCount, 2);
  }

  // 8. ABORT_MEDIA cancels an in-flight request cleanly
  {
    let abortedSignal = false;
    const { dispatchMessage } = createBackgroundHarness({
      runtime: "chromium",
      mockFetch: async (_url, opts) =>
        new Promise((_resolve, reject) => {
          opts.signal.addEventListener("abort", () => {
            abortedSignal = true;
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        }),
    });
    const pending = dispatchMessage({ type: "FETCH_MEDIA", fileId: "abt1234567890", mode: "thumb", requestId: "req-42" });
    const abortRes = await dispatchMessage({ type: "ABORT_MEDIA", requestIds: ["req-42"] });
    const res = await pending;
    assert.equal(abortRes.ok, true);
    assert.equal(abortedSignal, true);
    assert.equal(res.aborted, true);
  }

  // 9. fetchQuickOrThumb falls back from urls[0] to urls[1] on 503/network error
  {
    const seenUrls = [];
    const { dispatchMessage } = createBackgroundHarness({
      runtime: "chromium",
      mockFetch: async (url) => {
        seenUrls.push(url);
        if (url.includes("drive.usercontent.google.com")) {
          return makeMockResponse(new Uint8Array(0), { status: 503, headers: { "content-type": "text/plain" } });
        }
        return makeMockResponse(cr3, {
          status: 206,
          headers: { "content-type": "application/octet-stream", "content-range": `bytes 0-${cr3.length - 1}/42000000` },
        });
      },
    });
    const res = await dispatchMessage({ type: "FETCH_MEDIA", fileId: "fbk1234567890", mode: "thumb" });
    assert.equal(res.ok, true);
    assert.equal(seenUrls.length, 2);
    assert(seenUrls[1].includes("drive.google.com/uc"));
  }
});

// =========================================================================
// SUITE 5: lib/libheif.js RUNTIME VERSION & SMOKE TEST
// =========================================================================
console.log("\n=== Suite 5: lib/libheif.js Real Runtime Verification ===");

await test("lib/libheif.js initializes cleanly in pure JS, reports exact version, and handles invalid input safely", async () => {
  const code = fs.readFileSync(path.join(ROOT, "lib/libheif.js"), "utf8");
  const sandbox = {
    console,
    Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array, Float32Array, Float64Array,
    ArrayBuffer, DataView, Math, Date, Promise, Error, TypeError, RangeError,
    setTimeout, clearTimeout, TextDecoder, TextEncoder, performance,
    window: {},
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: "lib/libheif.js" });
  assert.equal(typeof sandbox.libheif, "function", "Expected global libheif factory function");
  const mod = sandbox.libheif();
  assert(mod && typeof mod.HeifDecoder === "function", "Missing HeifDecoder constructor");
  const ver = typeof mod.heif_get_version === "function" ? mod.heif_get_version() : "unknown";
  console.log(`        Detected embedded libheif C library version: ${ver}`);
  const decoder = new mod.HeifDecoder();
  const imgs = decoder.decode(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]));
  assert(Array.isArray(imgs) && imgs.length === 0, "Corrupt buffer should decode to empty array");
});

console.log(`\n=== SUMMARY: ${passed} passed, ${failed} failed ===`);
if (failed > 0) {
  process.exit(1);
}
