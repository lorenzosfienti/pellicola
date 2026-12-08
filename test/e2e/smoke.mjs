// E2E smoke: real Chromium (raw CDP, no Playwright) + unpacked extension, local HLS fixtures, output checked with ffprobe.
// Run: npm run test:e2e
import { launch } from './cdp.mjs';
import { createServer } from 'node:http';
import { readFile, mkdtemp } from 'node:fs/promises';
import { join, resolve, extname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { makeFixtures } from './fixtures.mjs';
import { check, rawDelta, dashLocalInputs } from '../helpers.mjs';

const ROOT = resolve(import.meta.dirname, '../..');
const FIX = join(ROOT, 'test/fixtures/out');
const SECONDS = 20;
makeFixtures(FIX, SECONDS);

const TYPES = { '.mpd': 'application/dash+xml', '.m3u8': 'application/vnd.apple.mpegurl', '.ts': 'video/mp2t', '.mp4': 'video/mp4', '.m4s': 'video/iso.segment', '.html': 'text/html' };
// /signed/...: simulated signed URLs. Playlist lines get ?g=<generation>; the generation rotates
// every 6 segment requests and older tokens get 403 (like an expiring CDN signature).
const signed = { gen: 1, served: 0, rejected: 0 };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/signed/')) {
    const path = url.pathname.slice(7);
    if (path.endsWith('.m3u8')) {
      const text = (await readFile(join(FIX, path), 'utf8')).split('\n').map((l) => (l && !l.startsWith('#') ? `${l}?g=${signed.gen}` : l)).join('\n');
      return res.writeHead(200, { 'content-type': TYPES['.m3u8'] }).end(text);
    }
    if (+url.searchParams.get('g') < signed.gen) { signed.rejected++; return res.writeHead(403).end(); }
    if (++signed.served % 6 === 0) signed.gen++;
    url.pathname = path;
  }
  if (url.pathname === '/page.html') {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(`<title>${url.searchParams.get('t')}</title><script>fetch(${JSON.stringify(url.searchParams.get('src'))})</script>`);
  }
  try {
    let body = await readFile(join(FIX, decodeURIComponent(url.pathname)));
    let status = 200;
    const headers = { 'content-type': TYPES[extname(url.pathname)] ?? 'application/octet-stream', 'access-control-allow-origin': '*' };
    const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '');
    if (m) {
      const [s, e] = [+m[1], +m[2]];
      headers['content-range'] = `bytes ${s}-${e}/${body.length}`;
      body = body.subarray(s, e + 1);
      status = 206;
    }
    res.writeHead(status, headers).end(body);
  } catch { res.writeHead(404).end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const downloadPath = await mkdtemp(join(tmpdir(), 'pellicola-dl-'));
// EXTENSION_DIR: test an unpacked store build (npm run package) instead of the working tree.
const browser = await launch({ extension: process.env.EXTENSION_DIR || ROOT, downloadPath });
const extId = await browser.extensionId('/src/background.js');
const ext = await browser.open(`chrome-extension://${extId}/src/popup.html`);

/** Opens the fixture page and waits until the extension detected its single media item. */
async function detect(fixture, manifest) {
  const page = await browser.open(`${base}/page.html?t=${fixture}&src=/${fixture}/${manifest}`);
  let tabId;
  for (let i = 0; i < 50 && !tabId; i++) {
    tabId = await ext.eval(async (title) => (await chrome.tabs.query({ title }))[0]?.id, fixture);
    if (!tabId) await new Promise((r) => setTimeout(r, 100));
  }

  // The page's fetch can beat the service worker's webRequest listener right after launch:
  // re-issue it (like a user restarting playback) if nothing was detected.
  let items = [];
  for (let i = 0; i < 60 && !items.length; i++) {
    items = (await ext.eval((tabId) => chrome.runtime.sendMessage({ to: 'background', type: 'list', tabId }), tabId)).data;
    if (items.length) break;
    if (i % 20 === 19) await page.eval((src) => fetch(src), `/${fixture}/${manifest}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(items.length, 1, `${fixture}: media rilevato`);
  return { page, tabId, items };
}

const startJob = async (item, variantUri, tabId) => {
  const r = await ext.eval((item, variantUri, tabId) => chrome.runtime.sendMessage({ to: 'background', type: 'download', item, variantUri, tabId }), item, variantUri, tabId);
  assert.ok(r.ok, r.error);
  return r.data.jobId;
};
const getJob = async (tabId, jobId) => (await ext.eval((tabId) => chrome.runtime.sendMessage({ to: 'background', type: 'jobs', tabId }), tabId)).data.find((j) => j.jobId === jobId);

async function download(fixture, manifest = 'index.m3u8', variant) {
  const { page, tabId, items } = await detect(fixture, manifest);

  // The real popup must render the detected item (catches top-level init errors in popup.js).
  const pop = await browser.open(`chrome-extension://${extId}/src/popup.html?tabId=${tabId}`);
  let rendered = [];
  for (let i = 0; i < 50 && !rendered.length; i++) {
    rendered = await pop.eval(() => [...document.querySelectorAll('li .meta')].map((m) => m.textContent));
    if (!rendered.length) await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(rendered.length, 1, `${fixture}: popup renderizza il media`);
  assert.match(rendered[0], /^(HLS|DASH|video|audio)/, `${fixture}: descrizione popup`);
  await pop.close();

  const before = await ext.eval(async () => (await chrome.downloads.search({})).map((d) => d.id));
  const t0 = Date.now();
  const jobId = await startJob(items[0], variant, tabId);
  const jobState = async () => (await getJob(tabId, jobId))?.state;
  assert.equal(await jobState(), 'running', `${fixture}: job registrato come in corso`);

  const dl = await ext.eval((before) => new Promise((res) => {
    const check = async () => {
      const d = (await chrome.downloads.search({})).find((x) => !before.includes(x.id));
      if (d && d.state !== 'in_progress') return res(d);
      setTimeout(check, 100);
    };
    check();
  }), before);
  assert.equal(dl.state, 'complete', `${fixture}: download ${dl.state} ${dl.error ?? ''}`);
  assert.equal(await jobState(), 'done', `${fixture}: job completato`);
  // A popup opened after the fact (e.g. after switching tabs) must show the finished job.
  const reopened = await browser.open(`chrome-extension://${extId}/src/popup.html?tabId=${tabId}`);
  let ok = false;
  for (let i = 0; i < 50 && !ok; i++) { ok = await reopened.eval(() => !!document.querySelector('#list li .ok')); if (!ok) await new Promise((res) => setTimeout(res, 100)); }
  assert.ok(ok, `${fixture}: popup riaperto mostra il download completato`);
  await reopened.close();
  // From any other tab, the same job is listed under "downloads in other tabs".
  const elsewhere = await browser.open(`chrome-extension://${extId}/src/popup.html?tabId=-1`);
  let listed = false;
  for (let i = 0; i < 50 && !listed; i++) {
    listed = await elsewhere.eval((title) => [...document.querySelectorAll('#others li')].some((li) => li.querySelector('.title').textContent === title && li.querySelector('.ok')), fixture.replaceAll('/', ' ')); // file-name sanitizing
    if (!listed) await new Promise((res) => setTimeout(res, 100));
  }
  assert.ok(listed, `${fixture}: visibile tra i download delle altre schede`);
  await elsewhere.close();
  await page.close();
  return { file: dl.filename, ms: Date.now() - t0 };
}

for (const fixture of ['ts-aes', 'ts-demuxed', 'fmp4-byterange', 'fmp4-demuxed']) {
  const { file, ms } = await download(fixture);
  assert.equal(extname(file), '.mp4', `${fixture}: estensione`);
  check(`${fixture} (${ms} ms)`, file, SECONDS, undefined, { source: join(FIX, fixture, 'index.m3u8') });
}

// Expiring signed URLs: must reload the playlist and still produce a correct file.
{
  const { file, ms } = await download('signed/ts-demuxed', 'index.m3u8');
  assert.ok(signed.rejected > 0, 'nessun 403 simulato');
  check(`signed/ts-demuxed (${ms} ms, ${signed.rejected} × 403, ${signed.gen - 1} rotazioni)`, file, SECONDS, undefined, { source: join(FIX, 'ts-demuxed/index.m3u8') });
}

const height = (file) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=height', '-of', 'json', file])).streams[0].height;
for (const [fixture, variant, h] of [['dash-number', '1', 180], ['dash-timeline', null, 360], ['dash-sidx', null, 360], ['dash-periods', null, 360]]) {
  const { file, ms } = await download(fixture, 'index.mpd', variant ?? undefined);
  assert.equal(extname(file), '.mp4', `${fixture}: estensione`);
  const delta = rawDelta(await dashLocalInputs(join(FIX, fixture, 'index.mpd'), variant), join(FIX, 'merged'));
  check(`${fixture} (${ms} ms)`, file, SECONDS, undefined, { delta });
  assert.equal(height(file), h, `${fixture}: altezza`);
}

// The OPFS -> disk hand-off can fail (save rejected, disk full): the job must end as an error,
// never as a saved MP4, and the OPFS file must still be released.
{
  const { page, tabId, items } = await detect('ts-aes', 'index.m3u8');
  await ext.eval(() => { globalThis.rejectNext = (d) => { chrome.downloads.onCreated.removeListener(rejectNext); chrome.downloads.cancel(d.id); }; chrome.downloads.onCreated.addListener(rejectNext); });
  const pop = await browser.open(`chrome-extension://${extId}/src/popup.html?tabId=${tabId}`);
  for (let i = 0; i < 50 && !(await pop.eval(() => !!document.querySelector('#list li button'))); i++) await new Promise((r) => setTimeout(r, 100));
  await pop.eval(() => document.querySelector('#list li .row button').click());
  let job;
  for (let i = 0; i < 300; i++) {
    job = (await ext.eval((tabId) => chrome.runtime.sendMessage({ to: 'background', type: 'jobs', tabId }), tabId)).data[0];
    if (job && !['running', 'saving'].includes(job.state)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(job?.state, 'error', `salvataggio rifiutato: stato ${job?.state}`);
  assert.match(job.error, /USER_CANCELED/, 'salvataggio rifiutato: motivo');
  // The open popup (live message) and a reopened one (stored state) both show the failure.
  for (const p of [pop, await browser.open(`chrome-extension://${extId}/src/popup.html?tabId=${tabId}`)]) {
    let shown = null;
    for (let i = 0; i < 50 && !shown; i++) {
      shown = await p.eval(() => { const li = document.querySelector('#list li'); return li.querySelector('.err') ? 'err' : li.querySelector('.ok') ? 'ok' : null; });
      if (!shown) await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(shown, 'err', 'salvataggio rifiutato: il popup non mostra "Completato"');
    await p.close();
  }
  await page.close();
  console.log('ok salvataggio rifiutato -> errore, non completato');
}

// OPFS must be empty once downloads completed and were released.
await new Promise((r) => setTimeout(r, 500));
const left = await ext.eval(async () => {
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('jobs', { create: true });
  const names = [];
  for await (const n of dir.keys()) names.push(n);
  return names;
});
assert.deepEqual(left, [], 'OPFS ripulito');
console.log('ok OPFS cleanup');

browser.close();
server.close();
console.log('e2e smoke: all tests passed');
