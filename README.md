# Pellicola

Free, unlimited MV3 video downloader for Chrome/Edge. Detects downloadable video/audio (MP4, HLS) on the current page and saves it as a single file — no companion app, no account.

## Scope
- **No DRM circumvention, ever.** Widevine/PlayReady/FairPlay/SAMPLE-AES content is detected and refused.
- **No YouTube** (`youtube.com`, `googlevideo.com`, `youtube-nocookie.com` are hard-blocked, per Chrome Web Store policy).
- Only download content you have the rights to. You are responsible for how you use this tool.

## Run
1. `chrome://extensions` → Developer mode → **Load unpacked** → this folder.
2. Open a page with a video, start playback, click the toolbar icon.

## Test
- `npm test` (Node ≥ 20) — HLS parser, IV derivation, AES-128, DRM/fMP4/BYTERANGE; fetch pool (ordering, retry, abort, bounded buffer, adaptive concurrency); fMP4 merger on ffmpeg-generated inputs (demuxed HLS, BYTERANGE, absolute `base_data_offset`, backpressure, DRM refusal), checked with `ffprobe` + full decode (skipped without ffmpeg).
- `npm run test:e2e` — real Chromium with the extension loaded (raw CDP, no Playwright): HLS fixtures generated with the `ffmpeg` CLI (TS + AES-128, fMP4 + BYTERANGE, fMP4 with separate audio rendition), output checked with `ffprobe`, OPFS cleanup verified. Needs `ffmpeg`/`ffprobe` and Chromium (`CHROMIUM=/path`, or the Playwright cache).

## Layout
- `src/background.js` — detection (webRequest), per-tab store, DNR header rules, job orchestration
- `src/offscreen.js` — HLS job: playlist, AES-128 decrypt, streaming write to OPFS, hand-off to `chrome.downloads`
- `src/fetch-pool.js` — ordered download pool: adaptive concurrency (6→12), bounded reorder buffer, retry with backoff, MB/s stats
- `src/opfs.js`, `src/opfs-writer.worker.js` — OPFS job files via `FileSystemSyncAccessHandle` in a worker
- `src/m3u8.js` — dependency-free HLS parser (variants, audio renditions)
- `src/mp4/` — ISO-BMFF box reader/writer and streaming fMP4 merger (video + audio → one MP4, track IDs remapped, timestamps rebased, `mfra` index)
- `src/popup.*` — UI

## Known limits (v0.3.0)
TS-based HLS is saved as `.ts` (plays in VLC/IINA; remux to MP4 coming); TS with a separate audio rendition isn't supported yet. fMP4 HLS (also with separate audio) is saved as a single MP4. No DASH download, no live, no DRM (by design), YouTube blocked (store policy). Segments stream to disk (OPFS): RAM stays bounded regardless of length.

## Contributing
Issues and PRs welcome. Runtime dependencies must be MIT/BSD/Apache-2.0; PRs adding DRM circumvention or lifting the YouTube block will be closed.

## License
[MIT](LICENSE)
