// Expired signed URLs (401/403/410 mid-download): reload the playlist/MPD once, remap segments,
// retry. Concurrent failures share one reload; a bounded number of reloads per input.

import { HttpError } from './fetch-pool.js';

const EXPIRED = new Set([401, 403, 410]);

/**
 * @param {object[]} segments   input segments (mutated in place on reload: uri/key/range)
 * @param {() => Promise<object[]>} reload  fresh segment list for the same input
 * @param {(seg) => Promise<Uint8Array>} fetchSeg
 * @returns {(idx) => Promise<Uint8Array>}
 */
export function withRefresh(segments, reload, fetchSeg, { maxReloads = 5, log = () => {} } = {}) {
  let generation = 0, pending = null;

  const refresh = (seenGeneration) => {
    if (generation !== seenGeneration) return Promise.resolve(); // someone already reloaded
    pending ??= (async () => {
      if (generation >= maxReloads) throw new Error('URL scaduti: troppi refresh della playlist.');
      const fresh = await reload();
      if (fresh.length !== segments.length) throw new Error('La playlist è cambiata durante il download.');
      fresh.forEach((f, i) => { Object.assign(segments[i], { uri: f.uri, key: f.key ?? segments[i].key, range: f.range ?? segments[i].range }); });
      generation++;
      log(`URL scaduti: playlist ricaricata (${generation}/${maxReloads})`);
    })().finally(() => { pending = null; });
    return pending;
  };

  return async (idx) => {
    const seen = generation;
    try {
      return await fetchSeg(segments[idx]);
    } catch (e) {
      if (!(e instanceof HttpError) || !EXPIRED.has(e.status)) throw e;
      await refresh(seen);
      return fetchSeg(segments[idx]);
    }
  };
}

/** Counting semaphore shared by every pool in the offscreen doc (global connection cap). */
export class Limiter {
  constructor(max) { this.max = max; this.active = 0; this.queue = []; }
  acquire() {
    if (this.active < this.max) { this.active++; return Promise.resolve(); }
    return new Promise((r) => this.queue.push(r));
  }
  release() {
    const next = this.queue.shift();
    if (next) next(); else this.active--;
  }
}
