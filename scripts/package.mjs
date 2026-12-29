#!/usr/bin/env node
/**
 * Single-codebase release packager for Chrome, Microsoft Edge, and Firefox (MV3).
 * Uses a pure-Node ZIP writer with POSIX forward-slash entry paths so packages
 * validate cleanly on Edge Partner Center, Chrome Web Store, and Firefox AMO.
 *
 * Usage:
 *   node scripts/package.mjs
 *   FIREFOX_GECKO_ID="raw-heic-viewer-drive@maiizo.dev" node scripts/package.mjs
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST_DIR = path.join(ROOT, "dist");

const GECKO_ID =
  process.env.FIREFOX_GECKO_ID || "raw-heic-viewer-drive@maiizo.dev";
const GECKO_MIN_VERSION = process.env.FIREFOX_MIN_VERSION || "140.0";
const GECKO_ANDROID_MIN_VERSION = process.env.FIREFOX_ANDROID_MIN_VERSION || "142.0";

// Explicit runtime allowlist — never accidentally bundles docs/, tests/, scripts/, store-assets/, .git/, or dist/
const RUNTIME_FILES = [
  "background.js",
  "content.js",
  "styles.css",
  "popup.html",
  "popup.js",
  "popup.css",
  "icons/icon16.png",
  "icons/icon48.png",
  "icons/icon128.png",
  "lib/raw-parser.js",
  "lib/libheif.js",
  "lib/LICENSE",
];

// --- Minimal zero-dependency ZIP builder (STORE / DEFLATE, UTF-8, POSIX paths) ---

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((date.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const now = new Date();
  const { dosTime, dosDate } = dosDateTime(now);

  for (const entry of entries) {
    const posixName = entry.name.replace(/\\/g, "/");
    const nameBuf = Buffer.from(posixName, "utf8");
    const rawData = entry.data;
    const checksum = crc32(rawData);

    // PNGs are already compressed; store them if deflate doesn't shrink them
    const deflated = zlib.deflateRawSync(rawData, { level: 9 });
    const useDeflate = deflated.length < rawData.length;
    const payload = useDeflate ? deflated : rawData;
    const method = useDeflate ? 8 : 0;

    // Local file header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); // signature
    lfh.writeUInt16LE(20, 4);         // version needed (2.0)
    lfh.writeUInt16LE(0x0800, 6);     // UTF-8 filename flag
    lfh.writeUInt16LE(method, 8);     // compression method
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(checksum, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(rawData.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);         // extra len

    localParts.push(lfh, nameBuf, payload);

    // Central directory header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0); // signature
    cdh.writeUInt16LE(0x0314, 4);     // version made by (Unix, 2.0)
    cdh.writeUInt16LE(20, 6);         // version needed
    cdh.writeUInt16LE(0x0800, 8);     // UTF-8 flag
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(checksum, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(rawData.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);         // extra len
    cdh.writeUInt16LE(0, 32);         // comment len
    cdh.writeUInt16LE(0, 34);         // disk number
    cdh.writeUInt16LE(0, 36);         // internal attrs
    cdh.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attrs (regular file 0644)
    cdh.writeUInt32LE(offset, 42);    // local header offset

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const centralDirSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function buildFirefoxManifest(baseManifest) {
  const ff = structuredClone(baseManifest);
  ff.background = {
    scripts: ["lib/raw-parser.js", "background.js"],
  };
  ff.browser_specific_settings = {
    gecko: {
      id: GECKO_ID,
      strict_min_version: GECKO_MIN_VERSION,
      data_collection_permissions: {
        required: ["none"],
      },
    },
    gecko_android: {
      strict_min_version: GECKO_ANDROID_MIN_VERSION,
    },
  };
  return ff;
}

function main() {
  const manifestPath = path.join(ROOT, "manifest.json");
  const rawManifestText = fs.readFileSync(manifestPath, "utf8");
  const baseManifest = JSON.parse(rawManifestText);

  // Sanity-check manifest fields before packaging
  if (baseManifest.manifest_version !== 3) {
    throw new Error("Expected manifest_version === 3");
  }
  if ((baseManifest.description || "").length > 132) {
    throw new Error(
      `manifest.json description is ${baseManifest.description.length} chars (Chrome/Edge limit: 132)`
    );
  }
  if (baseManifest.update_url) {
    throw new Error("manifest.json must not contain update_url for Edge/Chrome stores");
  }

  // Load runtime files
  const sharedEntries = RUNTIME_FILES.map((rel) => {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing required runtime file: ${rel}`);
    }
    return { name: rel, data: fs.readFileSync(abs) };
  });

  fs.mkdirSync(DIST_DIR, { recursive: true });

  // 1. Chrome & Edge release zip (exact manifest.json as-is)
  const chromeEdgeZip = buildZipBuffer([
    { name: "manifest.json", data: Buffer.from(rawManifestText, "utf8") },
    ...sharedEntries,
  ]);
  const chromeEdgeOut = path.join(DIST_DIR, "chrome-edge.zip");
  fs.writeFileSync(chromeEdgeOut, chromeEdgeZip);

  // 2. Firefox AMO release zip (transformed MV3 manifest)
  const ffManifest = buildFirefoxManifest(baseManifest);
  const ffManifestBuf = Buffer.from(JSON.stringify(ffManifest, null, 2) + "\n", "utf8");
  const firefoxZip = buildZipBuffer([
    { name: "manifest.json", data: ffManifestBuf },
    ...sharedEntries,
  ]);
  const firefoxOut = path.join(DIST_DIR, "firefox.zip");
  fs.writeFileSync(firefoxOut, firefoxZip);

  for (const [label, outPath, buf] of [
    ["Chrome/Edge", chromeEdgeOut, chromeEdgeZip],
    ["Firefox MV3", firefoxOut, firefoxZip],
  ]) {
    const sha = crypto.createHash("sha256").update(buf).digest("hex");
    const kb = (buf.length / 1024).toFixed(1);
    console.log(
      `[OK] ${label.padEnd(11)} -> ${path.relative(ROOT, outPath)} (${kb} KB, ${sharedEntries.length + 1} files, sha256=${sha.slice(0, 16)}...)`
    );
  }
}

main();
