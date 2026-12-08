import { parsePlaylist, ivFor, pickAudio, assertSingleMap } from './m3u8.js';
import { FragmentMerger } from './mp4/merge.js';
import { runPool, HttpError } from './fetch-pool.js';
import { OpfsFile, removeJobFile, sweepJobFiles } from './opfs.js';

const controllers = new Map();
const keyCache = new Map();
const blobUrls = new Map(); // jobId -> blob: URL of the finished OPFS file

// A fresh offscreen doc owns no blob URLs, so every OPFS leftover is garbage.
const swept = sweepJobFiles().catch(console.error);

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.to !== 'offscreen') return;
  if (msg.type === 'hls-start') runJob(msg.jobId, msg.url, msg.variantUri);
  if (msg.type === 'hls-cancel') {
    const ac = controllers.get(msg.jobId);
    if (ac) { ac.userCancelled = true; ac.abort(); }
  }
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

/** Media playlists to download: the chosen variant plus its audio rendition, if separate. */
async function resolveInputs(url, variantUri, signal) {
  const pl = await loadPlaylist(url, signal);
  if (pl.type !== 'master') return [pl];
  const v = pl.variants.find((x) => x.uri === variantUri) ?? pl.variants[0];
  const audio = pickAudio(pl.renditions, v.audioGroup);
  const uris = [v.uri, ...(audio && audio.uri !== v.uri ? [audio.uri] : [])];
  return Promise.all(uris.map((u) => loadPlaylist(u, signal)));
}

function validate(pl) {
  if (pl.type === 'master') throw new Error('Master playlist annidata: non supportata.');
  if (pl.drm) throw new Error('Contenuto protetto da DRM: non supportato.');
  if (!pl.endList) throw new Error('Stream live: registrazione non supportata.');
  if (!pl.segments.length) throw new Error('Playlist vuota.');
  assertSingleMap(pl);
}

async function fetchSegment(seg, signal) {
  const data = await fetchBytes(seg.uri, signal, seg.range);
  if (!seg.key) return data;
  const key = await getKey(seg.key.uri, signal);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivFor(seg) }, key, data));
}

async function runJob(jobId, url, variantUri) {
  const ac = new AbortController();
  controllers.set(jobId, ac);
  const { signal } = ac;
  let out = null, merger = null;
  try {
    await swept;
    const inputs = await resolveInputs(url, variantUri, signal);
    inputs.forEach(validate);
    const fmp4 = inputs.every((pl) => pl.map);
    if (!fmp4 && inputs.length > 1) throw new Error('HLS TS con audio separato: supporto in arrivo (M3).');

    out = new OpfsFile(jobId);
    await out.open();

    const total = inputs.reduce((n, pl) => n + pl.segments.length, 0);
    const done = inputs.map(() => 0), bytes = inputs.map(() => 0);
    const progress = () => toPopup({ type: 'progress', jobId, done: done.reduce((a, b) => a + b), total, bytes: bytes.reduce((a, b) => a + b) });

    let sinkFor;
    if (fmp4) {
      // fMP4 (one or more inputs) -> merged fragmented MP4: remapped tracks, rebased tfdt, mfra.
      const inits = await Promise.all(inputs.map((pl) => fetchOne(pl.map.uri, signal, pl.map.range)));
      merger = new FragmentMerger(inits, (u8) => out.write(u8));
      sinkFor = (i, pl) => (data, idx) => merger.push(i, data, pl.segments[idx].range?.offset ?? 0);
    } else {
      // Single TS input -> concatenated .ts (remux to MP4 in M3).
      sinkFor = () => (data) => out.write(data);
    }

    const t0 = performance.now();
    const stats = await Promise.all(inputs.map((pl, i) => runPool({
      count: pl.segments.length,
      signal,
      // Main (video) input gets most of the connections; audio segments are tiny.
      ...(i === 0 ? { min: 6, max: 12 } : { min: 2, max: 4 }),
      log: (s) => log(jobId, `[${i}] ${s}`),
      fetchItem: (idx) => fetchSegment(pl.segments[idx], signal),
      sink: sinkFor(i, pl),
      onProgress: (n, _t, b) => { done[i] = n; bytes[i] = b; progress(); },
    }).then(async (st) => { await merger?.end(i); return st; })));

    if (merger) {
      const { patches } = await merger.finish();
      for (const p of patches) await out.pwrite(p.bytes, p.at);
    }
    await out.close();
    const seconds = (performance.now() - t0) / 1000;
    const mb = out.size / 1048576;
    log(jobId, `${mb.toFixed(1)} MB in ${seconds.toFixed(1)} s · ${(mb / seconds).toFixed(2)} MB/s · concorrenza max ${stats.map((s) => s.maxConcurrency).join('+')}`);

    // OPFS Files have no MIME type (Chrome would rename .ts to .txt); slice() sets it and stays disk-backed.
    const file = await out.file();
    const blobUrl = URL.createObjectURL(file.slice(0, file.size, fmp4 ? 'video/mp4' : 'video/mp2t'));
    blobUrls.set(jobId, blobUrl);
    emit({ type: 'job-done', jobId, blobUrl, ext: fmp4 ? 'mp4' : 'ts' });
    toPopup({ type: 'done', jobId });
  } catch (e) {
    const error = ac.userCancelled ? 'Annullato' : String(e.message || e);
    ac.abort(); // stop the other input's pool
    merger?.abort(e);
    await out?.close().catch(() => {});
    await removeJobFile(jobId);
    emit({ type: 'job-error', jobId, error });
    toPopup({ type: 'error', jobId, error });
  } finally {
    controllers.delete(jobId);
  }
}
