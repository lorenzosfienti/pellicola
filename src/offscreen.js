import { parsePlaylist, ivFor } from './m3u8.js';

const CONCURRENCY = 6;
const RETRIES = 3;
const controllers = new Map();
const keyCache = new Map();

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.to !== 'offscreen') return;
  if (msg.type === 'hls-start') runJob(msg.jobId, msg.url);
  if (msg.type === 'hls-cancel') controllers.get(msg.jobId)?.abort();
  if (msg.type === 'revoke') URL.revokeObjectURL(msg.blobUrl);
});

const emit = (m) => chrome.runtime.sendMessage({ to: 'background', ...m }).catch(() => {});
const progress = (jobId, done, total) => chrome.runtime.sendMessage({ to: 'popup', type: 'progress', jobId, done, total }).catch(() => {});

async function fetchBytes(url, signal, range) {
  let lastErr;
  for (let attempt = 0; attempt < RETRIES; attempt++) {
    try {
      const headers = range ? { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` } : {};
      const res = await fetch(url, { signal, headers });
      if (!res.ok) throw new Error(`HTTP ${res.status} su ${url}`);
      return new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      if (signal.aborted) throw e;
      lastErr = e;
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }
  throw lastErr;
}

async function loadPlaylist(url, signal) {
  const text = new TextDecoder().decode(await fetchBytes(url, signal));
  return parsePlaylist(text, url);
}

async function getKey(uri, signal) {
  if (!keyCache.has(uri)) {
    keyCache.set(uri, fetchBytes(uri, signal).then((raw) =>
      crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['decrypt'])));
  }
  return keyCache.get(uri);
}

async function runJob(jobId, url) {
  const ac = new AbortController();
  controllers.set(jobId, ac);
  const { signal } = ac;
  try {
    let pl = await loadPlaylist(url, signal);
    if (pl.type === 'master') {
      const v = pl.variants[0];
      if (v.audioGroup && pl.renditions.some((r) => r.type === 'AUDIO' && r.groupId === v.audioGroup && r.uri)) {
        throw new Error('Audio in traccia separata: serve il mux (fase 2).');
      }
      pl = await loadPlaylist(v.uri, signal);
    }
    if (pl.drm) throw new Error('Contenuto protetto da DRM: non supportato.');
    if (!pl.endList) throw new Error('Stream live: registrazione non supportata in v0.1.');
    if (!pl.segments.length) throw new Error('Playlist vuota.');

    const total = pl.segments.length;
    const parts = new Array(total);
    let next = 0, done = 0;

    const worker = async () => {
      while (next < total) {
        const i = next++;
        const seg = pl.segments[i];
        let data = await fetchBytes(seg.uri, signal, seg.range);
        if (seg.key) {
          const key = await getKey(seg.key.uri, signal);
          data = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivFor(seg) }, key, data));
        }
        parts[i] = data;
        progress(jobId, ++done, total);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, total) }, worker));

    // fMP4 HLS (EXT-X-MAP) -> init + fragments = valid MP4. TS HLS -> concatenated .ts.
    const head = pl.map ? [await fetchBytes(pl.map.uri, signal, pl.map.range)] : [];
    const ext = pl.map ? 'mp4' : 'ts';
    const blob = new Blob([...head, ...parts], { type: pl.map ? 'video/mp4' : 'video/mp2t' });
    emit({ type: 'job-done', jobId, blobUrl: URL.createObjectURL(blob), ext });
    chrome.runtime.sendMessage({ to: 'popup', type: 'done', jobId }).catch(() => {});
  } catch (e) {
    const error = signal.aborted ? 'Annullato' : String(e.message || e);
    emit({ type: 'job-error', jobId, error });
    chrome.runtime.sendMessage({ to: 'popup', type: 'error', jobId, error }).catch(() => {});
  } finally {
    controllers.delete(jobId);
  }
}
