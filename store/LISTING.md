# Chrome Web Store listing

Assets (1280×800 screenshots, 440×280 small promo, 1400×560 marquee, 128 px icon) are in this folder.
Regenerate: `node scripts/render-assets.mjs` (icons, promo) and `node scripts/screenshots.mjs` (needs ffmpeg + Chromium).

## Store listing — English (default)

**Name:** Pellicola — Video Downloader
**Short description** (from `_locales/en`, ≤ 132): Save the video you're watching as a single MP4, HLS and DASH streams included, audio merged. Free, open source, no account.
**Category:** Tools · **Language:** English

**Detailed description:**

Pellicola finds the videos on the page you're watching and saves them as one ordinary MP4 file.

• Works with streaming formats: HLS (.m3u8) and DASH (.mpd), plus plain MP4/WebM files.
• Choose the quality: every resolution the site offers is listed.
• Separate audio and video tracks are merged into a single file, in sync.
• Fast: segments download in parallel with adaptive concurrency and automatic retries.
• Light: data streams straight to disk, so memory use stays flat even for hours-long videos.
• Free and unlimited. No account, no ads, no tracking. Open source (MIT).

How to use: start playing the video, click the Pellicola icon, pick a quality, press Download.

Not supported, by design: DRM-protected content (Netflix, Disney+, etc.), live streams and YouTube. Download only content you have the right to save.

Source code and issues: https://github.com/lorenzosfienti/pellicola

## Scheda — Italiano

**Descrizione breve** (da `_locales/it`): Salva il video che stai guardando in un unico MP4, anche da stream HLS e DASH, con l'audio unito. Gratis, open source.

**Descrizione dettagliata:**

Pellicola trova i video della pagina che stai guardando e li salva in un normale file MP4.

• Funziona con i formati in streaming: HLS (.m3u8) e DASH (.mpd), oltre ai file MP4/WebM.
• Scegli la qualità: trovi tutte le risoluzioni offerte dal sito.
• Audio e video separati vengono uniti in un unico file, sincronizzati.
• Veloce: i segmenti si scaricano in parallelo, con concorrenza adattiva e nuovi tentativi automatici.
• Leggera: i dati vanno dritti su disco, la memoria resta piatta anche per video di ore.
• Gratis e senza limiti. Niente account, pubblicità o tracciamento. Open source (MIT).

Come si usa: avvia il video, clicca l'icona di Pellicola, scegli la qualità, premi Scarica.

Non supportati, per scelta: contenuti protetti da DRM (Netflix, Disney+, ecc.), dirette live e YouTube. Scarica solo contenuti che hai il diritto di salvare.

## Privacy practices

**Single purpose:** Detect video/audio media loaded by the current tab and save it to the user's computer as a single file.

**Permission justifications:**
- `webRequest` — observe the URLs and Content-Type of requests made by tabs to detect HLS/DASH manifests and media files. Read-only; nothing is blocked or modified.
- `declarativeNetRequestWithHostAccess` — while a download runs, add the page's Referer/Origin to the extension's own media requests so the site serves them as it does to its player. Session rules, removed when the job ends.
- `downloads` — save the finished file through Chrome's download manager.
- `offscreen` — run the download/assembly job in an offscreen document (service workers can't hold long jobs or create Blob URLs of disk files).
- `storage` — keep the per-tab list of detected media in session storage.
- `tabs` — read the tab title to name the downloaded file, and clear the list when a tab navigates or closes.
- Host permission `<all_urls>` — media can be served from any CDN; the extension must read manifests and segments from those hosts.

**Remote code:** No. All code is in the package (mux.js is vendored).

**Data usage:** No user data is collected or transmitted. (Tick none of the data categories; certify the three disclosures.)

**Privacy policy URL:** https://github.com/lorenzosfienti/pellicola/blob/main/PRIVACY.md
**Support / homepage:** https://github.com/lorenzosfienti/pellicola (issues)

## Distribution
Free · all regions · public.
