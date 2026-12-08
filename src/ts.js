// MPEG-TS / packed audio -> fragmented MP4 via mux.js (H.264 + AAC only).

import { Transmuxer } from './vendor/mux.js';
import { concat } from './mp4/box.js';

const VIDEO_TYPES = { 0x01: 'MPEG-1', 0x02: 'MPEG-2', 0x10: 'MPEG-4 Part 2', 0x1b: 'H.264', 0x24: 'HEVC', 0x42: 'AVS' };
const AUDIO_TYPES = { 0x03: 'MP3', 0x04: 'MP3', 0x0f: 'AAC', 0x11: 'AAC-LATM', 0x81: 'AC-3', 0x87: 'E-AC-3' };
const SUPPORTED = new Set([0x1b, 0x0f]);

/** PMT stream types of a TS segment (first PAT/PMT found). null if not a TS. */
export function probeTs(u8) {
  if (u8[0] !== 0x47) return null;
  let pmtPid = null;
  for (let o = 0; o + 188 <= u8.length; o += 188) {
    if (u8[o] !== 0x47) return null;
    const pid = ((u8[o + 1] & 0x1f) << 8) | u8[o + 2];
    const pusi = u8[o + 1] & 0x40;
    if (!pusi) continue;
    let p = o + 4;
    if (u8[o + 3] & 0x20) p += 1 + u8[o + 4]; // adaptation field
    p += 1 + u8[p];                           // pointer field
    if (pid === 0 && pmtPid === null) {
      const end = p + 3 + (((u8[p + 1] & 0x0f) << 8) | u8[p + 2]) - 4;
      for (let q = p + 8; q + 4 <= end; q += 4) {
        if (((u8[q] << 8) | u8[q + 1]) !== 0) { pmtPid = ((u8[q + 2] & 0x1f) << 8) | u8[q + 3]; break; } // skip NIT
      }
    } else if (pid === pmtPid) {
      const sectionLength = ((u8[p + 1] & 0x0f) << 8) | u8[p + 2];
      const end = p + 3 + sectionLength - 4; // minus CRC
      let q = p + 12 + (((u8[p + 10] & 0x0f) << 8) | u8[p + 11]);
      const types = [];
      while (q + 5 <= end) {
        types.push(u8[q]);
        q += 5 + (((u8[q + 3] & 0x0f) << 8) | u8[q + 4]);
      }
      return types;
    }
  }
  return [];
}

/** Packed audio (raw ADTS, optionally behind an ID3 tag with the TS timestamp)? */
function isPackedAac(u8) {
  let o = 0;
  if (u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) { // 'ID3'
    o = 10 + ((u8[6] & 0x7f) << 21 | (u8[7] & 0x7f) << 14 | (u8[8] & 0x7f) << 7 | (u8[9] & 0x7f));
  }
  return u8[o] === 0xff && (u8[o + 1] & 0xf6) === 0xf0;
}

/** Throws a readable error if the segment uses codecs mux.js can't remux. */
export function assertSupported(u8) {
  const types = probeTs(u8);
  if (types === null) {
    if (isPackedAac(u8)) return;
    throw new Error('Formato del segmento non riconosciuto (né TS né AAC).');
  }
  const bad = types.filter((t) => (VIDEO_TYPES[t] || AUDIO_TYPES[t]) && !SUPPORTED.has(t));
  if (bad.length) {
    const names = bad.map((t) => VIDEO_TYPES[t] || AUDIO_TYPES[t]).join(', ');
    throw new Error(`Codec non supportato nel TS: ${names} (solo H.264 + AAC).`);
  }
  if (!types.some((t) => SUPPORTED.has(t))) throw new Error('TS senza tracce H.264/AAC.');
}

/**
 * Stateful remuxer for one input: feed segments in order, get moof+mdat bytes back.
 * Original timestamps are kept (90 kHz clock shared by all inputs); FragmentMerger rebases them.
 */
export class TsRemuxer {
  constructor() {
    this.init = null;
    this.chunks = [];
    this.formatChanged = false;
    this.tx = new Transmuxer({ remux: true, keepOriginalTimestamps: true });
    this.tx.on('data', (seg) => {
      if (!this.init) this.init = seg.initSegment;
      else if (!sameBytes(this.init, seg.initSegment)) this.formatChanged = true;
      this.chunks.push(seg.data);
    });
  }

  /** @param {{ first?: boolean, discontinuity?: boolean }} opts */
  push(u8, { first = false, discontinuity = false } = {}) {
    if (first || discontinuity) assertSupported(u8);
    // Timestamps restart after a discontinuity: drop mux.js's DTS/rollover state (keeps original values).
    if (discontinuity) this.tx.setBaseMediaDecodeTime(0);
    this.tx.push(u8);
    this.tx.flush();
    if (this.formatChanged) throw new Error('Formato video/audio che cambia a metà stream: non supportato.');
    const out = concat(this.chunks);
    this.chunks = [];
    return out;
  }
}

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
