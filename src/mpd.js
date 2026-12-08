// Minimal MPEG-DASH (ISO/IEC 23009-1) MPD parser + segment resolver. No deps, no DOMParser
// (absent in service workers and Node). Produces the same "media playlist" shape as the HLS
// parser ({ segments: [{ uri, range, map, domain, duration }] }) so the download pipeline is shared.

import { boxes, view, versionFlags } from './mp4/box.js';

// ---------- XML ----------

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
  if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1));
  return ENTITIES[e] ?? m;
});
const local = (name) => name.slice(name.indexOf(':') + 1);

/** XML -> { name, attrs, children, text }. Namespace prefixes dropped from element names. */
export function parseXml(text) {
  const root = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/([^\s>]+)\s*>|<([^\s/>!?]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(text))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2]) { if (stack.length > 1) stack.pop(); }
    else if (m[3]) {
      const attrs = {};
      for (const a of m[4].matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = decode(a[2] ?? a[3]);
      const el = { name: local(m[3]), attrs, children: [], text: '' };
      top.children.push(el);
      if (!m[5]) stack.push(el);
    } else if (m[6]) top.text += decode(m[6]);
  }
  return root;
}

const kids = (el, name) => el?.children.filter((c) => c.name === name) ?? [];
const kid = (el, name) => kids(el, name)[0] ?? null;

// ---------- helpers ----------

/** ISO 8601 duration (PnDTnHnMnS) -> seconds. */
export function parseDuration(s) {
  if (!s) return null;
  const m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(s.trim());
  if (!m) return null;
  return (+(m[1] || 0)) * 86400 + (+(m[2] || 0)) * 3600 + (+(m[3] || 0)) * 60 + (+(m[4] || 0));
}

const parseRange = (s) => {
  if (!s) return null;
  const [a, b] = s.split('-').map(Number);
  return { offset: a, length: b - a + 1 };
};

const baseUrl = (el, parent) => {
  const b = kid(el, 'BaseURL');
  return b ? new URL(b.text.trim(), parent).href : parent;
};

/** $RepresentationID$, $Number$, $Bandwidth$, $Time$ with optional %0Nd; $$ -> $. */
export function fillTemplate(tpl, v) {
  return tpl.replace(/\$(RepresentationID|Number|Bandwidth|Time)(?:%0(\d+)d)?\$|\$\$/g, (m, id, w) => {
    if (m === '$$') return '$';
    const val = String(v[id]);
    return w ? val.padStart(+w, '0') : val;
  });
}

// Segment info is inherited Period -> AdaptationSet -> Representation: attributes merge (lower wins),
// child elements (SegmentTimeline, Initialization, SegmentURL, RepresentationIndex) come from the
// lowest level that has them.
function mergeSeg(levels, name) {
  const found = levels.map((l) => kid(l, name)).filter(Boolean);
  if (!found.length) return null;
  const attrs = Object.assign({}, ...found.map((f) => f.attrs));
  const childOf = (n) => [...found].reverse().find((f) => kid(f, n));
  return {
    attrs,
    timeline: kid(childOf('SegmentTimeline'), 'SegmentTimeline'),
    initialization: kid(childOf('Initialization'), 'Initialization'),
    urls: kids(childOf('SegmentURL'), 'SegmentURL'),
  };
}

const hasDrm = (...els) => els.some((e) => kid(e, 'ContentProtection'));

// ---------- MPD ----------

/**
 * Parse an MPD into { live, duration, periods: [{ index, start, duration, video: [rep], audio: [set] }] }.
 * rep: { id, bandwidth, width, height, codecs, mimeType, base, drm, levels, period }.
 */
export function parseMpd(text, url) {
  const mpd = kid(parseXml(text), 'MPD');
  if (!mpd) throw new Error('Non è un MPD DASH');
  const live = mpd.attrs.type === 'dynamic';
  const total = parseDuration(mpd.attrs.mediaPresentationDuration);
  const mpdBase = baseUrl(mpd, url);

  const periodEls = kids(mpd, 'Period');
  if (periodEls.some((p) => p.attrs['xlink:href'] || p.attrs.href)) throw new Error('Period remoti (xlink) non supportati.');
  const periods = [];
  periodEls.forEach((p, index) => {
    const prev = periods[index - 1];
    const start = parseDuration(p.attrs.start) ?? (prev ? prev.start + (prev.duration ?? 0) : 0);
    periods.push({ el: p, index, start, duration: parseDuration(p.attrs.duration) });
  });
  periods.forEach((p, i) => {
    p.duration ??= i + 1 < periods.length ? periods[i + 1].start - p.start : (total != null ? total - p.start : null);
  });

  for (const period of periods) {
    const pBase = baseUrl(period.el, mpdBase);
    period.video = [];
    period.audio = [];
    for (const as of kids(period.el, 'AdaptationSet')) {
      const asBase = baseUrl(as, pBase);
      const reps = kids(as, 'Representation').map((r) => {
        const a = { ...as.attrs, ...r.attrs };
        const mime = a.mimeType || '';
        const type = (a.contentType || mime.split('/')[0] || (a.codecs?.startsWith('mp4a') ? 'audio' : '')).toLowerCase();
        return {
          id: r.attrs.id, type, mimeType: mime, codecs: a.codecs || null,
          bandwidth: +a.bandwidth || 0, width: +a.width || 0, height: +a.height || 0,
          lang: as.attrs.lang || null,
          base: baseUrl(r, asBase), drm: hasDrm(as, r),
          levels: [period.el, as, r], period,
        };
      });
      const type = reps[0]?.type;
      if (type === 'video') period.video.push(...reps);
      else if (type === 'audio') {
        const role = kids(as, 'Role').map((x) => x.attrs.value);
        period.audio.push({ lang: as.attrs.lang || null, main: role.includes('main'), reps: reps.sort((x, y) => y.bandwidth - x.bandwidth) });
      }
    }
    period.video.sort((x, y) => y.bandwidth - x.bandwidth);
  }
  return { live, duration: total, periods: periods.map(({ el, ...rest }) => rest) };
}

export function repLabel(r) {
  return [r.height ? `${r.height}p` : null, r.bandwidth ? `${Math.round(r.bandwidth / 1000)} kbps` : null].filter(Boolean).join(' · ');
}

// ---------- segments ----------

/** Parse sidx box(es) in `u8` (fetched from absolute offset `at`): absolute byte ranges + durations. */
export function parseSidx(u8, at) {
  for (const b of boxes(u8)) {
    if (b.type !== 'sidx') continue;
    const p = b.payload, dv = view(p);
    const { version } = versionFlags(p);
    const timescale = dv.getUint32(8);
    let o = version === 0 ? 20 : 28;
    const firstOffset = version === 0 ? dv.getUint32(16) : Number(dv.getBigUint64(20));
    const count = dv.getUint16(o + 2);
    o += 4;
    let pos = at + b.offset + b.size + firstOffset;
    const refs = [];
    for (let i = 0; i < count; i++, o += 12) {
      const word = dv.getUint32(o);
      const size = word & 0x7fffffff;
      refs.push({ hierarchical: !!(word >>> 31), range: { offset: pos, length: size }, duration: dv.getUint32(o + 4) / timescale });
      pos += size;
    }
    return refs;
  }
  throw new Error('sidx non trovato in indexRange');
}

/**
 * Resolve a representation into { map, segments } (HLS-playlist shape). `fetchRange(url, range)`
 * is only used for SegmentBase (to read the sidx). `domain` tags segments with the period index.
 */
export async function resolveSegments(rep, fetchRange, domain = rep.period.index) {
  const tpl = mergeSeg(rep.levels, 'SegmentTemplate');
  const list = mergeSeg(rep.levels, 'SegmentList');
  const base = mergeSeg(rep.levels, 'SegmentBase');
  const vars = { RepresentationID: rep.id, Bandwidth: rep.bandwidth };
  const seg = (uri, range, duration, map) => ({ uri, range, duration, map, domain });

  if (tpl) {
    const a = tpl.attrs;
    const ts = +a.timescale || 1;
    const startNumber = a.startNumber != null ? +a.startNumber : 1;
    const pto = +a.presentationTimeOffset || 0;
    const map = a.initialization ? { uri: new URL(fillTemplate(a.initialization, vars), rep.base).href, range: null } : null;
    if (!map) throw new Error('SegmentTemplate senza initialization: non supportato.');
    const media = (number, time) => new URL(fillTemplate(a.media, { ...vars, Number: number, Time: time }), rep.base).href;
    const out = [];
    if (tpl.timeline) {
      const end = rep.period.duration != null ? pto + rep.period.duration * ts : Infinity;
      const S = kids(tpl.timeline, 'S');
      let t = 0, n = startNumber;
      S.forEach((s, i) => {
        if (s.attrs.t != null) t = +s.attrs.t;
        const d = +s.attrs.d;
        let r = +(s.attrs.r ?? 0);
        if (r < 0) {
          const next = S[i + 1]?.attrs.t != null ? +S[i + 1].attrs.t : end;
          if (!Number.isFinite(next)) throw new Error('SegmentTimeline con r=-1 senza durata nota.');
          r = Math.ceil((next - t) / d) - 1;
        }
        for (let k = 0; k <= r; k++, t += d, n++) out.push(seg(media(n, t), null, d / ts, map));
      });
    } else {
      const d = +a.duration;
      if (!d) throw new Error('SegmentTemplate senza duration né SegmentTimeline.');
      if (rep.period.duration == null) throw new Error('Durata del Period sconosciuta.');
      const count = Math.ceil((rep.period.duration * ts) / d - 1e-9);
      for (let k = 0; k < count; k++) out.push(seg(media(startNumber + k, pto + k * d), null, d / ts, map));
    }
    return { map, segments: out };
  }

  if (list) {
    const ts = +list.attrs.timescale || 1;
    const init = list.initialization;
    const map = init ? { uri: new URL(init.attrs.sourceURL || '', rep.base).href, range: parseRange(init.attrs.range) } : null;
    if (!map) throw new Error('SegmentList senza Initialization: non supportato.');
    const d = (+list.attrs.duration || 0) / ts;
    return { map, segments: list.urls.map((u) => seg(new URL(u.attrs.media || '', rep.base).href, parseRange(u.attrs.mediaRange), d, map)) };
  }

  if (base) {
    const index = parseRange(base.attrs.indexRange);
    if (!index) throw new Error('SegmentBase senza indexRange: non supportato.');
    const initRange = parseRange(base.initialization?.attrs.range) ?? { offset: 0, length: index.offset };
    const map = { uri: rep.base, range: initRange };
    const expand = async (range) => {
      const refs = parseSidx(await fetchRange(rep.base, range), range.offset);
      const out = [];
      for (const r of refs) out.push(...(r.hierarchical ? await expand(r.range) : [seg(rep.base, r.range, r.duration, map)]));
      return out;
    };
    return { map, segments: await expand(index) };
  }

  // Single-segment representation: the BaseURL is a whole (non-fragmented) file. Not supported:
  // the pipeline expects fragments.
  throw new Error('Representation senza SegmentTemplate/List/Base: non supportata.');
}

// ---------- selection ----------

const closest = (reps, want) => [...reps].sort((a, b) =>
  Math.abs(a.height - want.height) - Math.abs(b.height - want.height) || Math.abs(a.bandwidth - want.bandwidth) - Math.abs(b.bandwidth - want.bandwidth))[0];

function pickAudioSet(sets, lang) {
  return (lang && sets.find((s) => s.lang === lang)) ?? sets.find((s) => s.main) ?? sets[0] ?? null;
}

/**
 * Representations to download: chosen video (by id in the first period, closest match in later
 * periods) + best audio, per period. Returns [videoReps, audioReps] (either may be empty).
 */
export function selectReps(model, videoId) {
  if (model.live) throw new Error('Stream live: registrazione non supportata.');
  const first = model.periods[0];
  if (!first) throw new Error('MPD senza Period.');
  const want = first.video.find((r) => r.id === videoId) ?? first.video[0];
  let lang = null;
  const video = [], audio = [];
  for (const p of model.periods) {
    if (want && p.video.length) video.push(p === first ? want : closest(p.video, want));
    const set = pickAudioSet(p.audio, lang);
    if (set) { lang ??= set.lang; audio.push(set.reps[0]); }
  }
  const all = [...video, ...audio];
  if (!all.length) throw new Error('MPD senza tracce video/audio.');
  if (all.some((r) => r.drm)) throw new Error('Contenuto protetto da DRM: non supportato.');
  if (all.some((r) => /webm/i.test(r.mimeType))) throw new Error('DASH WebM non supportato (solo MP4).');
  return [video, audio].filter((x) => x.length);
}

/** Resolve selected reps into pipeline inputs: one input per track type, periods as domains. */
export async function dashInputs(model, videoId, fetchRange) {
  return Promise.all(selectReps(model, videoId).map(async (reps) => {
    const parts = await Promise.all(reps.map((r) => resolveSegments(r, fetchRange)));
    return { type: 'media', endList: true, drm: false, segments: parts.flatMap((p) => p.segments) };
  }));
}
