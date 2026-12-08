# Changelog

## [Unreleased]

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
