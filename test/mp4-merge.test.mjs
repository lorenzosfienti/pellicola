// FragmentMerger against real ffmpeg output, verified with ffprobe/ffmpeg. Skips if ffmpeg is missing.
import { FragmentMerger, splitFragments, parseInit } from '../src/mp4/merge.js';
import { boxes } from '../src/mp4/box.js';
import { makeFixtures } from './e2e/fixtures.mjs';
import { hasFfmpeg, localInputs, mergeToFile, check as check_, probe } from './helpers.mjs';
import { readFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { setLang } from '../src/i18n.js';

setLang('it'); // assertions below match the Italian messages

if (!hasFfmpeg()) {
  console.log('mp4-merge: SKIP (ffmpeg/ffprobe non trovati)');
  process.exit(0);
}

const SECONDS = 20;
const FIX = resolve(import.meta.dirname, 'fixtures/out');
const OUT = join(FIX, 'merged');
mkdirSync(OUT, { recursive: true });
makeFixtures(FIX, SECONDS);

/** A fragmented .mp4 file as an input: one segment per moof/mdat pair, absolute offsets kept. */
function readFragFile(path) {
  const u8 = new Uint8Array(readFileSync(path));
  const firstMoof = [...boxes(u8)].find((b) => b.type === 'moof').offset;
  const map = { uri: path, data: u8.subarray(0, firstMoof) };
  const segments = splitFragments(u8).map(({ moof, mdat }) => ({
    map, range: { offset: moof.offset, length: mdat.offset + mdat.size - moof.offset }, data: u8.subarray(moof.offset, mdat.offset + mdat.size),
  }));
  return { segments };
}

const merge = mergeToFile;
const check = (name, file, codecs, source) => check_(name, file, SECONDS, codecs, { source });

// 1. HLS fMP4 demuxed: video playlist + DEFAULT audio rendition.
{
  const inputs = localInputs(join(FIX, 'fmp4-demuxed/index.m3u8'));
  assert.equal(inputs.length, 2, 'variante + rendition audio');
  const file = join(OUT, 'hls-demuxed.mp4');
  await merge(inputs, file);
  check('hls-demuxed', file, ['aac', 'h264'], join(FIX, 'fmp4-demuxed/index.m3u8'));

  // Tight queue limit: backpressure path must not deadlock and output must be identical in content.
  const tight = join(OUT, 'hls-demuxed-tight.mp4');
  await merge(inputs, tight, { maxQueueBytes: 1 });
  check('hls-demuxed (backpressure)', tight, ['aac', 'h264'], join(FIX, 'fmp4-demuxed/index.m3u8'));

  // Single input still goes through the merger.
  const solo = join(OUT, 'hls-video-only.mp4');
  await merge([inputs[0]], solo);
  const p = probe(solo);
  assert.deepEqual(p.streams.map((s) => s.codec_name), ['h264']);
  console.log('ok hls-video-only');

  // Track IDs remapped: video=1, audio=2 regardless of input order.
  const swapped = join(OUT, 'hls-swapped.mp4');
  await merge([inputs[1], inputs[0]], swapped);
  const out = new Uint8Array(readFileSync(swapped));
  const { tracks } = parseInit(out.subarray(0, [...boxes(out)].find((b) => b.type === 'moof').offset));
  assert.deepEqual(tracks.map((t) => [t.srcId, t.handler]), [[1, 'vide'], [2, 'soun']]);
  check('hls-swapped', swapped, ['aac', 'h264'], join(FIX, 'fmp4-demuxed/index.m3u8'));
}

// 2. BYTERANGE single-file fMP4 (muxed A/V in one input).
{
  const file = join(OUT, 'byterange.mp4');
  await merge(localInputs(join(FIX, 'fmp4-byterange/index.m3u8')), file);
  check('byterange', file, ['aac', 'h264'], join(FIX, 'fmp4-byterange/index.m3u8'));
}

// 3. Plain fragmented files: absolute base_data_offset (video) + default-base-is-moof (audio).
{
  const file = join(OUT, 'frag-files.mp4');
  await merge([readFragFile(join(FIX, 'frag-files/video.mp4')), readFragFile(join(FIX, 'frag-files/audio.mp4'))], file);
  check('frag-files', file, ['aac', 'h264']);
}

// 4. DRM sample entry in init => refused.
{
  const init = localInputs(join(FIX, 'fmp4-byterange/index.m3u8'))[0].segments[0].map.data;
  const drm = init.slice();
  const i = Buffer.from(drm).indexOf('avc1');
  drm.set(new TextEncoder().encode('encv'), i);
  assert.throws(() => new FragmentMerger([drm], async () => {}), /DRM/);
  console.log('ok drm refused');
}

console.log('mp4-merge: all tests passed');
