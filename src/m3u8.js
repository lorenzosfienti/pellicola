// Minimal HLS (RFC 8216) playlist parser. No deps.

export function parseAttrs(s) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(s))) out[m[1]] = m[2].replace(/^"|"$/g, '');
  return out;
}

const abs = (u, base) => new URL(u, base).href;

export function parsePlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines[0] !== '#EXTM3U') throw new Error('Not an M3U8 playlist');

  const pl = {
    type: 'media', variants: [], renditions: [], segments: [],
    map: null, endList: false, drm: false, mediaSequence: 0, duration: 0, discontinuitySequence: 0,
  };
  let pendingVariant = null, key = null, map = null, dur = 0;
  let byterange = null, lastRangeEnd = 0, disc = null;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pl.type = 'master';
      const a = parseAttrs(line.slice(18));
      pendingVariant = {
        bandwidth: +a.BANDWIDTH || 0,
        resolution: a.RESOLUTION || null,
        codecs: a.CODECS || null,
        audioGroup: a.AUDIO || null,
      };
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttrs(line.slice(13));
      pl.renditions.push({
        type: a.TYPE, groupId: a['GROUP-ID'], name: a.NAME, language: a.LANGUAGE || null,
        default: a.DEFAULT === 'YES', autoselect: a.AUTOSELECT === 'YES',
        uri: a.URI ? abs(a.URI, baseUrl) : null,
      });
    } else if (line.startsWith('#EXT-X-SESSION-KEY:') || line.startsWith('#EXT-X-KEY:')) {
      const a = parseAttrs(line.slice(line.indexOf(':') + 1));
      const fmt = (a.KEYFORMAT || 'identity').toLowerCase();
      if (a.METHOD === 'NONE') key = null;
      else if (a.METHOD === 'AES-128' && fmt === 'identity') {
        key = { method: 'AES-128', uri: abs(a.URI, baseUrl), iv: a.IV || null };
      } else {
        // SAMPLE-AES / FairPlay / Widevine / PlayReady: DRM, out of scope by design.
        pl.drm = true;
      }
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      pl.mediaSequence = parseInt(line.slice(22), 10) || 0;
    } else if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
      pl.discontinuitySequence = parseInt(line.slice(30), 10) || 0;
    } else if (line === '#EXT-X-DISCONTINUITY') {
      disc = (disc ?? pl.discontinuitySequence) + 1;
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseAttrs(line.slice(11));
      map = { uri: abs(a.URI, baseUrl), range: a.BYTERANGE ? parseRange(a.BYTERANGE, 0) : null };
      pl.map ??= map;
    } else if (line.startsWith('#EXTINF:')) {
      dur = parseFloat(line.slice(8)) || 0;
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      byterange = parseRange(line.slice(17), lastRangeEnd);
    } else if (line === '#EXT-X-ENDLIST') {
      pl.endList = true;
    } else if (!line.startsWith('#')) {
      const uri = abs(line, baseUrl);
      if (pendingVariant) {
        pl.variants.push({ ...pendingVariant, uri });
        pendingVariant = null;
      } else {
        const seq = pl.mediaSequence + pl.segments.length;
        // domain: discontinuity sequence number (timestamps may restart at each one).
        pl.segments.push({ uri, duration: dur, seq, key, range: byterange, map, domain: disc ?? pl.discontinuitySequence });
        pl.duration += dur;
        if (byterange) lastRangeEnd = byterange.offset + byterange.length;
        byterange = null; dur = 0;
      }
    }
  }
  if (pl.type === 'master') pl.variants.sort((a, b) => b.bandwidth - a.bandwidth);
  return pl;
}

function parseRange(s, defaultOffset) {
  const [len, off] = s.split('@');
  return { length: +len, offset: off !== undefined ? +off : defaultOffset };
}

/** 16-byte IV: explicit hex, or media sequence number big-endian (RFC 8216 §5.2). */
export function ivFor(segment) {
  const iv = new Uint8Array(16);
  if (segment.key?.iv) {
    const hex = segment.key.iv.replace(/^0x/i, '').padStart(32, '0');
    for (let i = 0; i < 16; i++) iv[i] = parseInt(hex.substr(i * 2, 2), 16);
  } else {
    new DataView(iv.buffer).setUint32(12, segment.seq);
  }
  return iv;
}

/** Audio rendition for a variant's group: DEFAULT=YES, else matching `lang`, else first with a URI. */
export function pickAudio(renditions, groupId, lang = null) {
  if (!groupId) return null;
  const group = renditions.filter((r) => r.type === 'AUDIO' && r.groupId === groupId && r.uri);
  const base = (l) => (l || '').toLowerCase().split('-')[0];
  return (lang && group.find((r) => base(r.language) === base(lang)))
    ?? group.find((r) => r.default) ?? group[0] ?? null;
}

export function variantLabel(v) {
  const h = v.resolution ? v.resolution.split('x')[1] + 'p' : null;
  const kbps = v.bandwidth ? Math.round(v.bandwidth / 1000) + ' kbps' : '';
  return [h, kbps].filter(Boolean).join(' · ');
}
