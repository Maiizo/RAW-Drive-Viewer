# Privacy Policy — RAW & HEIC Viewer for Google Drive

**Last updated:** December 29, 2026  
**Developer:** Eileen (`Maiizo`)  
**Contact:** ecynthia01@student.ciputra.ac.id · https://github.com/Maiizo/raw-heic-viewer-google-drive/issues

## Summary

**RAW & HEIC Viewer for Google Drive** processes all photos 100% locally inside your browser. It does **not** collect, transmit, sell, or share any personal data, photo content, filenames, or browsing history with the developer or any third party.

## What Data the Extension Accesses

To display previews of RAW and HEIC/HEIF photos inside Google Drive, the extension accesses:

1. **Google Drive photo bytes & metadata (EXIF/GPS):** When you browse a Google Drive folder or open a supported RAW/HEIC file, the extension requests byte ranges (or file bytes for HEIC) directly from Google's servers (`drive.google.com`, `drive.usercontent.google.com`, `*.googleusercontent.com`) using your existing browser session (`credentials: "include"`). All parsing, EXIF reading, histogram calculation, and HEIC decoding happen strictly in local browser memory.
2. **Local browser storage:**
   - `chrome.storage.local` / `localStorage`: Stores your UI preferences (inline thumbnails toggle, RAW-only navigation toggle, filmstrip open state) and local cache size/diagnostic status.
   - `IndexedDB` (`rawViewerDriveThumbCache` on `drive.google.com`): Stores downscaled thumbnail previews locally so folders reload quickly without re-downloading data.

## What We Do NOT Do

- **No external servers:** Your photos, EXIF data, GPS coordinates, filenames, and account details never leave your browser and are never sent to any developer or third-party server.
- **No OAuth tokens or credential collection:** The extension never asks for Google OAuth permissions or stores passwords/tokens.
- **No tracking, analytics, or advertising:** There are zero telemetry scripts, trackers, or ads.
- **No remote code:** All code—including the local HEIC decoder (`libheif-js@1.23.7`)—is bundled inside the extension package.

## Your Controls & Data Deletion

- **Clear cached thumbnails & diagnostics:** Click the extension icon in your browser toolbar and select **Clear cache** at any time to immediately delete all IndexedDB thumbnails and local diagnostic entries.
- **Pause inline thumbnails:** Toggle **Inline thumbnails** off in the toolbar popup or the corner control on Google Drive.
- **Remove all data:** Uninstalling the extension removes its local storage data; clearing site data for `drive.google.com` removes any remaining IndexedDB thumbnail cache.

## Permissions Used

- `storage`: Syncs your thumbnail toggle, cache stats, and recent error status between the toolbar popup and Google Drive tabs.
- `scripting`: Loads the bundled local `lib/libheif.js` decoder on demand only when viewing `.HEIC`/`.HEIF`/`.HIF` files.
- Host access (`drive.google.com`, `drive.usercontent.google.com`, `*.googleusercontent.com`): Injects the preview UI on Google Drive and fetches file ranges/redirects directly from Google Drive.

## Changes to This Policy

If future updates change how data is handled, this policy will be updated with a new effective date before releasing the update.

## Contact

For privacy questions or support, email **ecynthia01@student.ciputra.ac.id** or open an issue at https://github.com/Maiizo/raw-heic-viewer-google-drive/issues.
