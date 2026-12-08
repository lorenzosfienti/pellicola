// Memory-flatness test: 2 h HLS (TS, separate audio, ~0.9 GB) downloaded by the real extension.
// Samples the offscreen document's JS heap and the RSS of every Chromium process during the job.
// Pass: memory in the last stretch of the download is not meaningfully above the early stretch,
// output is complete (duration, codecs, clean decode, A/V offset = source).
// Run: npm run test:long   (LONG_SECONDS=600 for a quicker run)
import { launch } from './cdp.mjs';
import { makeLongFixture } from './fixtures.mjs';
import { check } from '../helpers.mjs';
import { createServer } from 'node:http';
import { readFile, mkdtemp, stat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join, resolve, extname } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const ROOT = resolve(import.meta.dirname, '../..');
const FIX = join(ROOT, 'test/fixtures/out');
const SECONDS = +(process.env.LONG_SECONDS || 7200);
const dir = makeLongFixture(FIX, SECONDS);
const rel = dir.slice(FIX.length + 1);

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/page.html') {
    return res.writeHead(200, { 'content-type': 'text/html' }).end(`<title>long</title><script>fetch('/${rel}/index.m3u8')</script>`);
  }
  try {
    const body = await readFile(join(FIX, decodeURIComponent(url.pathname)));
    res.writeHead(200, { 'content-type': url.pathname.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t' }).end(body);
  } catch { res.writeHead(404).end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const downloadPath = await mkdtemp(join(tmpdir(), 'pellicola-dl-'));
const browser = await launch({ extension: ROOT, downloadPath });
const extId = await browser.extensionId('/src/background.js');
const ext = await browser.open(`chrome-extension://${extId}/src/popup.html`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// RSS (MB) of the browser process and all its descendants (optionally per process).
function chromiumRssMb(detail = false) {
  const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss=']).toString().trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number));
  const tree = new Set([browser.pid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, ppid] of rows) if (tree.has(ppid) && !tree.has(pid)) { tree.add(pid); grew = true; }
  }
  const mine = rows.filter(([pid]) => tree.has(pid));
  if (detail) {
    const names = Object.fromEntries(execFileSync('ps', ['-A', '-o', 'pid=,command=']).toString().trim().split('\n').map((l) => { const m = /^\s*(\d+)\s+(.*)$/.exec(l); return [m[1], (/--type=([\w-]+)/.exec(m[2])?.[1] ?? 'browser') + (/--utility-sub-type=([\w.]+)/.exec(m[2]) ? `:${/--utility-sub-type=([\w.]+)/.exec(m[2])[1].split('.').pop()}` : '')]; }));
    return mine.map(([pid, , rss]) => `${names[pid]}=${(rss / 1024).toFixed(0)}`).join(' ');
  }
  return mine.reduce((n, [, , rss]) => n + rss, 0) / 1024;
}

const page = await browser.open(`${base}/page.html`);
let tabId, items = [];
for (let i = 0; i < 100 && !items.length; i++) {
  tabId ??= await ext.eval(async () => (await chrome.tabs.query({ title: 'long' }))[0]?.id);
  if (tabId) items = (await ext.eval((t) => chrome.runtime.sendMessage({ to: 'background', type: 'list', tabId: t }), tabId)).data;
  if (!items.length) { if (i % 20 === 19) await page.eval(() => location.reload()); await sleep(100); }
}
assert.equal(items.length, 1, 'media rilevato');

// Progress comes from the offscreen doc to the popup page (our `ext` tab listens like the popup).
await ext.eval(() => { window.__p = { done: 0, total: 1, bytes: 0 }; chrome.runtime.onMessage.addListener((m) => { if (m.to === 'popup' && m.type === 'progress') window.__p = m; }); });
const baselineRss = chromiumRssMb();
console.log(`baseline RSS ${baselineRss.toFixed(0)} MB: ${chromiumRssMb(true)}`);
const t0 = Date.now();
const r = await ext.eval((item, tabId) => chrome.runtime.sendMessage({ to: 'background', type: 'download', item, tabId }), items[0], tabId);
assert.ok(r.ok, r.error);
const offscreen = await browser.attach('/src/offscreen.html');

const samples = [];
let dl = null;
while (!dl) {
  const p = await ext.eval(() => window.__p);
  const { usedSize } = await offscreen.send('Runtime.getHeapUsage');
  if (samples.length === 15) console.log(`mid-download RSS: ${chromiumRssMb(true)}`);
  samples.push({ t: (Date.now() - t0) / 1000, progress: p.done / p.total, heapMb: usedSize / 1048576, rssMb: chromiumRssMb(), mb: p.bytes / 1048576 });
  dl = await ext.eval(async () => (await chrome.downloads.search({})).find((d) => d.state !== 'in_progress') ?? null);
  if (!dl) await sleep(50);
}
assert.equal(dl.state, 'complete', `download ${dl.state} ${dl.error ?? ''}`);
const seconds = (Date.now() - t0) / 1000;
const size = (await stat(dl.filename)).size / 1048576;
console.log(`download: ${size.toFixed(0)} MB in ${seconds.toFixed(1)} s (${(size / seconds).toFixed(1)} MB/s), ${samples.length} campioni`);

// Memory: compare the median of the 20–40 % window with the max of the 70–100 % window.
const win = (a, b) => samples.filter((s) => s.progress >= a && s.progress <= b);
const median = (xs) => { const v = [...xs].sort((x, y) => x - y); return v[v.length >> 1]; };
for (const [key, limit] of [['heapMb', 64], ['rssMb', 200]]) {
  const early = median(win(0.2, 0.4).map((s) => s[key])), lateMax = Math.max(...win(0.7, 1).map((s) => s[key]));
  const peak = Math.max(...samples.map((s) => s[key]));
  console.log(`${key}: early median ${early.toFixed(0)} MB, late max ${lateMax.toFixed(0)} MB, peak ${peak.toFixed(0)} MB (growth limit ${limit} MB)`);
  assert.ok(win(0.2, 0.4).length >= 3 && win(0.7, 1).length >= 3, 'campioni insufficienti');
  assert.ok(lateMax - early < limit, `${key} cresce: ${early.toFixed(0)} → ${lateMax.toFixed(0)} MB`);
}

// Absolute bound: the whole job's working set (pools, merger queues, remux workers, GC lag).
const peakOverBaseline = Math.max(...samples.map((s) => s.rssMb)) - baselineRss;
console.log(`RSS peak over baseline: ${peakOverBaseline.toFixed(0)} MB (limit 768 MB)`);
assert.ok(peakOverBaseline < 768, `working set troppo grande: +${peakOverBaseline.toFixed(0)} MB`);

assert.equal(extname(dl.filename), '.mp4');
check(`long ${SECONDS}s`, dl.filename, SECONDS, undefined, { source: join(dir, 'index.m3u8') });

browser.close();
server.close();
console.log('long: all tests passed');
