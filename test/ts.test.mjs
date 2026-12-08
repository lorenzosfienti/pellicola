// TS -> fMP4 (mux.js) -> FragmentMerger, on ffmpeg-generated HLS. Skips if ffmpeg is missing.
import { probeTs, assertSupported } from '../src/ts.js';
import { makeFixtures } from './e2e/fixtures.mjs';
import { hasFfmpeg, localInputs, mergeToFile, check } from './helpers.mjs';
import { createDecipheriv } from 'node:crypto';
import { readFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { setLang } from '../src/i18n.js';

setLang('it'); // assertions below match the Italian messages

if (!hasFfmpeg()) {
  console.log('ts: SKIP (ffmpeg/ffprobe non trovati)');
  process.exit(0);
}

const SECONDS = 20;
const FIX = resolve(import.meta.dirname, 'fixtures/out');
const OUT = join(FIX, 'merged');
mkdirSync(OUT, { recursive: true });
makeFixtures(FIX, SECONDS);

// 1. PMT probe.
{
  const seg = (dir) => localInputs(join(FIX, dir, 'index.m3u8'))[0].segments[0].data;
  assert.deepEqual(probeTs(seg('ts-bframes')).sort(), [0x0f, 0x1b]);
  assert.deepEqual(probeTs(seg('ts-hevc')).sort(), [0x0f, 0x24]);
  assert.equal(probeTs(new Uint8Array([0, 1, 2])), null);
  assert.throws(() => assertSupported(seg('ts-hevc')), /HEVC/);
  assert.throws(() => assertSupported(seg('ts-ac3')), /AC-3/);
  assert.doesNotThrow(() => assertSupported(seg('ts-bframes')));
  console.log('ok probe');
}

// 2. Muxed TS with B-frames.
{
  const file = join(OUT, 'ts-bframes.mp4');
  await mergeToFile(localInputs(join(FIX, 'ts-bframes/index.m3u8')), file);
  check('ts-bframes', file, SECONDS, undefined, { source: join(FIX, 'ts-bframes/index.m3u8') });
}

// 3. Demuxed TS: video TS + separate audio TS rendition (shared 90 kHz clock).
{
  const inputs = localInputs(join(FIX, 'ts-demuxed/index.m3u8'));
  assert.equal(inputs.length, 2);
  const file = join(OUT, 'ts-demuxed.mp4');
  await mergeToFile(inputs, file);
  check('ts-demuxed', file, SECONDS, undefined, { source: join(FIX, 'ts-demuxed/index.m3u8') });
  await mergeToFile(inputs, join(OUT, 'ts-demuxed-tight.mp4'), { maxQueueBytes: 1 });
  check('ts-demuxed (backpressure)', join(OUT, 'ts-demuxed-tight.mp4'), SECONDS, undefined, { source: join(FIX, 'ts-demuxed/index.m3u8') });
}

// 4. AES-128 TS (decrypted like offscreen.js does with WebCrypto).
{
  const [inp] = localInputs(join(FIX, 'ts-aes/index.m3u8'));
  const key = readFileSync(join(FIX, 'ts-aes/enc.key'));
  inp.segments = inp.segments.map((s, i) => {
    const iv = Buffer.alloc(16); iv.writeUInt32BE(i, 12);
    const d = createDecipheriv('aes-128-cbc', key, iv);
    return { ...s, data: new Uint8Array(Buffer.concat([d.update(s.data), d.final()])) };
  });
  const file = join(OUT, 'ts-aes.mp4');
  await mergeToFile([inp], file);
  check('ts-aes', file, SECONDS, undefined, { source: join(FIX, 'ts-aes/index.m3u8') });
}

// 5. Unsupported codecs are refused (not silently dropped).
for (const dir of ['ts-hevc', 'ts-ac3']) {
  await assert.rejects(mergeToFile(localInputs(join(FIX, dir, 'index.m3u8')), join(OUT, `${dir}.mp4`)), /Codec non supportato/);
  console.log(`ok ${dir} refused`);
}

// 6. Discontinuities (timestamps jump +500 s mid-stream): seamless output, TS and fMP4.
for (const dir of ['ts-disc', 'fmp4-disc']) {
  const inputs = localInputs(join(FIX, dir, 'index.m3u8'));
  assert.deepEqual([...new Set(inputs[0].segments.map((s) => s.domain))], [0, 1], `${dir}: domini`);
  const file = join(OUT, `${dir}.mp4`);
  await mergeToFile(inputs, file);
  check(dir, file, SECONDS, undefined, { source: join(FIX, dir, 'a.m3u8') });
}

// 7. Resolution change after a discontinuity: refused, not a broken file.
for (const dir of ['ts-disc-resize', 'fmp4-disc-resize']) {
  await assert.rejects(mergeToFile(localInputs(join(FIX, dir, 'index.m3u8')), join(OUT, `${dir}.mp4`)), /cambia a metà/);
  console.log(`ok ${dir} refused`);
}

console.log('ts: all tests passed');
