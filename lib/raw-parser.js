/* Pure-JS local RAW preview & EXIF parser (CR3, CR2, NEF, ARW, RAF, ORF, RW2, DNG, PEF, SRW)
 * Zero dependencies, zero eval, MV3 CSP-compliant.
 */
(function (root) {
  "use strict";

  function readAscii(bytes, offset, length) {
    if (offset < 0 || offset + length > bytes.length) return "";
    let out = "";
    for (let i = 0; i < length; i++) {
      const c = bytes[offset + i];
      if (c === 0) break;
      out += String.fromCharCode(c);
    }
    return out.trim();
  }

  function readAsciiRaw(bytes, offset, length) {
    if (offset < 0 || offset + length > bytes.length) return "";
    let out = "";
    for (let i = 0; i < length; i++) {
      out += String.fromCharCode(bytes[offset + i]);
    }
    return out;
  }

  function isJpegStart(bytes, offset) {
    return (
      offset >= 0 &&
      offset + 3 < bytes.length &&
      bytes[offset] === 0xff &&
      bytes[offset + 1] === 0xd8 &&
      bytes[offset + 2] === 0xff
    );
  }

  function detectContainer(bytes) {
    if (bytes.length < 16) return { type: "unknown", signature: "too-short" };

    // Fujifilm RAF: "FUJIFILMCCD-RAW "
    if (readAsciiRaw(bytes, 0, 16) === "FUJIFILMCCD-RAW ") {
      return { type: "raf", signature: "FUJIFILMCCD-RAW" };
    }

    // ISO BMFF (CR3, HEIC, HEIF, AVIF)
    const boxType = readAsciiRaw(bytes, 4, 4);
    if (boxType === "ftyp") {
      const brand = readAsciiRaw(bytes, 8, 4);
      if (brand === "crx ") {
        return { type: "cr3", signature: `ftyp/${brand}` };
      }
      return { type: "isobmff", signature: `ftyp/${brand}` };
    }

    // TIFF-based RAWs (CR2, NEF, ARW, DNG, ORF, RW2, PEF, SRW)
    const b0 = bytes[0];
    const b1 = bytes[1];
    if ((b0 === 0x49 && b1 === 0x49) || (b0 === 0x4d && b1 === 0x4d)) {
      const le = b0 === 0x49;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const magic = view.getUint16(2, le);
      // 42 = standard TIFF (CR2/NEF/ARW/DNG/PEF/SRW), 0x4F52 = Olympus ORF, 0x0055 = Panasonic RW2
      if (magic === 42 || magic === 0x4f52 || magic === 0x524f || magic === 0x0055 || magic === 0x5500) {
        const sub = magic === 0x0055 || magic === 0x5500
          ? "RW2"
          : magic === 0x4f52 || magic === 0x524f
            ? "ORF"
            : readAsciiRaw(bytes, 8, 2) === "CR"
              ? "CR2"
              : "TIFF-RAW";
        return { type: "tiff", signature: `${le ? "II" : "MM"}/${sub}` };
      }
    }

    // Plain JPEG
    if (isJpegStart(bytes, 0)) {
      return { type: "jpeg", signature: "JPEG" };
    }

    return { type: "unknown", signature: `${boxType}/${readAsciiRaw(bytes, 8, 4)}` };
  }

  // --- Shared JPEG Utilities ---

  function findJpegInSlice(bytes, start, end) {
    const limit = Math.min(start + 64, end - 4);
    for (let i = start; i <= limit; i++) {
      if (isJpegStart(bytes, i)) {
        for (let j = end - 2; j > i + 16; j--) {
          if (bytes[j] === 0xff && bytes[j + 1] === 0xd9) {
            return bytes.subarray(i, j + 2);
          }
        }
      }
    }
    return null;
  }

  function scanLargestJpegFallback(bytes) {
    let best = null;
    const len = bytes.length;

    for (let i = 0; i < len - 4; i++) {
      if (bytes[i] !== 0xff || bytes[i + 1] !== 0xd8 || bytes[i + 2] !== 0xff) continue;

      let p = i + 2;
      let foundEnd = -1;

      while (p + 1 < len) {
        if (bytes[p] !== 0xff) break;
        while (p < len && bytes[p] === 0xff) p++;
        if (p >= len) break;

        const m = bytes[p++];
        if (m === 0xd9) {
          foundEnd = p;
          break;
        }
        if (m === 0x00 || (m >= 0xd0 && m <= 0xd8)) {
          continue;
        }
        if (p + 1 >= len) break;
        const segLen = (bytes[p] << 8) | bytes[p + 1];
        if (segLen < 2 || p + segLen > len) break;
        p += segLen;

        if (m === 0xda) {
          while (p + 1 < len) {
            if (bytes[p] === 0xff) {
              const next = bytes[p + 1];
              if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
                p += 2;
                continue;
              }
              if (next === 0xff) {
                p++;
                continue;
              }
              break;
            }
            p++;
          }
        }
      }

      if (foundEnd > i + 512) {
        const candidateLen = foundEnd - i;
        if (!best || candidateLen > best.length) {
          best = bytes.subarray(i, foundEnd);
        }
        i = foundEnd - 1;
      }
    }
    return best;
  }

  function countJpegSoi(bytes) {
    let count = 0;
    for (let i = 0; i < bytes.length - 3; i++) {
      if (bytes[i] === 0xff && bytes[i + 1] === 0xd8 && bytes[i + 2] === 0xff) {
        count++;
      }
    }
    return count;
  }

  // --- TIFF / EXIF Parser ---

  const TYPE_SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8 };

  function readTiffValue(bytes, view, tiffBase, le, type, count, valueFieldPos) {
    const unitSize = TYPE_SIZES[type] || 1;
    const byteCount = unitSize * count;
    const dataPos = byteCount <= 4
      ? valueFieldPos
      : tiffBase + view.getUint32(valueFieldPos, le);

    if (dataPos < tiffBase || dataPos + byteCount > bytes.length) return null;

    if (type === 2) {
      return readAscii(bytes, dataPos, count);
    }
    if (type === 3) {
      if (count === 1) return view.getUint16(dataPos, le);
      const arr = [];
      for (let i = 0; i < Math.min(count, 16); i++) arr.push(view.getUint16(dataPos + i * 2, le));
      return arr;
    }
    if (type === 4) {
      if (count === 1) return view.getUint32(dataPos, le);
      const arr = [];
      for (let i = 0; i < Math.min(count, 16); i++) arr.push(view.getUint32(dataPos + i * 4, le));
      return arr;
    }
    if (type === 5 || type === 10) {
      const signed = type === 10;
      const num = signed ? view.getInt32(dataPos, le) : view.getUint32(dataPos, le);
      const den = signed ? view.getInt32(dataPos + 4, le) : view.getUint32(dataPos + 4, le);
      return den ? { num, den, value: num / den } : null;
    }
    return null;
  }

  function formatExposure(rat) {
    if (!rat || !rat.value || rat.value <= 0) return null;
    if (rat.value >= 1) {
      return `${Number(rat.value.toFixed(1))}s`;
    }
    const recip = Math.round(1 / rat.value);
    return recip > 1 ? `1/${recip}s` : `${Number(rat.value.toFixed(2))}s`;
  }

  function formatExposureBias(rat) {
    if (!rat || typeof rat.value !== "number" || !Number.isFinite(rat.value)) return null;
    const rounded = Number(rat.value.toFixed(2));
    if (rounded === 0) return "0 EV";
    return `${rounded > 0 ? "+" : ""}${rounded} EV`;
  }

  const EXPOSURE_PROGRAMS = {
    1: "Manual",
    2: "Program AE",
    3: "Aperture Priority",
    4: "Shutter Priority",
    5: "Creative",
    6: "Action",
    7: "Portrait",
    8: "Landscape"
  };

  const METERING_MODES = {
    1: "Average",
    2: "Center-Weighted",
    3: "Spot",
    4: "Multi-Spot",
    5: "Evaluative",
    6: "Partial"
  };

  function formatFlash(val) {
    if (typeof val !== "number") return null;
    return (val & 1) === 1 ? "Fired" : "Did not fire";
  }

  function formatWhiteBalance(val) {
    if (val === 0) return "Auto";
    if (val === 1) return "Manual";
    return null;
  }

  function formatColorSpace(val) {
    if (val === 1) return "sRGB";
    if (val === 0xffff) return "Uncalibrated";
    return null;
  }

  function readRationalArray(bytes, view, tiffBase, le, count, valueFieldPos) {
    const dataPos = tiffBase + view.getUint32(valueFieldPos, le);
    if (dataPos < tiffBase || dataPos + count * 8 > bytes.length) return null;
    const vals = [];
    for (let i = 0; i < Math.min(count, 3); i++) {
      const num = view.getUint32(dataPos + i * 8, le);
      const den = view.getUint32(dataPos + i * 8 + 4, le);
      vals.push(den ? num / den : 0);
    }
    return vals;
  }

  function parseGpsIfd(bytes, view, tiffBase, le, relOffset, end) {
    const absPos = tiffBase + relOffset;
    if (!relOffset || absPos + 2 > end) return null;
    const count = view.getUint16(absPos, le);
    if (count === 0 || count > 64) return null;

    let latRef = "", lonRef = "";
    let lat = null, lon = null;

    for (let i = 0; i < count; i++) {
      const p = absPos + 2 + i * 12;
      if (p + 12 > end) break;
      const tag = view.getUint16(p, le);
      const type = view.getUint16(p + 2, le);
      const cnt = view.getUint32(p + 4, le);
      const vp = p + 8;

      if (tag === 0x0001) latRef = readTiffValue(bytes, view, tiffBase, le, type, cnt, vp) || "";
      else if (tag === 0x0003) lonRef = readTiffValue(bytes, view, tiffBase, le, type, cnt, vp) || "";
      else if (tag === 0x0002 && type === 5 && cnt === 3) lat = readRationalArray(bytes, view, tiffBase, le, 3, vp);
      else if (tag === 0x0004 && type === 5 && cnt === 3) lon = readRationalArray(bytes, view, tiffBase, le, 3, vp);
    }

    if (lat && lon && lat.length === 3 && lon.length === 3) {
      let latDeg = lat[0] + lat[1] / 60 + lat[2] / 3600;
      let lonDeg = lon[0] + lon[1] / 60 + lon[2] / 3600;
      if (latRef.toUpperCase() === "S") latDeg = -latDeg;
      if (lonRef.toUpperCase() === "W") lonDeg = -lonDeg;
      if (Number.isFinite(latDeg) && Number.isFinite(lonDeg) && (latDeg !== 0 || lonDeg !== 0)) {
        return `${latDeg.toFixed(5)}, ${lonDeg.toFixed(5)}`;
      }
    }
    return null;
  }

  function parseTiffStructure(bytes, tiffBase, maxEnd) {
    const end = Math.min(bytes.length, maxEnd || bytes.length);
    if (tiffBase + 8 > end) return { exif: {}, jpegs: [] };

    const b0 = bytes[tiffBase];
    const b1 = bytes[tiffBase + 1];
    if (!((b0 === 0x49 && b1 === 0x49) || (b0 === 0x4d && b1 === 0x4d))) {
      return { exif: {}, jpegs: [] };
    }

    const le = b0 === 0x49;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const magic = view.getUint16(tiffBase + 2, le);
    const isRw2 = magic === 0x0055 || magic === 0x5500;
    const firstIfdRel = isRw2 ? view.getUint32(tiffBase + 4, le) : view.getUint32(tiffBase + 4, le);

    const exif = {};
    const jpegs = [];
    const visited = new Set();

    function addJpegCandidate(absOffset, length) {
      if (!absOffset || !length || length < 512) return;
      if (absOffset < 0 || absOffset + length > end) return;
      if (!isJpegStart(bytes, absOffset)) return;
      jpegs.push(bytes.subarray(absOffset, absOffset + length));
    }

    function parseIfd(relOffset, depth) {
      if (!relOffset || depth > 5) return;
      const absPos = tiffBase + relOffset;
      if (visited.has(absPos) || absPos + 2 > end) return;
      visited.add(absPos);

      const entryCount = view.getUint16(absPos, le);
      if (entryCount === 0 || entryCount > 256) return;

      let jpegOffset = 0;
      let jpegLength = 0;
      let stripOffset = 0;
      let stripLength = 0;
      let compression = 0;

      for (let i = 0; i < entryCount; i++) {
        const entryPos = absPos + 2 + i * 12;
        if (entryPos + 12 > end) break;

        const tag = view.getUint16(entryPos, le);
        const type = view.getUint16(entryPos + 2, le);
        const count = view.getUint32(entryPos + 4, le);
        const valPos = entryPos + 8;

        // Panasonic RW2 JpgFromRaw (tag 0x002E, undefined bytes)
        if (tag === 0x002e && count > 1024) {
          const rel = view.getUint32(valPos, le);
          addJpegCandidate(tiffBase + rel, count);
          continue;
        }

        if (tag === 0x0103) {
          const v = readTiffValue(bytes, view, tiffBase, le, type, count, valPos);
          if (typeof v === "number") compression = v;
        } else if (tag === 0x0111) {
          const v = readTiffValue(bytes, view, tiffBase, le, type, 1, valPos);
          if (typeof v === "number") stripOffset = v;
        } else if (tag === 0x0117) {
          const v = readTiffValue(bytes, view, tiffBase, le, type, 1, valPos);
          if (typeof v === "number") stripLength = v;
        } else if (tag === 0x0201) {
          const v = readTiffValue(bytes, view, tiffBase, le, type, 1, valPos);
          if (typeof v === "number") jpegOffset = v;
        } else if (tag === 0x0202) {
          const v = readTiffValue(bytes, view, tiffBase, le, type, 1, valPos);
          if (typeof v === "number") jpegLength = v;
        } else if (tag === 0x014a) {
          // SubIFDs
          const sub = readTiffValue(bytes, view, tiffBase, le, type, count, valPos);
          const list = Array.isArray(sub) ? sub : typeof sub === "number" ? [sub] : [];
          for (const subRel of list) parseIfd(subRel, depth + 1);
        } else if (tag === 0x8769) {
          // ExifIFD
          const exifRel = readTiffValue(bytes, view, tiffBase, le, type, 1, valPos);
          if (typeof exifRel === "number") parseIfd(exifRel, depth + 1);
        } else if (tag === 0x8825 && !exif.gps) {
          // GPS IFD
          const gpsRel = readTiffValue(bytes, view, tiffBase, le, type, 1, valPos);
          if (typeof gpsRel === "number") {
            exif.gps = parseGpsIfd(bytes, view, tiffBase, le, gpsRel, end) || undefined;
          }
        } else if (tag === 0x010f && !exif.make) {
          exif.make = readTiffValue(bytes, view, tiffBase, le, type, count, valPos) || undefined;
        } else if (tag === 0x0110 && !exif.model) {
          exif.model = readTiffValue(bytes, view, tiffBase, le, type, count, valPos) || undefined;
        } else if (tag === 0x0112 && !exif.orientation) {
          const v = readTiffValue(bytes, view, tiffBase, le, type, 1, valPos);
          if (typeof v === "number" && v >= 1 && v <= 8) exif.orientation = v;
        } else if (tag === 0x0131 && !exif.software) {
          exif.software = readTiffValue(bytes, view, tiffBase, le, type, count, valPos) || undefined;
        } else if (tag === 0x013b && !exif.artist) {
          exif.artist = readTiffValue(bytes, view, tiffBase, le, type, count, valPos) || undefined;
        } else if (tag === 0x8298 && !exif.copyright) {
          exif.copyright = readTiffValue(bytes, view, tiffBase, le, type, count, valPos) || undefined;
        } else if (tag === 0x829a && !exif.exposure) {
          const v = readTiffValue(bytes, view, tiffBase, le, type, 1, valPos);
          exif.exposure = formatExposure(v) || undefined;
        } else if (tag === 0x829d && !exif.aperture) {
          const v = readTiffValue(bytes, view, tiffBase, le, type, 1, valPos);
          if (v && v.value > 0) exif.aperture = `f/${Number(v.value.toFixed(1))}`;
        } else if (tag === 0x8822 && !exif.exposureProgram) {
          const v = readTiffValue(bytes, view, tiffBase, le, type, 1, valPos);
          if (typeof v === "number" && EXPOSURE_PROGRAMS[v]) exif.exposureProgram = EXPOSURE_PROGRAMS[v];
        } else if (tag === 0x8827 && !exif.iso) {
          const v = readTiffValue(bytes, view, tiffBase, le, type, count, valPos);
          const isoNum = Array.isArray(v) ? v[0] : v;
          if (typeof isoNum === "number" && isoNum > 0) exif.iso = `ISO ${isoNum}`;
        } else if (tag === 0x9204 && !exif.exposureBias) {
          const v = readTiffValue(bytes, view, tiffBase, le, type, 1, valPos);
          exif.exposureBias = formatExposureBias(v) || undefined;
        } else if (tag === 0x9207 && !exif.meteringMode) {
          const v = readTiffValue(bytes, view, tiffBase, le, type, 1, valPos);
          if (typeof v === "number" && METERING_MODES[v]) exif.meteringMode = METERING_MODES[v];
        } else if (tag === 0x9209 && !exif.flash) {
          const v = readTiffValue(bytes, view, tiffBase, le, type, 1, valPos);
          exif.flash = formatFlash(v) || undefined;
        } else if (tag === 0x920a && !exif.focalLength) {
          const v = readTiffValue(bytes, view, tiffBase, le, type, 1, valPos);
          if (v && v.value > 0) exif.focalLength = `${Math.round(v.value)}mm`;
        } else if (tag === 0xa405 && !exif.focalLength35mm) {
          const v = readTiffValue(bytes, view, tiffBase, le, type, 1, valPos);
          if (typeof v === "number" && v > 0) exif.focalLength35mm = `${v}mm`;
        } else if (tag === 0xa001 && !exif.colorSpace) {
          const v = readTiffValue(bytes, view, tiffBase, le, type, 1, valPos);
          exif.colorSpace = formatColorSpace(v) || undefined;
        } else if (tag === 0xa403 && !exif.whiteBalance) {
          const v = readTiffValue(bytes, view, tiffBase, le, type, 1, valPos);
          exif.whiteBalance = formatWhiteBalance(v) || undefined;
        } else if (tag === 0xa434 && !exif.lens) {
          exif.lens = readTiffValue(bytes, view, tiffBase, le, type, count, valPos) || undefined;
        } else if (tag === 0x9003) {
          // Prefer DateTimeOriginal over ModifyDate
          const v = readTiffValue(bytes, view, tiffBase, le, type, count, valPos);
          if (v) exif.dateTime = v;
        } else if ((tag === 0x9004 || tag === 0x0132) && !exif.dateTime) {
          exif.dateTime = readTiffValue(bytes, view, tiffBase, le, type, count, valPos) || undefined;
        }
      }

      if (jpegOffset && jpegLength) {
        addJpegCandidate(tiffBase + jpegOffset, jpegLength);
      }
      if (stripOffset && stripLength && (compression === 6 || compression === 7 || isJpegStart(bytes, tiffBase + stripOffset))) {
        addJpegCandidate(tiffBase + stripOffset, stripLength);
      }

      // Follow next IFD pointer
      const nextPtrPos = absPos + 2 + entryCount * 12;
      if (nextPtrPos + 4 <= end) {
        const nextRel = view.getUint32(nextPtrPos, le);
        if (nextRel > 0 && nextRel < end - tiffBase) {
          parseIfd(nextRel, depth + 1);
        }
      }
    }

    parseIfd(firstIfdRel, 0);
    return { exif, jpegs };
  }

  function extractExifFromJpeg(jpegBytes) {
    if (!jpegBytes || jpegBytes.length < 16 || !isJpegStart(jpegBytes, 0)) return {};
    let p = 2;
    const limit = Math.min(jpegBytes.length, 131072);
    while (p + 4 < limit && jpegBytes[p] === 0xff) {
      while (p < limit && jpegBytes[p] === 0xff) p++;
      if (p >= limit) break;
      const m = jpegBytes[p++];
      if (m === 0xda || m === 0xd9) break;
      if (m === 0x00 || (m >= 0xd0 && m <= 0xd8)) continue;
      if (p + 2 > limit) break;
      const segLen = (jpegBytes[p] << 8) | jpegBytes[p + 1];
      if (segLen < 2 || p + segLen > jpegBytes.length) break;
      if (m === 0xe1 && readAsciiRaw(jpegBytes, p + 2, 6) === "Exif\0\0") {
        const parsed = parseTiffStructure(jpegBytes, p + 8, p + segLen);
        return parsed.exif;
      }
      p += segLen;
    }
    return {};
  }

  function mergeExif(a, b) {
    const out = {};
    const keys = [
      "make", "model", "lens", "focalLength", "focalLength35mm",
      "aperture", "exposure", "iso", "exposureBias", "exposureProgram",
      "meteringMode", "flash", "whiteBalance", "colorSpace",
      "dateTime", "software", "artist", "copyright", "gps", "orientation"
    ];
    for (const k of keys) {
      out[k] = (a && a[k]) || (b && b[k]) || undefined;
    }
    return out;
  }

  // --- Canon CR3 ISOBMFF Extractor ---

  function iterateIsoBoxes(bytes, start, end, callback) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = start;
    while (pos + 8 <= end) {
      let size = view.getUint32(pos, false);
      const type = readAsciiRaw(bytes, pos + 4, 4);
      let headerSize = 8;

      if (size === 1) {
        if (pos + 16 > end) break;
        const hi = view.getUint32(pos + 8, false);
        const lo = view.getUint32(pos + 12, false);
        size = hi * 4294967296 + lo;
        headerSize = 16;
      } else if (size === 0) {
        size = end - pos;
      }

      if (size < headerSize) break;
      const isTruncatedContainer = pos + size > end && (type === "moov" || type === "uuid");
      if (pos + size > end && !isTruncatedContainer) break;
      const boxEnd = Math.min(pos + size, end);
      callback({ type, start: pos, dataStart: pos + headerSize, end: boxEnd });
      if (isTruncatedContainer) break;
      pos += size;
    }
  }

  function extractStblMeta(bytes, stblStart, stblEnd) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let sampleSize = 0;
    let chunkOffset = 0;
    let codec = "";

    iterateIsoBoxes(bytes, stblStart, stblEnd, (box) => {
      if (box.type === "stsd" && box.dataStart + 16 <= box.end) {
        // FullBox: version/flags(4) + entry_count(4) + sample_entry_size(4) + format(4)
        codec = readAsciiRaw(bytes, box.dataStart + 12, 4);
      } else if (box.type === "stsz" && box.dataStart + 12 <= box.end) {
        const uniformSize = view.getUint32(box.dataStart + 4, false);
        const count = view.getUint32(box.dataStart + 8, false);
        if (uniformSize > 0) {
          sampleSize = uniformSize;
        } else if (count > 0 && box.dataStart + 16 <= box.end) {
          sampleSize = view.getUint32(box.dataStart + 12, false);
        }
      } else if (box.type === "stco" && box.dataStart + 12 <= box.end) {
        const count = view.getUint32(box.dataStart + 4, false);
        if (count > 0) {
          chunkOffset = view.getUint32(box.dataStart + 8, false);
        }
      } else if (box.type === "co64" && box.dataStart + 16 <= box.end) {
        const count = view.getUint32(box.dataStart + 4, false);
        if (count > 0) {
          const hi = view.getUint32(box.dataStart + 8, false);
          const lo = view.getUint32(box.dataStart + 12, false);
          chunkOffset = hi * 4294967296 + lo;
        }
      }
    });

    if (sampleSize > 1024 && chunkOffset > 0) {
      return { offset: chunkOffset, length: sampleSize, codec };
    }
    return null;
  }

  function extractJpegFromStbl(bytes, stblStart, stblEnd) {
    const meta = extractStblMeta(bytes, stblStart, stblEnd);
    if (
      meta &&
      meta.offset + meta.length <= bytes.length &&
      isJpegStart(bytes, meta.offset)
    ) {
      return bytes.subarray(meta.offset, meta.offset + meta.length);
    }
    return null;
  }

  function extractCr3Layout(bytes) {
    const embeddedJpegs = [];
    const trackRanges = [];
    const topBoxes = [];
    let exif = {};

    function walk(start, end, depth) {
      iterateIsoBoxes(bytes, start, end, (box) => {
        if (depth === 0) {
          topBoxes.push(`${box.type}:${box.end - box.start}`);
        }
        if (box.type === "moov" || box.type === "trak" || box.type === "mdia" || box.type === "minf") {
          walk(box.dataStart, box.end, depth + 1);
        } else if (box.type === "stbl") {
          const meta = extractStblMeta(bytes, box.dataStart, box.end);
          if (meta) {
            trackRanges.push(meta);
            if (meta.offset + meta.length <= bytes.length && isJpegStart(bytes, meta.offset)) {
              embeddedJpegs.push(bytes.subarray(meta.offset, meta.offset + meta.length));
            }
          }
        } else if (box.type === "uuid" && box.dataStart + 16 < box.end) {
          walk(box.dataStart + 16, box.end, depth + 1);
          if (box.dataStart + 24 < box.end) {
            walk(box.dataStart + 24, box.end, depth + 1);
          }
        } else if ((box.type === "PRVW" || box.type === "THMB") && box.dataStart + 16 < box.end) {
          const jpeg = findJpegInSlice(bytes, box.dataStart, box.end);
          if (jpeg && jpeg.length > 512) embeddedJpegs.push(jpeg);
        } else if (box.type === "CMT1" || box.type === "CMT2") {
          const parsed = parseTiffStructure(bytes, box.dataStart, box.end);
          exif = mergeExif(exif, parsed.exif);
        }
      });
    }

    walk(0, bytes.length, 0);

    let fullJpegRange = null;
    let track1Codec = "";
    for (const tr of trackRanges) {
      if (tr.codec.toLowerCase() === "jpeg") {
        fullJpegRange = { offset: tr.offset, length: tr.length };
        track1Codec = tr.codec;
        break;
      }
    }
    if (!fullJpegRange && trackRanges.length > 0) {
      const first = trackRanges[0];
      track1Codec = first.codec;
      if (first.length < 18 * 1024 * 1024) {
        fullJpegRange = { offset: first.offset, length: first.length };
      }
    }

    embeddedJpegs.sort((a, b) => b.length - a.length);
    const quickPreview = embeddedJpegs[0] || scanLargestJpegFallback(bytes);
    const jpegExif = quickPreview ? extractExifFromJpeg(quickPreview) : {};
    const jpegHasOrientation = Boolean(jpegExif.orientation);
    if (quickPreview) {
      exif = mergeExif(exif, jpegExif);
    }

    const soiCount = quickPreview ? 1 : countJpegSoi(bytes);
    const hasMoov = topBoxes.some((b) => b.startsWith("moov:"));
    const hasMdat = topBoxes.some((b) => b.startsWith("mdat:"));
    const uuidCount = topBoxes.filter((b) => b.startsWith("uuid:")).length;
    // Canon HDR PQ CR3 files have moov + PRVW uuid (or mdat) with zero JPEG SOI markers (10-bit HEVC preview)
    const isHdrPq = !quickPreview && soiCount === 0 && hasMoov && (hasMdat || uuidCount >= 2 || bytes.length >= 768 * 1024);

    return {
      quickPreview,
      fullJpegRange,
      exif,
      jpegHasOrientation,
      isHdrPq,
      track1Codec,
      formatLabel: "CR3",
      topBoxes,
      soiCount
    };
  }

  function extractTiffRanges(bytes) {
    const end = bytes.length;
    if (end < 8) return { exif: {}, ranges: [] };
    const b0 = bytes[0];
    const b1 = bytes[1];
    if (!((b0 === 0x49 && b1 === 0x49) || (b0 === 0x4d && b1 === 0x4d))) {
      return { exif: {}, ranges: [] };
    }
    const le = b0 === 0x49;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const firstIfdRel = view.getUint32(4, le);
    const ranges = [];
    const visited = new Set();

    function walkIfd(rel, depth) {
      if (!rel || depth > 5 || visited.has(rel) || rel + 2 > end) return;
      visited.add(rel);
      const count = view.getUint16(rel, le);
      if (count === 0 || count > 256) return;

      let jOff = 0, jLen = 0, sOff = 0, sLen = 0, comp = 0;
      for (let i = 0; i < count; i++) {
        const p = rel + 2 + i * 12;
        if (p + 12 > end) break;
        const tag = view.getUint16(p, le);
        const type = view.getUint16(p + 2, le);
        const cnt = view.getUint32(p + 4, le);
        const vp = p + 8;

        if (tag === 0x002e && cnt > 1024) {
          ranges.push({ offset: view.getUint32(vp, le), length: cnt });
        } else if (tag === 0x0103) {
          const v = readTiffValue(bytes, view, 0, le, type, cnt, vp);
          if (typeof v === "number") comp = v;
        } else if (tag === 0x0111) {
          const v = readTiffValue(bytes, view, 0, le, type, 1, vp);
          if (typeof v === "number") sOff = v;
        } else if (tag === 0x0117) {
          const v = readTiffValue(bytes, view, 0, le, type, 1, vp);
          if (typeof v === "number") sLen = v;
        } else if (tag === 0x0201) {
          const v = readTiffValue(bytes, view, 0, le, type, 1, vp);
          if (typeof v === "number") jOff = v;
        } else if (tag === 0x0202) {
          const v = readTiffValue(bytes, view, 0, le, type, 1, vp);
          if (typeof v === "number") jLen = v;
        } else if (tag === 0x014a) {
          const sub = readTiffValue(bytes, view, 0, le, type, cnt, vp);
          const list = Array.isArray(sub) ? sub : typeof sub === "number" ? [sub] : [];
          for (const sr of list) walkIfd(sr, depth + 1);
        }
      }

      if (jOff > 0 && jLen > 1024) ranges.push({ offset: jOff, length: jLen });
      if (sOff > 0 && sLen > 1024 && (comp === 6 || comp === 7)) {
        ranges.push({ offset: sOff, length: sLen });
      }

      const nextPtr = rel + 2 + count * 12;
      if (nextPtr + 4 <= end) {
        const nextRel = view.getUint32(nextPtr, le);
        if (nextRel > 0 && nextRel < end) walkIfd(nextRel, depth + 1);
      }
    }

    walkIfd(firstIfdRel, 0);
    ranges.sort((a, b) => b.length - a.length);
    return ranges;
  }

  function inspectRawLayout(headBytes) {
    const detected = detectContainer(headBytes);
    if (detected.type === "cr3") {
      return { ...detected, ...extractCr3Layout(headBytes) };
    }
    if (detected.type === "raf") {
      let fullJpegRange = null;
      let quickPreview = null;
      if (headBytes.length >= 92) {
        const view = new DataView(headBytes.buffer, headBytes.byteOffset, headBytes.byteLength);
        const offset = view.getUint32(84, false);
        const length = view.getUint32(88, false);
        if (offset > 0 && length > 512) {
          fullJpegRange = { offset, length };
          if (offset + length <= headBytes.length && isJpegStart(headBytes, offset)) {
            quickPreview = headBytes.subarray(offset, offset + length);
          }
        }
      }
      if (!quickPreview) quickPreview = scanLargestJpegFallback(headBytes);
      return {
        ...detected,
        formatLabel: "RAF",
        quickPreview,
        fullJpegRange,
        exif: quickPreview ? extractExifFromJpeg(quickPreview) : {},
        topBoxes: []
      };
    }
    if (detected.type === "tiff") {
      const parsed = parseTiffStructure(headBytes, 0, headBytes.length);
      const ranges = extractTiffRanges(headBytes);
      parsed.jpegs.sort((a, b) => b.length - a.length);
      const quickPreview = parsed.jpegs[0] || scanLargestJpegFallback(headBytes);
      const jpegExif = quickPreview ? extractExifFromJpeg(quickPreview) : {};
      const exif = mergeExif(parsed.exif, jpegExif);
      const label = detected.signature.includes("/") ? detected.signature.split("/")[1] : "RAW";
      return {
        ...detected,
        formatLabel: label,
        quickPreview,
        fullJpegRange: ranges[0] || null,
        exif,
        jpegHasOrientation: Boolean(jpegExif.orientation),
        isHdrPq: false,
        topBoxes: []
      };
    }
    return {
      ...detected,
      formatLabel: detected.type === "isobmff" ? "HEIC" : detected.type.toUpperCase(),
      quickPreview: null,
      fullJpegRange: null,
      exif: {},
      topBoxes: []
    };
  }

  function extractCr3(bytes) {
    const candidates = [];
    const topBoxes = [];
    let exif = {};

    function walk(start, end, depth) {
      iterateIsoBoxes(bytes, start, end, (box) => {
        if (depth === 0) {
          topBoxes.push(`${box.type}:${box.end - box.start}`);
        }
        if (box.type === "moov" || box.type === "trak" || box.type === "mdia" || box.type === "minf") {
          walk(box.dataStart, box.end, depth + 1);
        } else if (box.type === "stbl") {
          const jpeg = extractJpegFromStbl(bytes, box.dataStart, box.end);
          if (jpeg) candidates.push(jpeg);
        } else if (box.type === "uuid" && box.dataStart + 16 < box.end) {
          walk(box.dataStart + 16, box.end, depth + 1);
          if (box.dataStart + 24 < box.end) {
            walk(box.dataStart + 24, box.end, depth + 1);
          }
        } else if ((box.type === "PRVW" || box.type === "THMB") && box.dataStart + 16 < box.end) {
          const jpeg = findJpegInSlice(bytes, box.dataStart, box.end);
          if (jpeg && jpeg.length > 512) candidates.push(jpeg);
        } else if (box.type === "CMT1" || box.type === "CMT2") {
          // Canon CR3 EXIF TIFF blocks inside moov/uuid
          const parsed = parseTiffStructure(bytes, box.dataStart, box.end);
          exif = mergeExif(exif, parsed.exif);
        }
      });
    }

    walk(0, bytes.length, 0);

    let jpeg = null;
    if (candidates.length > 0) {
      candidates.sort((a, b) => b.length - a.length);
      jpeg = candidates[0];
    } else {
      jpeg = scanLargestJpegFallback(bytes);
    }

    const jpegExif = jpeg ? extractExifFromJpeg(jpeg) : {};
    if (jpeg) {
      exif = mergeExif(exif, jpegExif);
    }

    const soiCount = jpeg ? 1 : countJpegSoi(bytes);
    return {
      jpeg,
      exif,
      jpegHasOrientation: Boolean(jpegExif.orientation),
      isHdrPq: !jpeg && soiCount === 0,
      formatLabel: "CR3",
      topBoxes,
      soiCount
    };
  }

  // --- Fujifilm RAF Extractor ---

  function extractRaf(bytes) {
    let jpeg = null;
    if (bytes.length >= 92) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const offset = view.getUint32(84, false);
      const length = view.getUint32(88, false);
      if (offset > 0 && length > 512 && offset + length <= bytes.length && isJpegStart(bytes, offset)) {
        jpeg = bytes.subarray(offset, offset + length);
      }
    }
    if (!jpeg) {
      jpeg = scanLargestJpegFallback(bytes);
    }
    const exif = jpeg ? extractExifFromJpeg(jpeg) : {};
    return {
      jpeg,
      exif,
      formatLabel: "RAF",
      topBoxes: [],
      soiCount: jpeg ? 1 : countJpegSoi(bytes)
    };
  }

  // --- TIFF-based RAW Extractor (CR2, NEF, ARW, DNG, ORF, RW2, PEF, SRW) ---

  function extractTiffRaw(bytes, signature) {
    const parsed = parseTiffStructure(bytes, 0, bytes.length);
    let jpeg = null;

    if (parsed.jpegs.length > 0) {
      parsed.jpegs.sort((a, b) => b.length - a.length);
      jpeg = parsed.jpegs[0];
    } else {
      jpeg = scanLargestJpegFallback(bytes);
    }

    const exif = mergeExif(parsed.exif, jpeg ? extractExifFromJpeg(jpeg) : {});
    const label = signature.includes("/") ? signature.split("/")[1] : "RAW";
    return {
      jpeg,
      exif,
      formatLabel: label,
      topBoxes: [],
      soiCount: jpeg ? 1 : countJpegSoi(bytes)
    };
  }

  // --- Unified Entry Point ---

  function parseRawPreview(bytes) {
    const detected = detectContainer(bytes);
    if (detected.type === "cr3") {
      return { ...extractCr3(bytes), ...detected };
    }
    if (detected.type === "raf") {
      return { ...extractRaf(bytes), ...detected };
    }
    if (detected.type === "tiff") {
      return { ...extractTiffRaw(bytes, detected.signature), ...detected };
    }
    if (detected.type === "jpeg") {
      return {
        ...detected,
        jpeg: bytes,
        exif: extractExifFromJpeg(bytes),
        formatLabel: "JPEG",
        topBoxes: [],
        soiCount: 1
      };
    }
    return {
      ...detected,
      jpeg: null,
      exif: {},
      formatLabel: detected.type === "isobmff" ? "HEIC" : "UNKNOWN",
      topBoxes: [],
      soiCount: 0
    };
  }

  root.RawParser = {
    detectContainer,
    inspectRawLayout,
    parseRawPreview,
    extractExifFromJpeg,
    scanLargestJpegFallback,
    isJpegStart
  };
})(typeof self !== "undefined" ? self : globalThis);
