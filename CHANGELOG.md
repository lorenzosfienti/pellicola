# Changelog

## [Unreleased]

## [0.9.3] - 2026-12-10
### Changed
- README: Pellicola is on the Chrome Web Store (0.9.1 approved); the store is now the main install path, and the GitHub zip is for beta builds that the store hasn't approved yet.

## [0.9.2] - 2026-12-08
### Fixed
- A failed final save was shown as a saved MP4. The job was marked "Done" as soon as the OPFS file was handed to `chrome.downloads`, before Chrome wrote it to disk: a rejected, cancelled or failed save (e.g. disk full) still read "Done ✓". Jobs now go through a "Saving file…" state and become done only when the download completes; an interrupted save is an error with Chrome's reason, and the OPFS file is still released.
- Tests: E2E case where the final save is rejected; checks the job state, the open popup and a reopened one.

## [0.9.1] - 2026-12-08
### Fixed
- No audio in QuickTime/Safari (AVFoundation) and VLC for HLS downloads with TS segments. mux.js writes `0xffffffff` as the `mdhd` duration; AVFoundation added it to the fragments (e.g. a 2h52m film read as 27.7 h, audio shifted by ~24.8 h). The merger now writes 0, as required for fragmented MP4. Affected every TS download since 0.3.0. VLC 3 played no audio either; ffmpeg and Chrome were unaffected.
- Tests: every output is checked for `mdhd` duration 0 (fails on the previous code).

## [0.9.0] - 2026-12-08
### Added
- Popup: "Downloads in other tabs" section with progress, Cancel and final state of downloads started elsewhere; click a title to switch to its tab.
### Fixed
- Reopening the popup (e.g. after switching tabs) showed a running download as not started, with no progress, inviting a duplicate download. Job state (progress, done, error) now lives in the background and the popup restores it.
- Job bookkeeping (file name, header rule to remove) was kept only in service-worker memory and was lost if Chrome restarted the worker mid-download; it is now in session storage.
- E2E: checks job state, the reopened popup and the other-tabs section.

## [0.8.1] - 2026-12-08
### Fixed
- Test/screenshot scripts: the CDP launcher now kills Chromium and deletes its temporary profile on any exit (error, Ctrl-C), not only on a clean `close()`. Failed runs used to leave headless browsers running and their profiles in the temp folder.

## [0.8.0] - 2026-12-08
### Added
- English UI (default) with Italian translation: `_locales/{en,it}` for name/description, `src/i18n.js` for popup and error messages (follows Chrome's UI language; `?lang=` override on extension pages).
- New icon (film strip + download arrow) and store assets in `store/`: 128 px icon, 440×280 and 1400×560 promo tiles, 1280×800 screenshots (EN/IT) captured from the real popup mid-download. `scripts/render-assets.mjs`, `scripts/screenshots.mjs`.
- `store/LISTING.md` (store texts EN/IT, permission justifications) and `PRIVACY.md`. `homepage_url` in the manifest.
- Popup: logo, percentage + MB under the progress bar, `?tabId=N` to render it for a given tab.
- E2E: the real popup is opened and must render each detected item.
### Changed
- Item descriptions (quality count, duration, separate audio) are built in the popup, so they follow its language.

## [0.7.0] - 2026-12-08
### Added
- `npm run test:long`: 2-hour HLS (TS, separate audio, ~0.9 GB) through the real extension in Chromium. Samples the offscreen JS heap and every Chromium process's RSS; asserts no growth between early and late download (heap < 64 MB, RSS < 200 MB) and a bounded working set (< 768 MB over baseline), plus duration, clean full decode and A/V sync. Measured: 918 MB at ~280 MB/s, heap 3→7 MB, RSS +610 MB over baseline, flat.
- `npm run package`: store-ready zip (manifest, icons, `src/`, LICENSE, THIRD_PARTY_LICENSES.md), checks manifest/package versions match. E2E can run against the unpacked zip (`EXTENSION_DIR`).

## [0.6.0] - 2026-12-08
### Added
- Expiring signed URLs: on 401/403/410 the playlist/MPD is reloaded once (shared by concurrent failures, max 5 per input), the same variant is re-selected (by bandwidth/resolution for HLS, Representation id for DASH) and segments are remapped.
- Global cap of 16 concurrent segment requests across all jobs (each pool still adapts within it).
- mux.js transmuxing runs in a module worker, off the offscreen document's main thread.
- E2E: HLS behind simulated expiring signatures (token rotates every 6 segments, old tokens get 403).
### Fixed
- Download pool could stall after `maxBuffered` (64 MB) when the sink transferred the segment buffer (its size was read after the transfer). Affected TS downloads over 64 MB in 0.2.x–0.3.x.
- E2E: detection race when the first page loads before the service worker's listener.

## [0.5.0] - 2026-12-08
### Added
- DASH download: dependency-free MPD parser (works in the service worker, no DOMParser). SegmentTemplate with `$Number$`/`$Time$`/`$RepresentationID$`/`$Bandwidth$` (+ `%0Nd`), SegmentTimeline (incl. `r=-1`), SegmentList, SegmentBase with `sidx` (also hierarchical), attribute inheritance, nested BaseURL, multi-period. Quality picker in the popup; audio by Role=main / first set. Live, WebM, xlink periods and ContentProtection refused.
- Timestamp discontinuities: HLS `EXT-X-DISCONTINUITY` and DASH period boundaries become seamless (each timeline domain starts where the previous one ended; A/V offset preserved inside each).
- Several init segments in one stream are accepted when codec-identical; codec/resolution changes mid-stream are refused (fMP4: sample descriptions compared; TS: mux.js init compared).
- `src/pipeline.js`: shared job plumbing used by the extension and the tests.
- Tests: MPD unit tests; DASH integration (5 addressing modes, quality choice, multi-period, DRM refusal) with A/V offset checked against each raw track; discontinuity tests (TS + fMP4, resolution change refusal); E2E DASH cases.

## [0.4.0] - 2026-12-08
### Added
- HLS TS → MP4: segments remuxed to fragmented MP4 with mux.js (Apache-2.0) and merged like fMP4. Every HLS download is now a single `.mp4`.
- HLS TS with a separate audio rendition (TS or packed AAC).
- PMT probe: TS with HEVC, AC-3/E-AC-3, MP3, MPEG-2 is refused with a readable error instead of silently losing a track.
- `npm run vendor`: esbuild bundles only mux.js's transmuxer into `src/vendor/mux.js` (no build step needed to load the extension). `THIRD_PARTY_LICENSES.md`.
- TS tests (B-frames, demuxed, AES-128, codec refusal); E2E covers TS + AES-128 and TS demuxed.
### Fixed
- A/V offset when a segment holds several fragments (mux.js writes the audio `moof` before the video one): the common time origin is now the earliest of all queued fragments, not only queue heads. Tests now compare the output's video–audio offset with the source's (±2 ms).

## [0.3.0] - 2026-12-08
### Added
- Streaming fMP4 merger (pure JS, no deps): video + separate audio rendition → one fragmented MP4. Single `moov` with remapped tracks (video=1, audio=2) and `mvex`/`trex`, `moof`/`mdat` interleaved by decode time, `tfdt` rebased to a common origin, `trun` data offsets recomputed (also from absolute `base_data_offset`), `edts` rescaled, `mfra` seek index, durations patched in place.
- HLS fMP4 with separate audio (`EXT-X-MEDIA TYPE=AUDIO`) is now downloadable: DEFAULT rendition of the chosen variant's group.
- DRM check on init segments (`encv`/`enca`/`sinf`/`tenc`/`pssh`) and fragments (`senc`/`saiz`/`saio`).
- Merger tests on ffmpeg-generated inputs; E2E case for demuxed fMP4 HLS; decode-error and A/V start checks.
### Changed
- All fMP4 HLS downloads go through the merger (strips `styp`/`sidx`/`emsg`, normalized timestamps).
- Init segment changing mid-playlist is refused explicitly.

## [0.2.1] - 2026-12-08
### Changed
- Open source under the MIT license: added LICENSE, scope/usage policy and contributing notes in README.

## [0.2.0] - 2026-12-08
### Added
- Adaptive download pool: concurrency 6→12 by throughput hill-climbing, in-order output with bounded reorder buffer (64 MB), retry with exponential backoff + jitter (no retry on 4xx except 408/429). Logs MB/s, total time, peak concurrency.
- Streaming write to OPFS via `FileSystemSyncAccessHandle` in a dedicated worker: RAM no longer grows with video length.
- OPFS cleanup: job file released when the download completes or fails, on cancel/error, and leftover sweep on offscreen start.
- Unit tests for the pool; E2E smoke test on real Chromium over raw CDP with ffmpeg-generated HLS fixtures, verified with ffprobe.
### Changed
- Free and unlimited: no Premium tier planned.
- Offscreen document stays alive until in-flight copies to Downloads finish (closing it revoked blob URLs).

## [0.1.0] - 2026-12-08
### Added
- MV3 extension: media detection via webRequest, per-tab store, toolbar badge.
- Direct MP4 download and HLS download (AES-128 decrypt) in offscreen document.
- Dependency-free m3u8 parser with tests.
- DRM detection (download disabled), YouTube blocklist.
### Changed
- Renamed from codename "Rullo" to "Pellicola".
