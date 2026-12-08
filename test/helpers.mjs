// Shared helpers for media tests: local HLS reading, merging to a file, ffprobe checks.
import { FragmentMerger } from '../src/mp4/merge.js';
import { TsRemuxer } from '../src/ts.js';
import { parsePlaylist, pickAudio } from '../src/m3u8.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, openSync, writeSync, closeSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

export const hasFfmpeg = () => { try { execFileSync('ffprobe', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export const loadLocal = (path) => parsePlaylist(readFileSync(path, 'utf8'), pathToFileURL(path).href);

/** Media playlists for a local master (variant 0 + its DEFAULT audio rendition) or a media playlist. */
export function localInputs(path) {
  const pl = loadLocal(path);
  if (pl.type !== 'master') return [readHls(pl)];
  const v = pl.variants[0];
  const a = pickAudio(pl.renditions, v.audioGroup);
  return [v.uri, ...(a ? [a.uri] : [])].map((u) => readHls(loadLocal(fileURLToPath(u))));
}

/** Init (fMP4 only) + segments with their file offsets. */
export function readHls(pl) {
  const read = (uri, range) => {
    const buf = readFileSync(fileURLToPath(uri));
    return new Uint8Array(range ? buf.subarray(range.offset, range.offset + range.length) : buf);
  };
  return {
    init: pl.map ? read(pl.map.uri, pl.map.range) : null,
    segments: pl.segments.map((s) => ({ data: read(s.uri, s.range), offset: s.range?.offset ?? 0 })),
  };
}

/** Merge inputs (fMP4 or TS) into `file`, pushing concurrently with random jitter. Mirrors offscreen.js. */
export async function mergeToFile(inputs, file, opts) {
  const fd = openSync(file, 'w');
  let pos = 0;
  const merger = new FragmentMerger(inputs.map((x) => x.init), async (u8) => { writeSync(fd, u8, 0, u8.length, pos); pos += u8.length; }, opts);
  try {
    await Promise.all(inputs.map(async (inp, i) => {
      const remux = inp.init ? null : new TsRemuxer();
      for (const [k, s] of inp.segments.entries()) {
        await wait(Math.random() * 3);
        if (!remux) { await merger.push(i, s.data, s.offset); continue; }
        const frag = remux.push(s.data, k === 0);
        if (!merger.hasInit(i) && remux.init) merger.setInit(i, remux.init);
        if (frag.length) await merger.push(i, frag);
      }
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
export function check(name, file, seconds, codecs = ['aac', 'h264'], { source } = {}) {
  const p = probe(file);
  const got = p.streams.map((s) => s.codec_name).sort();
  assert.deepEqual(got, codecs, `${name}: codec`);
  const dur = +p.format.duration;
  assert.ok(Math.abs(dur - seconds) <= 0.1, `${name}: durata ${dur}`);
  assert.equal(p.decodeErrors, '', `${name}: errori di decodifica`);
  const starts = p.streams.map((s) => +s.start_time);
  let sync = '';
  if (source) {
    const want = avDelta(source), got_ = avDelta(file);
    assert.ok(Math.abs(want - got_) <= 0.002, `${name}: A/V sync ${got_.toFixed(4)} vs sorgente ${want.toFixed(4)}`);
    sync = ` sync=${(got_ * 1000).toFixed(1)}ms (sorgente ${(want * 1000).toFixed(1)}ms)`;
  } else {
    assert.ok(Math.max(...starts) - Math.min(...starts) < 0.05, `${name}: start_time disallineati ${starts}`);
  }
  console.log(`ok ${name}: ${got.join('+')} ${dur.toFixed(3)}s${sync}`);
}
