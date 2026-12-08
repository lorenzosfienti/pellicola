# Pellicola

MV3 video downloader for Chrome/Edge. Detects downloadable video/audio (MP4, HLS) on the current page and saves it as a single file — no companion app.

## Run
1. `chrome://extensions` → Developer mode → **Load unpacked** → this folder.
2. Open a page with a video, start playback, click the toolbar icon.

## Test
`npm test` (Node ≥ 20) — parser, IV derivation, AES-128 roundtrip, DRM/fMP4/BYTERANGE cases.

## Layout
- `src/background.js` — detection (webRequest), per-tab store, DNR header rules, job orchestration
- `src/offscreen.js` — HLS segment downloader, AES-128 decrypt, blob assembly
- `src/m3u8.js` — dependency-free HLS parser
- `src/popup.*` — UI

## Known limits (v0.1)
TS-based HLS is saved as `.ts` (plays in VLC/IINA; remux to MP4 in v0.2). No DASH download, no demuxed audio, no live, no DRM (by design), YouTube blocked (store policy). Everything is buffered in RAM.
