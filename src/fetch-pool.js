// Ordered, bounded, adaptive download pool. No deps, runs in browser and Node.
//
// Items are fetched concurrently but handed to `sink` strictly in index order.
// RAM is bounded: no new fetch starts while the reorder buffer holds >= maxBuffered
// bytes or the launch frontier is too far ahead of the emit frontier.
// Concurrency hill-climbs between min and max on measured throughput.

export class HttpError extends Error {
  constructor(status, url) {
    super(`HTTP ${status} su ${url}`);
    this.status = status;
  }
}

// 4xx (except 408/429) won't fix themselves by retrying.
const retryable = (e) => !(e instanceof HttpError) || e.status === 408 || e.status === 429 || e.status >= 500;

const abortError = (signal) => signal?.reason ?? new DOMException('Aborted', 'AbortError');

export function runPool({
  count,
  fetchItem,            // (index, signal) => Promise<Uint8Array>
  sink,                 // (data, index) => Promise<void>, called in order
  signal,
  min = 6,
  max = 12,
  maxBuffered = 64 * 1024 * 1024,
  retries = 4,
  baseDelay = 500,
  sampleMs = 2000,
  now = () => performance.now(),
  onProgress = () => {},
  log = () => {},
  limiter = null,        // optional shared { acquire(), release() }: global connection cap
}) {
  let conc = Math.min(min, max);
  let nextLaunch = 0, nextEmit = 0, inflight = 0, buffered = 0, bytes = 0;
  const ready = new Map();
  const t0 = now();

  // Throughput hill-climbing state.
  let sampleStart = t0, sampleBytes = 0, lastRate = 0, dir = +1, maxConcSeen = conc;

  const stats = () => {
    const seconds = (now() - t0) / 1000;
    return { bytes, seconds, mbps: seconds > 0 ? bytes / 1048576 / seconds : 0, concurrency: conc, maxConcurrency: maxConcSeen };
  };

  const adapt = (n) => {
    sampleBytes += n;
    const t = now();
    if (t - sampleStart < sampleMs) return;
    const rate = sampleBytes / ((t - sampleStart) / 1000);
    if (lastRate > 0) {
      if (rate < lastRate * 0.95) dir = -dir;       // got worse: turn around
      else if (rate < lastRate * 1.05) dir = 0;     // plateau: hold
      else if (dir === 0) dir = +1;                 // improving again: probe up
    }
    const prev = conc;
    conc = Math.max(min, Math.min(max, conc + dir));
    maxConcSeen = Math.max(maxConcSeen, conc);
    if (conc !== prev) log(`concurrency ${prev} → ${conc} (${(rate / 1048576).toFixed(1)} MB/s)`);
    lastRate = rate; sampleStart = t; sampleBytes = 0;
  };

  const sleep = (ms) => new Promise((resolve, reject) => {
    const id = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(id); reject(abortError(signal)); }, { once: true });
  });

  async function fetchWithRetry(i) {
    for (let attempt = 0; ; attempt++) {
      try {
        if (!limiter) return await fetchItem(i, signal);
        await limiter.acquire();
        try { return await fetchItem(i, signal); } finally { limiter.release(); }
      } catch (e) {
        if (signal?.aborted) throw abortError(signal);
        if (attempt >= retries || !retryable(e)) throw e;
        const delay = baseDelay * 2 ** attempt * (0.75 + Math.random() * 0.5);
        log(`retry ${attempt + 1}/${retries} segmento ${i}: ${e.message || e}`);
        await sleep(delay);
      }
    }
  }

  return new Promise((resolve, reject) => {
    let settled = false, draining = false;
    const fail = (e) => { if (!settled) { settled = true; ready.clear(); reject(e); } };
    if (signal?.aborted) return fail(abortError(signal));
    signal?.addEventListener('abort', () => fail(abortError(signal)), { once: true });

    const pump = () => {
      while (!settled && inflight < conc && nextLaunch < count
        && buffered < maxBuffered && nextLaunch - nextEmit < max * 4) {
        const i = nextLaunch++;
        inflight++;
        fetchWithRetry(i).then((data) => {
          inflight--;
          if (settled) return;
          ready.set(i, data);
          buffered += data.byteLength;
          bytes += data.byteLength;
          adapt(data.byteLength);
          drain();
          pump();
        }, fail);
      }
    };

    const drain = async () => {
      if (draining) return;
      draining = true;
      try {
        while (!settled && ready.has(nextEmit)) {
          const data = ready.get(nextEmit);
          ready.delete(nextEmit);
          const size = data.byteLength; // read before sink: it may transfer (detach) the buffer
          await sink(data, nextEmit);
          buffered -= size;
          nextEmit++;
          onProgress(nextEmit, count, bytes);
          pump();
        }
        if (!settled && nextEmit === count) { settled = true; resolve(stats()); }
      } catch (e) {
        fail(e);
      } finally {
        draining = false;
      }
    };

    if (count === 0) { settled = true; resolve(stats()); } else pump();
  });
}
