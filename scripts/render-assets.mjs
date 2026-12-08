// Render store/brand assets from store/src/*.svg|html with headless Chromium (transparent PNGs).
// Output: icons/{16,48,128}.png, store/icon-128.png, store/promo-small-440x280.png, store/marquee-1400x560.png, store/social-1600x900.png, store/social-1200x1200.png
import { launch } from '../test/e2e/cdp.mjs';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
const src = (f) => pathToFileURL(resolve(root, 'store/src', f)).href;
const svgPage = (file, size) => `${src('svg.html')}?f=${file}&s=${size}`;

const browser = await launch({ extension: root });
const page = await browser.open('about:blank');
await page.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });

async function render(url, width, height, out) {
  await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await page.send('Page.navigate', { url });
  await page.eval(() => new Promise((r) => (document.readyState === 'complete' ? r() : addEventListener('load', r))));
  await page.eval(() => Promise.all([...document.images].map((i) => i.decode())));
  await page.eval(() => document.fonts.ready.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))));
  const { data } = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width, height, scale: 1 } });
  writeFileSync(resolve(root, out), Buffer.from(data, 'base64'));
  console.log(`${out} ${width}×${height}`);
}

await render(svgPage('icon-16.svg', 16), 16, 16, 'icons/16.png');
await render(svgPage('icon.svg', 48), 48, 48, 'icons/48.png');
await render(svgPage('icon.svg', 128), 128, 128, 'icons/128.png');
await render(svgPage('icon.svg', 128), 128, 128, 'store/icon-128.png');
for (const [file, w, h, out] of [['promo.html', 440, 280, 'store/promo-small-440x280.png'], ['marquee.html', 1400, 560, 'store/marquee-1400x560.png'], ['social.html', 1600, 900, 'store/social-1600x900.png'], ['social-square.html', 1200, 1200, 'store/social-1200x1200.png']]) {
  await render(`${src(file)}?w=${w}&h=${h}`, w, h, out);
}
browser.close();
