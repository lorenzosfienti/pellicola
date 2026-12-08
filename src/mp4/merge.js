// Streaming fMP4 merger: N fragmented-MP4 inputs (e.g. demuxed video + audio) -> one fragmented MP4.
//
// Output layout: ftyp, moov (mvhd + one trak per input track + mvex/mehd/trex), then moof/mdat pairs
// interleaved by decode time, then mfra. Sample data is never touched: only moov/moof are rewritten
// (track_IDs remapped to 1..n, tfdt rebased, trun data_offset recomputed relative to the new moof).
// Durations are patched in place at the end via pwrite offsets.
//
// Timeline: fragments carry a `domain` (HLS discontinuity sequence / DASH period). Within a domain all
// inputs share one clock: origin = earliest fragment of that domain across inputs. Each domain starts
// where the previous one actually ended, so discontinuities and period boundaries become seamless.
// Pure JS, no browser APIs: runs in the offscreen doc and in Node tests.

import { boxes, child, children, allChildren, box, concat, fields, fullHeader, versionFlags, view, hasDrmBoxes } from './box.js';
import { t } from '../i18n.js';

const MOVIE_TIMESCALE = 1000;
const UNITY_MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000];

// tfhd flags
const BASE_DATA_OFFSET = 0x1, SAMPLE_DESC = 0x2, DEF_DURATION = 0x8, DEF_SIZE = 0x10, DEF_FLAGS = 0x20, DEFAULT_BASE_IS_MOOF = 0x20000;
// trun flags
const DATA_OFFSET = 0x1, FIRST_FLAGS = 0x4, S_DURATION = 0x100, S_SIZE = 0x200, S_FLAGS = 0x400, S_CTO = 0x800;
const NON_SYNC = 0x10000;

export class DrmError extends Error {
  constructor() { super(t('drm')); this.code = 'drm'; }
}

// ---------- init parsing ----------

function parseTkhd(b) {
  const p = b.payload;
  const { version, flags } = versionFlags(p);
  const dv = view(p);
  const id = version === 1 ? dv.getUint32(20) : dv.getUint32(12);
  const tail = p.subarray(version === 1 ? 36 : 24); // reserved, layer, group, volume, matrix, w, h
  return { id, flags, tail };
}

const mdhdTimescale = (p) => (versionFlags(p).version === 1 ? view(p).getUint32(20) : view(p).getUint32(12));
const mvhdTimescale = mdhdTimescale; // same layout up to timescale

function parseTrex(p) {
  const dv = view(p);
  return {
    id: dv.getUint32(4),
    sampleDescriptionIndex: dv.getUint32(8),
    duration: dv.getUint32(12),
    size: dv.getUint32(16),
    flags: dv.getUint32(20),
  };
}

/** Parse an init segment (ftyp + moov). Returns its tracks. */
export function parseInit(u8) {
  if (hasDrmBoxes(u8)) throw new DrmError();
  const top = [...boxes(u8)];
  const moov = top.find((b) => b.type === 'moov');
  if (!moov) throw new Error('Init segment without moov');
  const movieTimescale = mvhdTimescale(child(moov, 'mvhd').payload);
  const mvex = child(moov, 'mvex');
  const trex = new Map((mvex ? allChildren(mvex, 'trex') : []).map((b) => { const t = parseTrex(b.payload); return [t.id, t]; }));

  const tracks = allChildren(moov, 'trak').map((trak) => {
    const tkhd = parseTkhd(child(trak, 'tkhd'));
    const mdia = child(trak, 'mdia');
    const timescale = mdhdTimescale(child(mdia, 'mdhd').payload);
    const handler = String.fromCharCode(...child(mdia, 'hdlr').payload.subarray(8, 12));
    return {
      srcId: tkhd.id, tkhd, trak, timescale, handler, movieTimescale,
      trex: trex.get(tkhd.id) ?? { id: tkhd.id, sampleDescriptionIndex: 1, duration: 0, size: 0, flags: 0 },
    };
  });
  if (!tracks.length) throw new Error('Init segment without tracks');
  return { tracks };
}

/**
 * Can fragments described by init `b` be written under init `a`? Same tracks (IDs, handler,
 * timescale) and byte-identical sample descriptions (codec config). Used when a playlist/MPD
 * references several init segments (discontinuities, DASH periods).
 */
export function initsCompatible(a, b) {
  const sig = (u8) => parseInit(u8).tracks.map((t) => {
    const stsd = child(child(child(child(t.trak, 'mdia'), 'minf'), 'stbl'), 'stsd');
    return `${t.srcId}|${t.handler}|${t.timescale}|${[...stsd.payload].join(',')}`;
  }).join(';');
  return sig(a) === sig(b);
}

// ---------- init building ----------

/** Rescale edts/elst segment_duration from the source movie timescale to ours. */
function rebuildEdts(edts, srcScale) {
  const out = children(edts).map((c) => {
    if (c.type !== 'elst') return c.bytes;
    const p = c.payload;
    const { version, flags } = versionFlags(p);
    const dv = view(p);
    const n = dv.getUint32(4);
    const entries = [];
    for (let i = 0, o = 8; i < n; i++) {
      const dur = version === 1 ? Number(dv.getBigUint64(o)) : dv.getUint32(o);
      const mediaTime = version === 1 ? Number(dv.getBigInt64(o + 8)) : dv.getInt32(o + 4);
      const rate = dv.getUint32(o + (version === 1 ? 16 : 8));
      o += version === 1 ? 20 : 12;
      entries.push([Math.round((dur * MOVIE_TIMESCALE) / srcScale), mediaTime, rate]);
    }
    const body = entries.map(([d, m, r]) => {
      const f = fields([['u64', d], ['u64', 0], ['u32', r]]);
      view(f).setBigInt64(8, BigInt(m));
      return f;
    });
    return box('elst', fullHeader(1, flags), fields([['u32', n]]), ...body);
  });
  return box('edts', ...out);
}

function buildTrak(track) {
  const kids = children(track.trak).map((c) => {
    if (c.type === 'tkhd') {
      return box('tkhd', fullHeader(1, track.tkhd.flags || 3),
        fields([['u64', 0], ['u64', 0], ['u32', track.outId], ['u32', 0], ['u64', 0]]), track.tkhd.tail);
    }
    if (c.type === 'edts') return rebuildEdts(c, track.movieTimescale);
    if (c.type === 'mdia') return box('mdia', ...children(c).map((m) => (m.type === 'mdhd' ? zeroMdhdDuration(m) : m.bytes)));
    return c.bytes;
  });
  return box('trak', ...kids);
}

// In a fragmented file mdhd covers only the (empty) moov sample tables: its duration must be 0.
// mux.js writes 0xffffffff there; AVFoundation (QuickTime, Safari) adds it to the fragments,
// e.g. +24.8 h of silence before the audio, and players lose the audio track.
function zeroMdhdDuration(m) {
  const p = m.payload.slice();
  const v1 = versionFlags(p).version === 1;
  const at = v1 ? 4 + 8 + 8 + 4 : 4 + 4 + 4 + 4;
  p.fill(0, at, at + (v1 ? 8 : 4));
  return box('mdhd', p);
}

function buildInit(tracks) {
  const ftyp = box('ftyp', new TextEncoder().encode('isom'), fields([['u32', 0x200]]), new TextEncoder().encode('isomiso5iso6mp41'));
  const mvhd = box('mvhd', fullHeader(1, 0), fields([
    ['u64', 0], ['u64', 0], ['u32', MOVIE_TIMESCALE], ['u64', 0],
    ['u32', 0x00010000], ['u16', 0x0100], ['u16', 0], ['u32', 0], ['u32', 0],
    ...UNITY_MATRIX.map((v) => ['u32', v]),
    ['u32', 0], ['u32', 0], ['u32', 0], ['u32', 0], ['u32', 0], ['u32', 0],
    ['u32', tracks.length + 1],
  ]));
  const mehd = box('mehd', fullHeader(1, 0), fields([['u64', 0]]));
  const trexes = tracks.map((t) => box('trex', fullHeader(0, 0), fields([
    ['u32', t.outId], ['u32', t.trex.sampleDescriptionIndex], ['u32', t.trex.duration], ['u32', t.trex.size], ['u32', t.trex.flags],
  ])));
  const moov = box('moov', mvhd, ...tracks.map(buildTrak), box('mvex', mehd, ...trexes));
  const init = concat([ftyp, moov]);

  // Locate the 64-bit duration fields we patch at the end.
  const patch = { tkhd: new Map() };
  const moovBox = [...boxes(init)].find((b) => b.type === 'moov');
  const base = moovBox.offset + moovBox.hdr;
  for (const c of children(moovBox)) {
    const at = base + c.offset + c.hdr;
    if (c.type === 'mvhd') patch.mvhd = at + 4 + 8 + 8 + 4;
    if (c.type === 'trak') {
      const tk = child(c, 'tkhd');
      const id = view(tk.payload).getUint32(20);
      patch.tkhd.set(id, at + tk.offset + tk.hdr + 4 + 8 + 8 + 4 + 4);
    }
    if (c.type === 'mvex') {
      const m = child(c, 'mehd');
      patch.mehd = at + m.offset + m.hdr + 4;
    }
  }
  return { init, patch };
}

// ---------- fragment rewriting ----------

/**
 * Split a media segment into fragments (moof + following mdat). Other boxes (styp, sidx, emsg,
 * prft, free) are dropped. `fileOffset` is the absolute offset of `u8` inside its resource
 * (BYTERANGE), needed when tfhd carries an absolute base_data_offset.
 */
export function splitFragments(u8, fileOffset = 0) {
  const out = [];
  let moof = null;
  for (const b of boxes(u8)) {
    if (b.type === 'moof') moof = b;
    else if (b.type === 'mdat' && moof) { out.push({ moof, mdat: b, fileOffset }); moof = null; }
  }
  return out;
}

function parseTraf(traf, ctx) {
  let tfhd, tfdt, truns = [];
  const rest = [];
  for (const c of children(traf)) {
    if (c.type === 'tfhd') tfhd = c;
    else if (c.type === 'tfdt') tfdt = c;
    else if (c.type === 'trun') truns.push(c);
    else if (c.type === 'senc' || c.type === 'saiz' || c.type === 'saio') throw new DrmError();
    else rest.push(c.bytes);
  }
  if (!tfhd || !tfdt) throw new Error('traf without tfhd/tfdt');

  const hp = tfhd.payload, hdv = view(hp);
  const { flags: hf } = versionFlags(hp);
  const srcId = hdv.getUint32(4);
  let o = 8;
  let baseDataOffset = null;
  if (hf & BASE_DATA_OFFSET) { baseDataOffset = Number(hdv.getBigUint64(o)); o += 8; }
  const sdi = hf & SAMPLE_DESC ? hdv.getUint32(o) : null; if (hf & SAMPLE_DESC) o += 4;
  const defDuration = hf & DEF_DURATION ? hdv.getUint32(o) : null; if (hf & DEF_DURATION) o += 4;
  const defSize = hf & DEF_SIZE ? hdv.getUint32(o) : null; if (hf & DEF_SIZE) o += 4;
  const defFlags = hf & DEF_FLAGS ? hdv.getUint32(o) : null;

  const track = ctx.tracksBySrcId.get(srcId);
  if (!track) throw new Error(`traf for unknown track ${srcId}`);

  const { version: dv_ } = versionFlags(tfdt.payload);
  const decodeTime = dv_ === 1 ? Number(view(tfdt.payload).getBigUint64(4)) : view(tfdt.payload).getUint32(4);

  // Where trun data offsets are measured from, as a position inside the segment buffer.
  const srcBase = baseDataOffset !== null ? baseDataOffset - ctx.fileOffset : ctx.moofPos;

  let duration = 0, firstSampleFlags = null;
  const runs = truns.map((t, ti) => {
    const p = t.payload, dv = view(p);
    const { version, flags } = versionFlags(p);
    if (!(flags & DATA_OFFSET)) throw new Error('trun without data_offset: not supported');
    const count = dv.getUint32(4);
    const dataOffset = dv.getInt32(8);
    let q = 12;
    let first = null;
    if (flags & FIRST_FLAGS) { first = dv.getUint32(q); q += 4; }
    for (let i = 0; i < count; i++) {
      if (flags & S_DURATION) { duration += dv.getUint32(q); q += 4; } else duration += defDuration ?? track.trex.duration;
      if (flags & S_SIZE) q += 4;
      if (flags & S_FLAGS) { if (i === 0 && first === null) first = dv.getUint32(q); q += 4; }
      if (flags & S_CTO) q += 4;
    }
    if (ti === 0) firstSampleFlags = first ?? defFlags ?? track.trex.flags;
    return { box: t, version, flags, posInSegment: srcBase + dataOffset };
  });

  return { track, hf, sdi, defDuration, defSize, defFlags, decodeTime, duration, runs, rest, firstSampleFlags };
}

function buildTraf(t, newDecodeTime) {
  const hf = (t.hf & ~BASE_DATA_OFFSET) | DEFAULT_BASE_IS_MOOF;
  const opt = [];
  if (hf & SAMPLE_DESC) opt.push(['u32', t.sdi]);
  if (hf & DEF_DURATION) opt.push(['u32', t.defDuration]);
  if (hf & DEF_SIZE) opt.push(['u32', t.defSize]);
  if (hf & DEF_FLAGS) opt.push(['u32', t.defFlags]);
  const tfhd = box('tfhd', fullHeader(0, hf), fields([['u32', t.track.outId], ...opt]));
  const tfdt = box('tfdt', fullHeader(1, 0), fields([['u64', newDecodeTime]]));
  const truns = t.runs.map((r) => r.box.bytes.slice()); // copy: data_offset is rewritten later
  const traf = box('traf', tfhd, tfdt, ...t.rest, ...truns);
  // Positions of each trun's data_offset field inside the traf (trun header 8 + fullbox 4 + count 4).
  let pos = traf.length;
  for (let i = truns.length - 1; i >= 0; i--) { pos -= truns[i].length; t.runs[i].fieldInTraf = pos + 16; }
  return traf;
}

// ---------- merger ----------

export class FragmentMerger {
  /**
   * @param {Uint8Array[]} inits  one init segment per input
   * @param {(u8: Uint8Array) => Promise<void>} write  sequential sink
   */
  constructor(inits, write, { maxQueueBytes = 32 * 1024 * 1024 } = {}) {
    this.write = write;
    this.maxQueueBytes = maxQueueBytes;
    // An init may be unknown upfront (TS: produced by the remuxer with the first segment): null + setInit().
    this.inputs = inits.map(() => null);
    inits.forEach((u8, i) => u8 && this.setInit(i, u8));
    this.queues = inits.map(() => []);
    this.queueBytes = inits.map(() => 0);
    this.ended = inits.map(() => false);
    this.waiters = [];
    this.lock = Promise.resolve();
    this.pos = 0;
    this.seq = 0;
    this.domains = new Map(); // domain -> { origin (s, source clock), start (s, output timeline) }
    this.tfra = new Map(); // outId -> [{ time, moofOffset }]
    this.error = null;
    this.started = false;
  }

  setInit(i, u8) {
    if (this.started) throw new Error('setInit after the stream started');
    const inp = parseInit(u8);
    inp.bySrc = new Map(inp.tracks.map((t) => [t.srcId, t]));
    for (const t of inp.tracks) t.input = i;
    this.inputs[i] = inp;
  }

  hasInit(i) { return !!this.inputs[i]; }

  async #emitInit() {
    // Video first, then audio, then the rest: stable, predictable track order.
    const rank = (h) => ({ vide: 0, soun: 1 })[h] ?? 2;
    this.tracks = this.inputs.filter(Boolean).flatMap((inp) => inp.tracks)
      .sort((a, b) => rank(a.handler) - rank(b.handler) || a.input - b.input);
    this.tracks.forEach((t, k) => { t.outId = k + 1; t.end = 0; });
    const { init, patch } = buildInit(this.tracks);
    this.patch = patch;
    await this.#out(init);
  }

  async #out(u8) { await this.write(u8); this.pos += u8.length; }

  /** Queue one downloaded segment of input `i` (segments of the same input must arrive in order). */
  async push(i, u8, fileOffset = 0, domain = 0) {
    if (this.error) throw this.error;
    if (!this.inputs[i]) throw new Error(`Input ${i} without init segment`);
    const ctx = { tracksBySrcId: this.inputs[i].bySrc, fileOffset };
    const frags = [];
    for (const f of splitFragments(u8, fileOffset)) {
      ctx.moofPos = f.moof.offset;
      const trafs = allChildren(f.moof, 'traf').map((tb) => parseTraf(tb, ctx));
      if (!trafs.length) continue;
      const start = Math.min(...trafs.map((t) => t.decodeTime / t.track.timescale));
      frags.push({ ...f, trafs, start, domain, size: f.moof.size + f.mdat.size });
    }
    frags.sort((a, b) => a.start - b.start); // stable: same-time fragments keep source order
    for (const f of frags) { this.queues[i].push(f); this.queueBytes[i] += f.size; }
    await this.#schedule();
    // Backpressure: don't let one input run far ahead while another is lagging.
    while (!this.error && this.queueBytes[i] > this.maxQueueBytes && !this.#ready()) {
      await new Promise((r) => this.waiters.push(r));
    }
    if (this.error) throw this.error;
  }

  end(i) { this.ended[i] = true; return this.#schedule(); }

  abort(e = new Error(t('cancelled'))) { this.error ??= e; this.#wake(); }

  #ready() { return this.queues.every((q, i) => q.length || this.ended[i]); }
  #wake() { const w = this.waiters; this.waiters = []; w.forEach((r) => r()); }

  #schedule() {
    this.lock = this.lock.then(() => this.#drain()).catch((e) => { this.abort(e); throw e; });
    return this.lock;
  }

  async #drain() {
    if (this.error) throw this.error;
    while (this.#ready() && this.queues.some((q) => q.length)) {
      if (!this.started) { this.started = true; await this.#emitInit(); }
      // Next fragment: smallest output time among queue heads whose domain is established.
      let best = -1, bestKey = Infinity;
      this.queues.forEach((q, i) => {
        const dom = q.length && this.#domain(q[0].domain);
        if (!dom) return;
        const key = dom.start + q[0].start - dom.origin;
        if (key < bestKey) { bestKey = key; best = i; }
      });
      if (best < 0) break; // unreachable: the lowest head domain is always establishable
      const frag = this.queues[best].shift();
      this.queueBytes[best] -= frag.size;
      await this.#emitFragment(frag);
      this.#wake();
    }
    this.#wake();
  }

  /**
   * Domain timing, established once no input still has fragments of an earlier domain queued
   * (so the previous domain is fully written and every input's first fragment of `d` is known).
   * Origin: earliest queued fragment of `d` in any input (one segment may hold several fragments).
   */
  #domain(d) {
    if (this.domains.has(d)) return this.domains.get(d);
    if (this.queues.some((q) => q.length && q[0].domain < d)) return null;
    const origin = Math.min(...this.queues.flat().filter((f) => f.domain === d).map((f) => f.start));
    const start = this.domains.size ? Math.max(0, ...this.tracks.map((t) => t.end / t.timescale)) : 0;
    const dom = { origin, start };
    this.domains.set(d, dom);
    return dom;
  }

  async #emitFragment(frag) {
    const dom = this.domains.get(frag.domain);
    const trafs = frag.trafs.map((t) => {
      const tr = t.track;
      const dt = Math.max(0, t.decodeTime - Math.round(dom.origin * tr.timescale) + Math.round(dom.start * tr.timescale));
      tr.end = Math.max(tr.end, dt + t.duration);
      return { t, bytes: buildTraf(t, dt), dt };
    });
    const mfhd = box('mfhd', fullHeader(0, 0), fields([['u32', ++this.seq]]));
    const moof = box('moof', mfhd, ...trafs.map((x) => x.bytes));
    const dv = view(moof);

    // Rewrite trun data offsets: same position inside the (copied as-is) mdat, new moof size.
    let trafPos = 8 + mfhd.length;
    for (const { t, bytes } of trafs) {
      for (const r of t.runs) {
        const posInMdat = r.posInSegment - frag.mdat.offset;
        if (posInMdat < frag.mdat.hdr || posInMdat > frag.mdat.size) throw new Error('trun data_offset outside mdat');
        dv.setInt32(trafPos + r.fieldInTraf, moof.length + posInMdat);
      }
      trafPos += bytes.length;
    }

    for (const { t, dt } of trafs) {
      if (t.track.handler === 'vide' && !(t.firstSampleFlags & NON_SYNC)) {
        if (!this.tfra.has(t.track.outId)) this.tfra.set(t.track.outId, []);
        this.tfra.get(t.track.outId).push({ time: dt, moofOffset: this.pos });
      }
    }
    await this.#out(moof);
    await this.#out(frag.mdat.bytes);
  }

  /**
   * Flush everything, write mfra. Returns in-place patches [{ at, bytes }] for the durations,
   * to apply with pwrite after the sequential stream.
   */
  async finish() {
    this.ended.fill(true);
    await this.#schedule();
    if (!this.started) throw new Error(t('noFragments'));

    const tfras = [...this.tfra].map(([id, entries]) => box('tfra', fullHeader(1, 0),
      fields([['u32', id], ['u32', 0], ['u32', entries.length]]),
      ...entries.map((e) => fields([['u64', e.time], ['u64', e.moofOffset], ['u8', 1], ['u8', 1], ['u8', 1]])),
    ));
    if (tfras.length) {
      const size = 8 + tfras.reduce((n, b) => n + b.length, 0) + 16;
      await this.#out(box('mfra', ...tfras, box('mfro', fullHeader(0, 0), fields([['u32', size]]))));
    }

    const ms = (t) => Math.round((t.end * MOVIE_TIMESCALE) / t.timescale);
    const movie = Math.max(...this.tracks.map(ms));
    const u64 = (v) => fields([['u64', v]]);
    const patches = [{ at: this.patch.mvhd, bytes: u64(movie) }, { at: this.patch.mehd, bytes: u64(movie) }];
    for (const t of this.tracks) patches.push({ at: this.patch.tkhd.get(t.outId), bytes: u64(ms(t)) });
    return { patches, durationSec: movie / MOVIE_TIMESCALE, size: this.pos };
  }
}
