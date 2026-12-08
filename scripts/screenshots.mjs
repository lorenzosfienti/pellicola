// Store screenshots (1280×800, EN + IT) from the real extension: a mock video page loads real
// HLS/DASH/MP4 media from a throttled local server, the real popup is captured mid-download and
// composed into a browser mock with a caption. Needs ffmpeg (fixtures) and Chromium.
// Output: store/screenshot-{en,it}-{1,2,3}.png
import { launch } from '../test/e2e/cdp.mjs';
import { makeFixtures, makeDemoFixture } from '../test/e2e/fixtures.mjs';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdtemp } from 'node:fs/promises';
import { join, resolve, extname } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
const FIX = join(root, 'test/fixtures/out');
makeFixtures(FIX, 20);
makeDemoFixture(FIX);

const CAPTIONS = {
  en: [
    ['Finds the videos on the page', 'HLS, DASH and MP4, with every available quality.'],
    ['One click, one MP4', 'Pick a quality: separate audio and video are merged into a single file.'],
    ['Fast, and light on memory', 'Segments download in parallel and stream straight to disk.'],
  ],
  it: [
    ['Trova i video della pagina', 'HLS, DASH e MP4, con tutte le qualità disponibili.'],
    ['Un clic, un MP4', 'Scegli la qualità: audio e video separati diventano un unico file.'],
    ['Veloce e leggera sulla memoria', 'I segmenti si scaricano in parallelo e vanno dritti su disco.'],
  ],
};

const TYPES = { '.m3u8': 'application/vnd.apple.mpegurl', '.mpd': 'application/dash+xml', '.mp4': 'video/mp4', '.m4s': 'video/iso.segment', '.html': 'text/html' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Segments are slowed down so the progress bar can be captured mid-download.
const server = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  try {
    const file = path === '/demo.html' ? join(root, 'store/src/demo.html') : join(FIX, path);
    const body = await readFile(file);
    if (path.endsWith('.m4s')) await sleep(1500);
    res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream', 'content-length': body.length, 'access-control-allow-origin': '*' }).end(body);
  } catch { res.writeHead(404).end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const tmp = await mkdtemp(join(tmpdir(), 'pellicola-shots-'));

async function capture(page, width, height, scale, out) {
  await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
  await sleep(150);
  const { data } = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width, height, scale: 1 } });
  await writeFile(out, Buffer.from(data, 'base64'));
}

for (const lang of ['en', 'it']) {
  const browser = await launch({ extension: root, downloadPath: tmp, lang });
  const extId = await browser.extensionId('/src/background.js');
  const helper = await browser.open(`chrome-extension://${extId}/src/popup.html`);
  await sleep(500); // let the service worker register its webRequest listener
  const demo = await browser.open(`${base}/demo.html`);

  let tabId, items = [];
  for (let i = 0; i < 100 && items.length < 3; i++) {
    tabId ??= await helper.eval(async () => (await chrome.tabs.query({ title: 'Dolomites road trip — Day 3' }))[0]?.id);
    if (tabId) items = (await helper.eval((t) => chrome.runtime.sendMessage({ to: 'background', type: 'list', tabId: t }), tabId)).data;
    if (items.length < 3) { if (i % 25 === 24) await demo.eval(() => location.reload()); await sleep(150); }
  }
  if (items.length < 3) throw new Error(`rilevati ${items.length} media su 3: ${JSON.stringify(items.map((x) => [x.kind, x.label, x.url, x.error]))}`);

  const popup = await browser.open(`chrome-extension://${extId}/src/popup.html?tabId=${tabId}&lang=${lang}`);
  await popup.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 600, deviceScaleFactor: 2, mobile: false });
  await sleep(400);
  const popupHeight = () => popup.eval(() => document.body.getBoundingClientRect().height);
  const shot = async (n) => { const f = join(tmp, `popup-${lang}-${n}.png`); await capture(popup, 360, Math.ceil(await popupHeight()), 2, f); return f; };
  // Order the list like a player would surface it: HLS first.
  const hlsIndex = await popup.eval(() => [...document.querySelectorAll('li .meta')].findIndex((m) => m.textContent.startsWith('HLS')));
  for (let i = 0; i < 100 && (await popup.eval(() => document.querySelectorAll('li').length)) < 3; i++) await sleep(100); // top-level await in popup.js
  const shots = [await shot(1)];

  // Pick 720p on the HLS item and download it for real.
  await popup.eval((i) => { const li = document.querySelectorAll('li')[i]; const sel = li.querySelector('select'); sel.selectedIndex = 0; li.querySelector('button').click(); }, hlsIndex);
  for (let i = 0; i < 200; i++) {
    const pct = await popup.eval((i) => parseInt(document.querySelectorAll('li')[i].querySelector('.pct')?.textContent) || 0, hlsIndex);
    if (pct >= 40) break;
    await sleep(100);
  }
  shots.push(await shot(2));

  // Let HLS finish, start DASH (360p), capture with one done + one in progress.
  for (let i = 0; i < 600; i++) {
    if (await popup.eval((i) => !!document.querySelectorAll('li')[i].querySelector('.ok'), hlsIndex)) break;
    await sleep(100);
  }
  const dashIndex = await popup.eval(() => [...document.querySelectorAll('li .meta')].findIndex((m) => m.textContent.startsWith('DASH')));
  await popup.eval((i) => document.querySelectorAll('li')[i].querySelector('button').click(), dashIndex);
  for (let i = 0; i < 200; i++) {
    const pct = await popup.eval((i) => parseInt(document.querySelectorAll('li')[i].querySelector('.pct')?.textContent) || 0, dashIndex);
    if (pct >= 30) break;
    await sleep(100);
  }
  shots.push(await shot(3));

  // Compose 1280×800.
  const comp = await browser.open('about:blank');
  for (const [k, img] of shots.entries()) {
    const [h, s] = CAPTIONS[lang][k];
    const url = `${pathToFileURL(join(root, 'store/src/screenshot.html')).href}?h=${encodeURIComponent(h)}&s=${encodeURIComponent(s)}&img=${encodeURIComponent(pathToFileURL(img).href)}&page=${encodeURIComponent(`${base}/demo.html?static`)}`;
    await comp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await comp.send('Page.navigate', { url });
    await sleep(1200);
    const out = join(root, `store/screenshot-${lang}-${k + 1}.png`);
    await capture(comp, 1280, 800, 1, out);
    console.log(out);
  }
  await demo.close();
  browser.close();
}
server.close();
