// Shared job plumbing (offscreen doc + Node tests): init segments and per-input segment sinks.
// An "input" is a media playlist shape: { segments: [{ uri, range, map, domain, key, ... }] },
// produced by the HLS parser or by the DASH resolver.

import { FragmentMerger, initsCompatible } from './mp4/merge.js';
import { TsRemuxer } from './ts.js';

const mapKey = (m) => `${m.uri}|${m.range?.offset}|${m.range?.length}`;

/**
 * One init per input: null for TS (mux.js makes it), else the init segment. Several distinct init
 * segments (discontinuities, DASH periods) are accepted only if codec-identical to the first.
 */
export async function loadInits(inputs, fetchMap) {
  return Promise.all(inputs.map(async (pl) => {
    const withMap = pl.segments.filter((s) => s.map).length;
    if (!withMap) return null;
    if (withMap !== pl.segments.length) throw new Error('Playlist che mescola segmenti TS e fMP4: non supportata.');
    const maps = [...new Map(pl.segments.map((s) => [mapKey(s.map), s.map])).values()];
    const bytes = await Promise.all(maps.map(fetchMap));
    if (bytes.slice(1).some((b) => !initsCompatible(bytes[0], b))) {
      throw new Error('Formato video/audio che cambia a metà stream: non supportato.');
    }
    return bytes[0];
  }));
}

/** (data, index) => Promise: feeds input `i`'s downloaded segments (in order) into the merger. */
export function segmentSink(merger, i, pl, remuxer = () => new TsRemuxer()) {
  const domainOf = (idx) => pl.segments[idx].domain ?? 0;
  if (pl.segments[0].map) {
    return (data, idx) => merger.push(i, data, pl.segments[idx].range?.offset ?? 0, domainOf(idx));
  }
  const remux = remuxer();
  return async (data, idx) => {
    const frag = await remux.push(data, { first: idx === 0, discontinuity: idx > 0 && domainOf(idx) !== domainOf(idx - 1) });
    if (!merger.hasInit(i) && remux.init) merger.setInit(i, remux.init);
    if (frag.length) await merger.push(i, frag, 0, domainOf(idx));
  };
}

export { FragmentMerger };
