// Shared helpers for media tests: local HLS reading, merging to a file, ffprobe checks.
import { FragmentMerger, loadInits, segmentSink } from '../src/pipeline.js';
import { parsePlaylist, pickAudio } from '../src/m3u8.js';
import { parseMpd, dashInputs } from '../src/mpd.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { boxes, child, children, allChildren } from '../src/mp4/box.js';
import { readFileSync, openSync, writeSync, closeSync, writeFileSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

export const hasFfmpeg = () => { try { execFileSync('ffprobe', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export const loadLocal = (path) => parsePlaylist(readFileSync(path, 'utf8'), pathToFileURL(path).href);

/** Bytes of a local file:// URI, optionally a byte range. */
export function readUri(uri, range) {
  const buf = readFileSync(fileURLToPath(uri));
  return new Uint8Array(range ? buf.subarray(range.offset, range.offset + range.length) : buf);
}

/** Load every segment's bytes (seg.data) and init bytes (map.data) of a parsed media playlist. */
export function withData(pl) {
  for (const s of pl.segments) {
    s.data = readUri(s.uri, s.range);
    if (s.map) s.map.data ??= readUri(s.map.uri, s.map.range);
  }
  return pl;
}

/** Media playlists for a local master (variant 0 + its DEFAULT audio rendition) or a media playlist. */
export function localInputs(path) {
  const pl = loadLocal(path);
  if (pl.type !== 'master') return [withData(pl)];
  const v = pl.variants[0];
  const a = pickAudio(pl.renditions, v.audioGroup);
  return [v.uri, ...(a ? [a.uri] : [])].map((u) => withData(loadLocal(fileURLToPath(u))));
}

/** Merge inputs (segments with .data) into `file` through the real pipeline, pushing concurrently with jitter. */
export async function mergeToFile(inputs, file, opts) {
  const fd = openSync(file, 'w');
  let pos = 0;
  const inits = await loadInits(inputs, async (m) => m.data);
  const merger = new FragmentMerger(inits, async (u8) => { writeSync(fd, u8, 0, u8.length, pos); pos += u8.length; }, opts);
  try {
    await Promise.all(inputs.map(async (inp, i) => {
      const sink = segmentSink(merger, i, inp);
      for (const [k, s] of inp.segments.entries()) { await wait(Math.random() * 3); await sink(s.data, k); }
      await merger.end(i);
    }));
    const { patches, durationSec } = await merger.finish();
    for (const p of patches) writeSync(fd, p.bytes, 0, p.bytes.length, p.at);
    return durationSec;
  } catch (e) {
    merger.abort(e);
    throw e;
  } finally {
    closeSync(fd);
  }
}

export function probe(file) {
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_name,start_time,duration', '-of', 'json', file]));
  const decodeErrors = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-']).stderr.toString().trim();
  return { ...j, decodeErrors };
}

/** Video start minus audio start, in seconds (null unless exactly one of each). */
export function avDelta(path) {
  const hls = path.endsWith('.m3u8') ? ['-allowed_extensions', 'ALL'] : []; // local AES key files
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', ...hls, '-show_entries', 'stream=codec_type,start_time', '-of', 'json', path]));
  const v = j.streams.filter((s) => s.codec_type === 'video'), a = j.streams.filter((s) => s.codec_type === 'audio');
  return v.length === 1 && a.length === 1 ? +v[0].start_time - +a[0].start_time : null;
}

/**
 * h264+aac (or `codecs`), duration ±0.1 s, clean full decode. A/V sync: if `source` (a playlist
 * ffprobe can read) is given, the output's video-audio start offset must match the source's
 * within 2 ms; otherwise starts must be within 50 ms of each other.
 */
export function check(name, file, seconds, codecs = ['aac', 'h264'], { source, delta } = {}) {
  const p = probe(file);
  const got = p.streams.map((s) => s.codec_name).sort();
  assert.deepEqual(got, codecs, `${name}: codec`);
  const dur = +p.format.duration;
  assert.ok(Math.abs(dur - seconds) <= 0.1, `${name}: durata ${dur}`);
  assert.equal(p.decodeErrors, '', `${name}: errori di decodifica`);
  checkHeader(name, file);
  const starts = p.streams.map((s) => +s.start_time);
  let sync = '';
  if (source || delta != null) {
    const want = delta ?? avDelta(source), got_ = avDelta(file);
    assert.ok(Math.abs(want - got_) <= 0.002, `${name}: A/V sync ${got_.toFixed(4)} vs sorgente ${want.toFixed(4)}`);
    sync = ` sync=${(got_ * 1000).toFixed(1)}ms (sorgente ${(want * 1000).toFixed(1)}ms)`;
  } else {
    assert.ok(Math.max(...starts) - Math.min(...starts) < 0.05, `${name}: start_time disallineati ${starts}`);
  }
  console.log(`ok ${name}: ${got.join('+')} ${dur.toFixed(3)}s${sync}`);
}

/**
 * Ground-truth A/V offset of raw inputs [video, audio]: each track's init + segments of its first
 * domain concatenated (a valid fragmented MP4), start_time measured by ffprobe.
 */
export function rawDelta(inputs, dir) {
  const start = (pl, name) => {
    const d0 = pl.segments[0].domain ?? 0;
    const segs = pl.segments.filter((s) => (s.domain ?? 0) === d0);
    const path = join(dir, `raw-${name}.mp4`);
    writeFileSync(path, Buffer.concat([segs[0].map.data, ...segs.map((s) => s.data)]));
    return +JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=start_time', '-of', 'json', path])).streams[0].start_time;
  };
  return start(inputs[0], 'v') - start(inputs[1], 'a');
}

/** DASH inputs for a local MPD, with segment/init bytes loaded (same resolver as the extension). */
export async function dashLocalInputs(path, videoId = null) {
  const model = parseMpd(readFileSync(path, 'utf8'), pathToFileURL(path).href);
  const inputs = await dashInputs(model, videoId, async (uri, range) => readUri(uri, range));
  for (const pl of inputs) for (const s of pl.segments) { s.data = readUri(s.uri, s.range); s.map.data ??= readUri(s.map.uri, s.map.range); }
  return inputs;
}

/** Header durations as strict players (AVFoundation) read them: mdhd must be 0 in a fragmented file. */
export function checkHeader(name, file) {
  const fd = openSync(file, 'r');
  const head = Buffer.alloc(1 << 16);
  readSync(fd, head, 0, head.length, 0);
  closeSync(fd);
  let moov;
  for (const b of boxes(new Uint8Array(head.buffer, head.byteOffset, head.length))) if (b.type === 'moov') { moov = b; break; } // stop before mdat runs past the read
  assert.ok(moov, `${name}: moov in testa`);
  for (const trak of allChildren(moov, 'trak')) {
    const mdhd = child(child(trak, 'mdia'), 'mdhd').payload;
    const dv = new DataView(mdhd.buffer, mdhd.byteOffset, mdhd.length);
    const dur = mdhd[0] === 1 ? Number(dv.getBigUint64(24)) : dv.getUint32(16);
    assert.equal(dur, 0, `${name}: durata mdhd ${dur} (deve essere 0 in un MP4 frammentato)`);
  }
}
