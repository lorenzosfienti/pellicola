import { parsePlaylist, ivFor } from './m3u8.js';
import { runPool, HttpError } from './fetch-pool.js';
import { OpfsFile, removeJobFile, sweepJobFiles } from './opfs.js';

const controllers = new Map();
const keyCache = new Map();
const blobUrls = new Map(); // jobId -> blob: URL of the finished OPFS file

// A fresh offscreen doc owns no blob URLs, so every OPFS leftover is garbage.
const swept = sweepJobFiles().catch(console.error);

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.to !== 'offscreen') return;
  if (msg.type === 'hls-start') runJob(msg.jobId, msg.url);
  if (msg.type === 'hls-cancel') controllers.get(msg.jobId)?.abort();
  if (msg.type === 'release') release(msg.jobId);
});

const emit = (m) => chrome.runtime.sendMessage({ to: 'background', ...m }).catch(() => {});
const toPopup = (m) => chrome.runtime.sendMessage({ to: 'popup', ...m }).catch(() => {});
const log = (jobId, s) => console.info(`[pellicola ${jobId.slice(0, 8)}] ${s}`);

async function fetchBytes(url, signal, range) {
  const headers = range ? { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` } : {};
  const res = await fetch(url, { signal, headers });
  if (!res.ok) throw new HttpError(res.status, url);
  return new Uint8Array(await res.arrayBuffer());
}

// Single fetches (playlists, keys, init) reuse the pool's retry/backoff.
async function fetchOne(url, signal, range) {
  let out;
  await runPool({ count: 1, signal, fetchItem: () => fetchBytes(url, signal, range), sink: async (d) => { out = d; } });
  return out;
}

async function loadPlaylist(url, signal) {
  return parsePlaylist(new TextDecoder().decode(await fetchOne(url, signal)), url);
}

function getKey(uri, signal) {
  if (!keyCache.has(uri)) {
    const p = fetchOne(uri, signal).then((raw) => crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['decrypt']));
    p.catch(() => keyCache.delete(uri));
    keyCache.set(uri, p);
  }
  return keyCache.get(uri);
}

async function release(jobId) {
  const url = blobUrls.get(jobId);
  if (url) URL.revokeObjectURL(url);
  blobUrls.delete(jobId);
  await removeJobFile(jobId);
}

async function runJob(jobId, url) {
  const ac = new AbortController();
  controllers.set(jobId, ac);
  const { signal } = ac;
  let out = null;
  try {
    await swept;
    let pl = await loadPlaylist(url, signal);
    if (pl.type === 'master') {
      const v = pl.variants[0];
      if (v.audioGroup && pl.renditions.some((r) => r.type === 'AUDIO' && r.groupId === v.audioGroup && r.uri)) {
        throw new Error('Audio in traccia separata: serve il mux (fase 2).');
      }
      pl = await loadPlaylist(v.uri, signal);
    }
    if (pl.drm) throw new Error('Contenuto protetto da DRM: non supportato.');
    if (!pl.endList) throw new Error('Stream live: registrazione non supportata.');
    if (!pl.segments.length) throw new Error('Playlist vuota.');

    out = new OpfsFile(jobId);
    await out.open();
    // fMP4 HLS (EXT-X-MAP) -> init + fragments = valid MP4. TS HLS -> concatenated .ts (mux in M3).
    if (pl.map) await out.write(await fetchOne(pl.map.uri, signal, pl.map.range));

    const total = pl.segments.length;
    const stats = await runPool({
      count: total,
      signal,
      log: (s) => log(jobId, s),
      fetchItem: async (i) => {
        const seg = pl.segments[i];
        const data = await fetchBytes(seg.uri, signal, seg.range);
        if (!seg.key) return data;
        const key = await getKey(seg.key.uri, signal);
        return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivFor(seg) }, key, data));
      },
      sink: (data) => out.write(data),
      onProgress: (done, _total, bytes) => toPopup({ type: 'progress', jobId, done, total, bytes }),
    });
    await out.close();
    log(jobId, `${(out.size / 1048576).toFixed(1)} MB in ${stats.seconds.toFixed(1)} s · ${stats.mbps.toFixed(2)} MB/s · concorrenza max ${stats.maxConcurrency}`);

    // OPFS Files have no MIME type (Chrome would rename .ts to .txt); slice() sets it and stays disk-backed.
    const file = await out.file();
    const blobUrl = URL.createObjectURL(file.slice(0, file.size, pl.map ? 'video/mp4' : 'video/mp2t'));
    blobUrls.set(jobId, blobUrl);
    emit({ type: 'job-done', jobId, blobUrl, ext: pl.map ? 'mp4' : 'ts' });
    toPopup({ type: 'done', jobId });
  } catch (e) {
    await out?.close().catch(() => {});
    await removeJobFile(jobId);
    const error = signal.aborted ? 'Annullato' : String(e.message || e);
    emit({ type: 'job-error', jobId, error });
    toPopup({ type: 'error', jobId, error });
  } finally {
    controllers.delete(jobId);
  }
}
