import { parsePlaylist, ivFor, pickAudio } from './m3u8.js';
import { FragmentMerger, loadInits, segmentSink } from './pipeline.js';
import { parseMpd, dashInputs } from './mpd.js';
import { withRefresh, Limiter } from './refresh.js';
import { WorkerRemuxer } from './remux-client.js';

// Global cap on concurrent segment requests across all jobs (each pool still adapts within it).
const limiter = new Limiter(16);
import { runPool, HttpError } from './fetch-pool.js';
import { OpfsFile, removeJobFile, sweepJobFiles } from './opfs.js';

const controllers = new Map();
const keyCache = new Map();
const blobUrls = new Map(); // jobId -> blob: URL of the finished OPFS file

// A fresh offscreen doc owns no blob URLs, so every OPFS leftover is garbage.
const swept = sweepJobFiles().catch(console.error);

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.to !== 'offscreen') return;
  if (msg.type === 'job-start') runJob(msg.jobId, msg.kind, msg.url, msg.variantUri);
  if (msg.type === 'job-cancel') {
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

/**
 * Media playlists to download. HLS: the chosen variant plus its audio rendition, if separate.
 * DASH: chosen video Representation + best audio, all periods (as timeline domains).
 */
async function resolveInputs(kind, url, variantUri, signal) {
  if (kind === 'dash') {
    const model = parseMpd(new TextDecoder().decode(await fetchOne(url, signal)), url);
    return Object.assign(await dashInputs(model, variantUri, (u, range) => fetchOne(u, signal, range)), { variantKey: variantUri });
  }
  const pl = await loadPlaylist(url, signal);
  if (pl.type !== 'master') return Object.assign([pl], { variantKey: null });
  // By URI first; on reload (signed URIs change) by the variant's bandwidth/resolution.
  const v = pl.variants.find((x) => x.uri === variantUri)
    ?? pl.variants.find((x) => variantUri?.bandwidth && x.bandwidth === variantUri.bandwidth && x.resolution === variantUri.resolution)
    ?? pl.variants[0];
  const audio = pickAudio(pl.renditions, v.audioGroup);
  const uris = [v.uri, ...(audio && audio.uri !== v.uri ? [audio.uri] : [])];
  const inputs = await Promise.all(uris.map((u) => loadPlaylist(u, signal)));
  return Object.assign(inputs, { variantKey: { bandwidth: v.bandwidth, resolution: v.resolution } });
}

function validate(pl) {
  if (pl.type === 'master') throw new Error('Master playlist annidata: non supportata.');
  if (pl.drm) throw new Error('Contenuto protetto da DRM: non supportato.');
  if (!pl.endList) throw new Error('Stream live: registrazione non supportata.');
  if (!pl.segments.length) throw new Error('Playlist vuota.');
}

async function fetchSegment(seg, signal) {
  const data = await fetchBytes(seg.uri, signal, seg.range);
  if (!seg.key) return data;
  const key = await getKey(seg.key.uri, signal);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivFor(seg) }, key, data));
}

async function runJob(jobId, kind, url, variantUri) {
  const ac = new AbortController();
  controllers.set(jobId, ac);
  const { signal } = ac;
  let out = null, merger = null, cleanup = () => {};
  try {
    await swept;
    const inputs = await resolveInputs(kind, url, variantUri, signal);
    inputs.forEach(validate);
    // Signed URLs may expire during long jobs: re-resolve the same variant and remap segments.
    const reload = async (i) => (await resolveInputs(kind, url, inputs.variantKey, signal))[i].segments;
    out = new OpfsFile(jobId);
    await out.open();

    const total = inputs.reduce((n, pl) => n + pl.segments.length, 0);
    const done = inputs.map(() => 0), bytes = inputs.map(() => 0);
    const progress = () => toPopup({ type: 'progress', jobId, done: done.reduce((a, b) => a + b), total, bytes: bytes.reduce((a, b) => a + b) });

    // fMP4 inputs: init from EXT-X-MAP (several allowed if codec-identical). TS: mux.js makes it.
    const inits = await loadInits(inputs, (m) => fetchOne(m.uri, signal, m.range));
    merger = new FragmentMerger(inits, (u8) => out.write(u8));
    const remuxers = [];
    cleanup = () => remuxers.forEach((r) => r.close());

    const t0 = performance.now();
    const stats = await Promise.all(inputs.map((pl, i) => runPool({
      count: pl.segments.length,
      signal,
      // Main (video) input gets most of the connections; audio segments are tiny.
      ...(i === 0 ? { min: 6, max: 12 } : { min: 2, max: 4 }),
      log: (s) => log(jobId, `[${i}] ${s}`),
      limiter,
      fetchItem: withRefresh(pl.segments, () => reload(i), (seg) => fetchSegment(seg, signal), { log: (s) => log(jobId, `[${i}] ${s}`) }),
      sink: segmentSink(merger, i, pl, () => { const r = new WorkerRemuxer(); remuxers.push(r); return r; }),
      onProgress: (n, _t, b) => { done[i] = n; bytes[i] = b; progress(); },
    }).then(async (st) => { await merger.end(i); return st; })));

    const { patches } = await merger.finish();
    for (const p of patches) await out.pwrite(p.bytes, p.at);
    await out.close();
    const seconds = (performance.now() - t0) / 1000;
    const mb = out.size / 1048576;
    log(jobId, `${mb.toFixed(1)} MB in ${seconds.toFixed(1)} s · ${(mb / seconds).toFixed(2)} MB/s · concorrenza max ${stats.map((s) => s.maxConcurrency).join('+')}`);

    // OPFS Files have no MIME type; slice() sets it and stays disk-backed.
    const file = await out.file();
    const blobUrl = URL.createObjectURL(file.slice(0, file.size, 'video/mp4'));
    blobUrls.set(jobId, blobUrl);
    emit({ type: 'job-done', jobId, blobUrl, ext: 'mp4' });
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
    cleanup();
    controllers.delete(jobId);
  }
}
