// FragmentMerger against real ffmpeg output, verified with ffprobe/ffmpeg. Skips if ffmpeg is missing.
import { FragmentMerger, splitFragments, parseInit } from '../src/mp4/merge.js';
import { boxes } from '../src/mp4/box.js';
import { parsePlaylist, pickAudio } from '../src/m3u8.js';
import { makeFixtures } from './e2e/fixtures.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, openSync, writeSync, closeSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

try { execFileSync('ffprobe', ['-version'], { stdio: 'ignore' }); } catch {
  console.log('mp4-merge: SKIP (ffmpeg/ffprobe non trovati)');
  process.exit(0);
}

const SECONDS = 20;
const FIX = resolve(import.meta.dirname, 'fixtures/out');
const OUT = join(FIX, 'merged');
mkdirSync(OUT, { recursive: true });
makeFixtures(FIX, SECONDS);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Read a local HLS media playlist: init + segments with their file offsets. */
function readHls(path) {
  const pl = parsePlaylist(readFileSync(path, 'utf8'), pathToFileURL(path).href);
  const read = (uri, range) => {
    const buf = readFileSync(fileURLToPath(uri));
    return range ? buf.subarray(range.offset, range.offset + range.length) : buf;
  };
  return {
    init: new Uint8Array(read(pl.map.uri, pl.map.range)),
    segments: pl.segments.map((s) => ({ data: new Uint8Array(read(s.uri, s.range)), offset: s.range?.offset ?? 0 })),
  };
}

/** Split a fragmented .mp4 file into init + one segment per moof/mdat pair (absolute offsets kept). */
function readFragFile(path) {
  const u8 = new Uint8Array(readFileSync(path));
  const top = [...boxes(u8)];
  const firstMoof = top.find((b) => b.type === 'moof').offset;
  const segments = splitFragments(u8).map(({ moof, mdat }) => ({ data: u8.subarray(moof.offset, mdat.offset + mdat.size), offset: moof.offset }));
  return { init: u8.subarray(0, firstMoof), segments };
}

/** Merge inputs, pushing concurrently with random jitter (exercises ordering + backpressure). */
async function merge(inputs, file, opts) {
  const fd = openSync(file, 'w');
  let pos = 0;
  const merger = new FragmentMerger(inputs.map((x) => x.init), async (u8) => { writeSync(fd, u8, 0, u8.length, pos); pos += u8.length; }, opts);
  await Promise.all(inputs.map(async (inp, i) => {
    for (const s of inp.segments) { await wait(Math.random() * 3); await merger.push(i, s.data, s.offset); }
    await merger.end(i);
  }));
  const { patches, durationSec } = await merger.finish();
  for (const p of patches) writeSync(fd, p.bytes, 0, p.bytes.length, p.at);
  closeSync(fd);
  return durationSec;
}

function probe(file) {
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_name,start_time,duration', '-of', 'json', file]));
  const decodeErrors = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-']).stderr.toString();
  return { ...j, decodeErrors };
}

function check(name, file, expectCodecs) {
  const p = probe(file);
  const codecs = p.streams.map((s) => s.codec_name).sort();
  assert.deepEqual(codecs, expectCodecs, `${name}: codec`);
  const dur = +p.format.duration;
  assert.ok(Math.abs(dur - SECONDS) <= 0.1, `${name}: durata ${dur}`);
  assert.equal(p.decodeErrors.trim(), '', `${name}: errori di decodifica`);
  const starts = p.streams.map((s) => +s.start_time);
  assert.ok(Math.max(...starts) - Math.min(...starts) < 0.05, `${name}: start_time disallineati ${starts}`);
  console.log(`ok ${name}: ${codecs.join('+')} ${dur.toFixed(3)}s start=${starts.join('/')}`);
}

// 1. HLS fMP4 demuxed: video playlist + DEFAULT audio rendition.
{
  const master = join(FIX, 'fmp4-demuxed/index.m3u8');
  const m = parsePlaylist(readFileSync(master, 'utf8'), pathToFileURL(master).href);
  const audio = pickAudio(m.renditions, m.variants[0].audioGroup);
  assert.ok(audio, 'rendition audio trovata');
  const inputs = [readHls(fileURLToPath(m.variants[0].uri)), readHls(fileURLToPath(audio.uri))];
  const file = join(OUT, 'hls-demuxed.mp4');
  await merge(inputs, file);
  check('hls-demuxed', file, ['aac', 'h264']);

  // Tight queue limit: backpressure path must not deadlock and output must be identical in content.
  const tight = join(OUT, 'hls-demuxed-tight.mp4');
  await merge(inputs, tight, { maxQueueBytes: 1 });
  check('hls-demuxed (backpressure)', tight, ['aac', 'h264']);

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
  check('hls-swapped', swapped, ['aac', 'h264']);
}

// 2. BYTERANGE single-file fMP4 (muxed A/V in one input).
{
  const file = join(OUT, 'byterange.mp4');
  await merge([readHls(join(FIX, 'fmp4-byterange/index.m3u8'))], file);
  check('byterange', file, ['aac', 'h264']);
}

// 3. Plain fragmented files: absolute base_data_offset (video) + default-base-is-moof (audio).
{
  const file = join(OUT, 'frag-files.mp4');
  await merge([readFragFile(join(FIX, 'frag-files/video.mp4')), readFragFile(join(FIX, 'frag-files/audio.mp4'))], file);
  check('frag-files', file, ['aac', 'h264']);
}

// 4. DRM sample entry in init => refused.
{
  const { init } = readHls(join(FIX, 'fmp4-byterange/index.m3u8'));
  const drm = init.slice();
  const i = Buffer.from(drm).indexOf('avc1');
  drm.set(new TextEncoder().encode('encv'), i);
  assert.throws(() => new FragmentMerger([drm], async () => {}), /DRM/);
  console.log('ok drm refused');
}

console.log('mp4-merge: all tests passed');
