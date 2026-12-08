// E2E smoke: real Chromium (raw CDP, no Playwright) + unpacked extension, local HLS fixtures, output checked with ffprobe.
// Run: npm run test:e2e
import { launch } from './cdp.mjs';
import { createServer } from 'node:http';
import { readFile, mkdtemp } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { join, resolve, extname } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { makeFixtures } from './fixtures.mjs';

const ROOT = resolve(import.meta.dirname, '../..');
const FIX = join(ROOT, 'test/fixtures/out');
const SECONDS = 20;
makeFixtures(FIX, SECONDS);

const TYPES = { '.m3u8': 'application/vnd.apple.mpegurl', '.ts': 'video/mp2t', '.mp4': 'video/mp4', '.m4s': 'video/iso.segment', '.html': 'text/html' };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/page.html') {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(`<title>${url.searchParams.get('t')}</title><script>fetch(${JSON.stringify(url.searchParams.get('src'))})</script>`);
  }
  try {
    let body = await readFile(join(FIX, url.pathname));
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
const browser = await launch({ extension: ROOT, downloadPath });
const extId = await browser.extensionId('/src/background.js');
const ext = await browser.open(`chrome-extension://${extId}/src/popup.html`);

async function download(fixture) {
  const page = await browser.open(`${base}/page.html?t=${fixture}&src=/${fixture}/index.m3u8`);
  let tabId;
  for (let i = 0; i < 50 && !tabId; i++) {
    tabId = await ext.eval(async (title) => (await chrome.tabs.query({ title }))[0]?.id, fixture);
    if (!tabId) await new Promise((r) => setTimeout(r, 100));
  }

  let items = [];
  for (let i = 0; i < 50 && !items.length; i++) {
    items = (await ext.eval((tabId) => chrome.runtime.sendMessage({ to: 'background', type: 'list', tabId }), tabId)).data;
    if (!items.length) await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(items.length, 1, `${fixture}: media rilevato`);

  const before = await ext.eval(async () => (await chrome.downloads.search({})).map((d) => d.id));
  const t0 = Date.now();
  const r = await ext.eval((item) => chrome.runtime.sendMessage({ to: 'background', type: 'download', item }), items[0]);
  assert.ok(r.ok, r.error);

  const dl = await ext.eval((before) => new Promise((res) => {
    const check = async () => {
      const d = (await chrome.downloads.search({})).find((x) => !before.includes(x.id));
      if (d && d.state !== 'in_progress') return res(d);
      setTimeout(check, 100);
    };
    check();
  }), before);
  assert.equal(dl.state, 'complete', `${fixture}: download ${dl.state} ${dl.error ?? ''}`);
  await page.close();
  return { file: dl.filename, ms: Date.now() - t0 };
}

const probe = (file) => ({
  ...JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_name,start_time', '-of', 'json', file])),
  decodeErrors: spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-']).stderr.toString().trim(),
});

for (const [fixture, ext_] of [['ts-aes', '.ts'], ['fmp4-byterange', '.mp4'], ['fmp4-demuxed', '.mp4']]) {
  const { file, ms } = await download(fixture);
  assert.equal(extname(file), ext_);
  const p = probe(file);
  const codecs = p.streams.map((s) => s.codec_name).sort();
  assert.deepEqual(codecs, ['aac', 'h264'], `${fixture}: codec`);
  const dur = +p.format.duration;
  assert.ok(Math.abs(dur - SECONDS) <= 0.1, `${fixture}: durata ${dur}`);
  assert.equal(p.decodeErrors, '', `${fixture}: errori di decodifica`);
  const starts = p.streams.map((s) => +s.start_time);
  assert.ok(Math.max(...starts) - Math.min(...starts) < 0.05, `${fixture}: A/V start ${starts}`);
  console.log(`ok ${fixture}: ${codecs.join('+')} ${dur.toFixed(2)}s in ${ms} ms`);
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
