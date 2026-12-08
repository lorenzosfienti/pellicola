import { runPool, HttpError } from '../src/fetch-pool.js';
import assert from 'node:assert/strict';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const chunk = (i, size = 1024) => new Uint8Array(size).fill(i % 256);

// 1. In-order delivery despite random completion order; respects max concurrency.
{
  let inflight = 0, peak = 0;
  const seen = [];
  const stats = await runPool({
    count: 50, min: 4, max: 4,
    fetchItem: async (i) => { inflight++; peak = Math.max(peak, inflight); await wait(Math.random() * 10); inflight--; return chunk(i); },
    sink: async (d, i) => { assert.equal(d[0], i % 256); seen.push(i); },
  });
  assert.deepEqual(seen, [...Array(50).keys()]);
  assert.ok(peak <= 4, `peak ${peak}`);
  assert.equal(stats.bytes, 50 * 1024);
}

// 2. Retry with backoff on 5xx / network errors; no retry on 404.
{
  const attempts = new Map();
  await runPool({
    count: 5, baseDelay: 1,
    fetchItem: async (i) => {
      const n = (attempts.get(i) ?? 0) + 1;
      attempts.set(i, n);
      if (i === 2 && n < 3) throw new HttpError(503, 'x');
      if (i === 3 && n < 2) throw new TypeError('network');
      return chunk(i);
    },
    sink: async () => {},
  });
  assert.equal(attempts.get(2), 3);
  assert.equal(attempts.get(3), 2);

  let calls = 0;
  await assert.rejects(runPool({
    count: 3, baseDelay: 1,
    fetchItem: async (i) => { if (i === 1) { calls++; throw new HttpError(404, 'x'); } return chunk(i); },
    sink: async () => {},
  }), /HTTP 404/);
  assert.equal(calls, 1);
}

// 3. Abort rejects promptly, also during backoff.
{
  const ac = new AbortController();
  const p = runPool({
    count: 100, signal: ac.signal, baseDelay: 10_000,
    fetchItem: async () => { throw new HttpError(500, 'x'); },
    sink: async () => {},
  });
  setTimeout(() => ac.abort(), 20);
  const t = Date.now();
  await assert.rejects(p);
  assert.ok(Date.now() - t < 1000);
}

// 4. Bounded reorder buffer: a stalled head segment caps bytes held in RAM.
{
  const size = 1 << 20, maxBuffered = 8 << 20;
  let launched = 0, release;
  const gate = new Promise((r) => { release = r; });
  const p = runPool({
    count: 200, min: 12, max: 12, maxBuffered,
    fetchItem: async (i) => { launched++; if (i === 0) await gate; return chunk(i, size); },
    sink: async () => {},
  });
  await wait(50);
  // Everything after #0 is complete but unemittable: launching must stop near the cap.
  assert.ok((launched - 1) * size <= maxBuffered + 12 * size, `launched ${launched}`);
  assert.ok(launched < 200);
  release();
  await p;
}

// 5. Slow sink applies backpressure (sink is awaited, buffer bounded).
{
  let peakBuffered = 0, pendingInSink = 0;
  const size = 1 << 20;
  let held = 0;
  await runPool({
    count: 60, min: 6, max: 6, maxBuffered: 4 << 20,
    fetchItem: async (i) => { held += size; peakBuffered = Math.max(peakBuffered, held); return chunk(i, size); },
    sink: async () => { pendingInSink++; await wait(2); pendingInSink--; held -= size; },
  });
  assert.ok(peakBuffered <= (4 + 6) * size, `peak ${peakBuffered / size} MB`);
}

// 6. Adaptive: fixed per-request latency => throughput grows with concurrency => climbs to max.
{
  const stats = await runPool({
    count: 400, min: 6, max: 12, sampleMs: 15,
    fetchItem: async (i) => { await wait(5); return chunk(i, 64 * 1024); },
    sink: async () => {},
  });
  assert.ok(stats.maxConcurrency > 6, `maxConcurrency ${stats.maxConcurrency}`);
  assert.ok(stats.mbps > 0);
}

// 7. Sink that transfers (detaches) the buffer, far more data than maxBuffered: must not stall.
{
  const stats = await runPool({
    count: 100, min: 6, max: 6, maxBuffered: 4 << 20,
    fetchItem: async (i) => chunk(i, 1 << 20),
    sink: async (d) => { structuredClone(d.buffer, { transfer: [d.buffer] }); assert.equal(d.byteLength, 0); },
  });
  assert.equal(stats.bytes, 100 << 20);
}

// 8. Empty job resolves.
assert.equal((await runPool({ count: 0, fetchItem: async () => chunk(0), sink: async () => {} })).bytes, 0);

console.log('fetch-pool: all tests passed');
