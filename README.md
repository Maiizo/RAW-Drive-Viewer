# RAW & HEIC Viewer for Google Drive

A lightweight browser extension that previews camera RAW and Apple HEIC/HEIF photos directly inside Google Drive—completely locally in your browser, with zero OAuth sign-ins and no external servers.

## Features

- **Inline Grid & List Thumbnails:** Extracts embedded JPEG previews using fast HTTP `Range` probes (~128 KB) instead of downloading entire 30–60 MB RAW files, with persistent IndexedDB caching and viewport-priority loading.
- **Full Lightbox Viewer:** Open photos via double-click, pressing `Enter`, or stepping seamlessly from Google Drive's native viewer. Includes progressive full-resolution upgrade, `Fit` / `100%` / `200%` / scroll zoom, drag pan, 90° rotation, and a collapsible filmstrip.
- **EXIF Metadata & RGB Histogram:** Press `I` (or click Info) to view camera, lens, focal length, aperture, shutter speed, ISO, exposure bias, metering, flash, white balance, capture date, GPS coordinates, and a live RGB/luminance histogram.
- **Local JPG Export:** Convert and save any previewed RAW or HEIC photo as a standard `.jpg` locally (with active rotation applied), or download the original file.
- **Local Color Management:** Automatic EXIF orientation handling plus Display P3 → sRGB conversion and HDR → SDR tone mapping for HEIC/HEIF images.
- **Zero OAuth, 100% Private:** Uses your active Google Drive browser session directly. No tokens, no third-party servers, no analytics, and no ads.

## Supported Formats

- **Camera RAW:** `.CR3`, `.CR2`, `.NEF`, `.ARW`, `.RAF`, `.ORF`, `.RW2`, `.DNG`, `.PEF`, `.SRW`
- **HEIF / Apple Photos:** `.HEIC`, `.HEIF`, `.HIF` (decoded locally on demand via bundled `libheif-js@1.23.7`)

> Note: Canon `.CR3` files shot in **HDR PQ** mode store a 10-bit HEVC internal preview instead of a standard JPEG. The extension detects these immediately and displays a clear notice rather than downloading the full file.

## Building & Packaging (Single Codebase)

No build tools or external dependencies are required—plain Node.js (v18+) only.

```bash
# Build clean release packages for Microsoft Edge / Chrome and Firefox MV3
node scripts/package.mjs

# Run automated parser, manifest, runtime, and ZIP verification tests
node tests/verify-all.mjs
```

Outputs:
- `dist/chrome-edge.zip` — Microsoft Edge Add-ons & Chrome Web Store (MV3 Service Worker)
- `dist/firefox.zip` — Firefox Add-ons / AMO (MV3 Event Page + `browser_specific_settings.gecko`)

## Privacy

All image parsing, decoding, and thumbnail caching stay strictly on your device. Read the full [Privacy Policy](PRIVACY.md).

## Disclaimer

Google Drive™ is a trademark of Google LLC. This extension is an independent project by Eileen and is not affiliated with, endorsed by, or sponsored by Google LLC.

## License

Extension code is licensed under the [MIT License](LICENSE).  
Bundled `lib/libheif.js` (`libheif-js@1.23.7`) is licensed under [LGPL-3.0](lib/LICENSE).
