// Minimal ISO-BMFF box reader/writer. Works on Uint8Array views, never copies sample data.

const te = new TextEncoder();

export const fourcc = (u8, o) => String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
export const view = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

/** Iterate top-level boxes of `u8`. Each box: { type, offset, size, hdr, bytes, payload }. */
export function* boxes(u8) {
  const dv = view(u8);
  let o = 0;
  while (o + 8 <= u8.length) {
    let size = dv.getUint32(o);
    let hdr = 8;
    if (size === 1) { size = Number(dv.getBigUint64(o + 8)); hdr = 16; }
    else if (size === 0) size = u8.length - o;
    const type = fourcc(u8, o + 4);
    if (size < hdr || o + size > u8.length) throw new Error(`MP4 non valido: box '${type}' troncato`);
    yield { type, offset: o, size, hdr, bytes: u8.subarray(o, o + size), payload: u8.subarray(o + hdr, o + size) };
    o += size;
  }
}

export const children = (box) => [...boxes(box.payload)];
export const child = (box, type) => children(box).find((b) => b.type === type);
export const allChildren = (box, type) => children(box).filter((b) => b.type === type);

export function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Build a box from payload parts. */
export function box(type, ...parts) {
  const payload = concat(parts);
  const out = new Uint8Array(8 + payload.length);
  view(out).setUint32(0, out.length);
  out.set(te.encode(type), 4);
  out.set(payload, 8);
  return out;
}

/** Full-box header: version (8) + flags (24). */
export function fullHeader(version, flags) {
  const h = new Uint8Array(4);
  view(h).setUint32(0, ((version & 0xff) << 24) | (flags & 0xffffff));
  return h;
}

export const versionFlags = (payload) => {
  const v = view(payload).getUint32(0);
  return { version: v >>> 24, flags: v & 0xffffff };
};

/** Fixed-size big-endian fields: [['u32', x], ['u64', x], ['i32', x], ['u16', x], ['u8', x]]. */
export function fields(list) {
  const sizes = { u8: 1, u16: 2, u32: 4, i32: 4, u64: 8 };
  const out = new Uint8Array(list.reduce((n, [t]) => n + sizes[t], 0));
  const dv = view(out);
  let o = 0;
  for (const [t, v] of list) {
    if (t === 'u8') dv.setUint8(o, v);
    else if (t === 'u16') dv.setUint16(o, v);
    else if (t === 'u32') dv.setUint32(o, v);
    else if (t === 'i32') dv.setInt32(o, v);
    else dv.setBigUint64(o, BigInt(v));
    o += sizes[t];
  }
  return out;
}

const DRM_TYPES = ['encv', 'enca', 'sinf', 'tenc', 'pssh', 'senc'].map((t) => te.encode(t));

/** Cheap DRM sniff: any protection-related 4CC in the bytes (init segments are small). */
export function hasDrmBoxes(u8) {
  for (let i = 4; i + 4 <= u8.length; i++) {
    for (const t of DRM_TYPES) {
      if (u8[i] === t[0] && u8[i + 1] === t[1] && u8[i + 2] === t[2] && u8[i + 3] === t[3]) return true;
    }
  }
  return false;
}
