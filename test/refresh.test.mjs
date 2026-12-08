import { withRefresh, Limiter } from '../src/refresh.js';
import { runPool, HttpError } from '../src/fetch-pool.js';
import assert from 'node:assert/strict';
import { setLang } from '../src/i18n.js';

setLang('it'); // assertions below match the Italian messages

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Tokens expire mid-download: one shared reload, every segment still fetched once successfully.
{
  let gen = 1, reloads = 0, served = 0;
  const mk = (g) => Array.from({ length: 40 }, (_, i) => ({ uri: `seg${i}?g=${g}` }));
  const segments = mk(1);
  const fetchSeg = async (s) => {
    await wait(Math.random() * 3);
    const g = +s.uri.split('g=')[1];
    if (g < gen) throw new HttpError(403, s.uri);
    if (++served === 15) gen++; // token rotates after 15 segments
    return new Uint8Array([+s.uri.slice(3, s.uri.indexOf('?'))]);
  };
  const fetchItem = withRefresh(segments, async () => { reloads++; await wait(5); return mk(gen); }, fetchSeg);
  const got = [];
  await runPool({ count: 40, min: 8, max: 8, fetchItem, sink: async (d) => { got.push(d[0]); } });
  assert.deepEqual(got, [...Array(40).keys()]);
  assert.equal(reloads, 1, 'reload condiviso');
  assert.ok(segments.every((s) => s.uri.endsWith('g=2')));
}

// Other errors aren't treated as expiry; reload count is bounded.
{
  const segments = [{ uri: 'a' }];
  await assert.rejects(withRefresh(segments, async () => segments, async () => { throw new HttpError(404, 'a'); })(0), /404/);
  let n = 0;
  const f = withRefresh(segments, async () => { n++; return [{ uri: 'a' }]; }, async () => { throw new HttpError(403, 'a'); }, { maxReloads: 2 });
  await assert.rejects(f(0), /403/);
  await assert.rejects(f(0), /403/);
  await assert.rejects(f(0), /troppi refresh/);
  assert.equal(n, 2);
  await assert.rejects(withRefresh(segments, async () => [], async () => { throw new HttpError(403, 'a'); })(0), /cambiata/);
}

// Global limiter caps concurrency across pools.
{
  const limiter = new Limiter(5);
  let active = 0, peak = 0;
  const fetchItem = async () => { active++; peak = Math.max(peak, active); await wait(2); active--; return new Uint8Array(1); };
  await Promise.all([0, 1, 2].map(() => runPool({ count: 30, min: 6, max: 6, limiter, fetchItem, sink: async () => {} })));
  assert.equal(peak, 5);
  assert.equal(limiter.active, 0);
}

console.log('refresh: all tests passed');
