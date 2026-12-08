// Generates HLS fixtures with the ffmpeg CLI (test tooling only, not shipped).
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { boxes } from '../../src/mp4/box.js';

const SRC = ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'];
const ENC = ['-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k'];

export function makeFixtures(root, seconds = 20) {
  const ff = (dir, args) => {
    const out = join(root, dir);
    if (existsSync(join(out, 'index.m3u8'))) return;
    mkdirSync(out, { recursive: true });
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...SRC, '-t', String(seconds), ...ENC, ...args(out)], { cwd: out });
  };

  // TS, muxed A/V, AES-128.
  ff('ts-aes', (out) => {
    writeFileSync(join(out, 'enc.key'), Buffer.from('00112233445566778899aabbccddeeff', 'hex'));
    writeFileSync(join(out, 'keyinfo'), `enc.key\n${join(out, 'enc.key')}\n`);
    return ['-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_key_info_file', 'keyinfo', 'index.m3u8'];
  });

  // fMP4, demuxed: master (index.m3u8) + video playlist + separate AUDIO rendition.
  ff('fmp4-demuxed', () => ['-map', '0:v', '-map', '1:a', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
    '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4', '-hls_segment_filename', 'stream_%v/seg%d.m4s',
    '-master_pl_name', 'index.m3u8', '-var_stream_map', 'v:0,agroup:aud a:0,agroup:aud,default:yes', 'stream_%v/media.m3u8']);

  // Plain fragmented MP4 files (not HLS), one track each. Video uses absolute tfhd
  // base_data_offset (ffmpeg default), audio uses default-base-is-moof.
  ff('frag-files', () => {
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...SRC, '-t', String(seconds), ...ENC, '-map', '1:a',
      '-movflags', 'empty_moov+default_base_moof', '-frag_duration', '2000000', 'audio.mp4'], { cwd: join(root, 'frag-files') });
    writeFileSync(join(root, 'frag-files', 'index.m3u8'), '#EXTM3U\n'); // marks the fixture as generated
    return ['-map', '0:v', '-an', '-movflags', 'frag_keyframe+empty_moov', 'video.mp4'];
  });

  // TS muxed with B-frames (composition offsets), plain.
  ff('ts-bframes', () => ['-preset', 'veryfast', '-bf', '3', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', 'index.m3u8']);

  // TS demuxed: master (index.m3u8) + video-only TS + audio-only TS rendition.
  ff('ts-demuxed', () => ['-map', '0:v', '-map', '1:a', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
    '-hls_segment_filename', 'stream_%v/seg%d.ts', '-master_pl_name', 'index.m3u8',
    '-var_stream_map', 'v:0,agroup:aud a:0,agroup:aud,default:yes', 'stream_%v/media.m3u8']);

  // Unsupported codecs in TS: must be refused, not silently dropped.
  ff('ts-hevc', () => ['-c:v', 'libx265', '-x265-params', 'log-level=error', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', 'index.m3u8']);
  ff('ts-ac3', () => ['-c:a', 'ac3', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', 'index.m3u8']);

  // Discontinuities: two halves, the second with timestamps jumped by +500 s, joined by
  // EXT-X-DISCONTINUITY (and a second EXT-X-MAP for fMP4). `-size` variants change resolution
  // in the second half and must be refused.
  const half = seconds / 2;
  const joined = (dir, { fmp4, size2 = '640x360' }) => {
    const out = join(root, dir);
    if (existsSync(join(out, 'index.m3u8'))) return;
    mkdirSync(out, { recursive: true });
    const parts = [['a', 0, '640x360'], ['b', 500, size2]].map(([name, offset, size]) => {
      const src = ['-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=30`, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'];
      execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...src, '-t', String(half), ...ENC, '-output_ts_offset', String(offset),
        '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
        ...(fmp4 ? ['-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', `${name}_init.mp4`] : []),
        '-hls_segment_filename', `${name}%d.${fmp4 ? 'm4s' : 'ts'}`, `${name}.m3u8`], { cwd: out });
      return readFileSync(join(out, `${name}.m3u8`), 'utf8').split('\n')
        .filter((l) => l && !/^#EXT(M3U|-X-(VERSION|TARGETDURATION|MEDIA-SEQUENCE|PLAYLIST-TYPE|ENDLIST))/.test(l));
    });
    writeFileSync(join(out, 'index.m3u8'), ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:2', '#EXT-X-PLAYLIST-TYPE:VOD',
      ...parts[0], '#EXT-X-DISCONTINUITY', ...parts[1], '#EXT-X-ENDLIST', ''].join('\n'));
  };
  joined('ts-disc', { fmp4: false });
  joined('fmp4-disc', { fmp4: true });
  joined('ts-disc-resize', { fmp4: false, size2: '320x180' });
  joined('fmp4-disc-resize', { fmp4: true, size2: '320x180' });

  // ---------- DASH ----------
  const dash = (dir, extra, sizeSrc = SRC) => {
    const out = join(root, dir);
    if (existsSync(join(out, 'index.mpd'))) return out;
    mkdirSync(out, { recursive: true });
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...sizeSrc, '-t', String(seconds), ...ENC, ...extra, '-f', 'dash', '-seg_duration', '2',
      '-adaptation_sets', 'id=0,streams=v id=1,streams=a', 'index.mpd'], { cwd: out });
    return out;
  };
  // SegmentTemplate + @duration + $Number%05d$, two video representations (360p / 180p).
  dash('dash-number', ['-map', '0:v', '-map', '0:v', '-map', '1:a', '-s:v:1', '320x180', '-b:v:0', '800k', '-b:v:1', '300k',
    '-use_template', '1', '-use_timeline', '0']);
  // SegmentTemplate + SegmentTimeline + $Time$ (ts offset avoids ffmpeg's negative-time naming bug).
  dash('dash-timeline', ['-output_ts_offset', '10', '-use_template', '1', '-use_timeline', '1', '-media_seg_name', 'chunk-$RepresentationID$-$Time$.m4s']);

  // ContentProtection => DRM, must be refused.
  {
    const out = join(root, 'dash-drm');
    if (!existsSync(join(out, 'index.mpd'))) {
      mkdirSync(out, { recursive: true });
      const mpd = readFileSync(join(root, 'dash-number', 'index.mpd'), 'utf8')
        .replace('<Representation id="0"', '<ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>\n<Representation id="0"');
      writeFileSync(join(out, 'index.mpd'), mpd.replace('<Period', '<BaseURL>../dash-number/</BaseURL>\n<Period'));
    }
  }

  // Two periods, the second with timestamps jumped by +500 s.
  {
    const out = join(root, 'dash-periods');
    if (!existsSync(join(out, 'index.mpd'))) {
      mkdirSync(out, { recursive: true });
      const bodies = [['a', 0], ['b', 500]].map(([name, offset]) => {
        mkdirSync(join(out, name), { recursive: true });
        execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...SRC, '-t', String(half), ...ENC, '-output_ts_offset', String(offset), '-f', 'dash',
          '-seg_duration', '2', '-use_template', '1', '-use_timeline', '0', '-adaptation_sets', 'id=0,streams=v id=1,streams=a', 'index.mpd'], { cwd: join(out, name) });
        const mpd = readFileSync(join(out, name, 'index.mpd'), 'utf8');
        return mpd.slice(mpd.indexOf('<AdaptationSet'), mpd.lastIndexOf('</Period>'));
      });
      writeFileSync(join(out, 'index.mpd'), `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT${seconds}S" profiles="urn:mpeg:dash:profile:isoff-live:2011">
  <Period id="a" start="PT0S" duration="PT${half}S"><BaseURL>a/</BaseURL>${bodies[0]}</Period>
  <Period id="b" duration="PT${half}S"><BaseURL>b/</BaseURL>${bodies[1]}</Period>
</MPD>
`);
    }
  }

  // SegmentBase (sidx) and SegmentList (mediaRange) over single fragmented files.
  {
    const out = join(root, 'dash-sidx');
    if (!existsSync(join(out, 'index.mpd'))) {
      mkdirSync(out, { recursive: true });
      const run = (args) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...SRC, '-t', String(seconds), ...ENC, ...args], { cwd: out });
      run(['-map', '0:v', '-movflags', 'frag_keyframe+empty_moov+global_sidx+default_base_moof', '-frag_duration', '2000000', 'v.mp4']);
      run(['-map', '1:a', '-movflags', 'empty_moov+global_sidx+default_base_moof', '-frag_duration', '2000000', 'a.mp4']);
      const layout = (f) => {
        const top = [...boxes(new Uint8Array(readFileSync(join(out, f))))];
        const sidx = top.find((b) => b.type === 'sidx');
        const frags = [];
        top.forEach((b, i) => { if (b.type === 'moof') frags.push([b.offset, top[i + 1].offset + top[i + 1].size - 1]); });
        return { init: `0-${sidx.offset - 1}`, index: `${sidx.offset}-${sidx.offset + sidx.size - 1}`, frags };
      };
      const v = layout('v.mp4'), a = layout('a.mp4');
      const mpd = (seg) => `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT${seconds}S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4"><Representation id="v" codecs="avc1.42c01e" bandwidth="800000" width="640" height="360"><BaseURL>v.mp4</BaseURL>${seg(v)}</Representation></AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="it"><Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/><Representation id="a" codecs="mp4a.40.2" bandwidth="96000"><BaseURL>a.mp4</BaseURL>${seg(a)}</Representation></AdaptationSet>
  </Period>
</MPD>
`;
      writeFileSync(join(out, 'index.mpd'), mpd((l) => `<SegmentBase indexRange="${l.index}"><Initialization range="${l.init}"/></SegmentBase>`));
      writeFileSync(join(out, 'list.mpd'), mpd((l) => `<SegmentList timescale="1000" duration="2000"><Initialization range="${l.init}"/>${l.frags.map(([s, e]) => `<SegmentURL mediaRange="${s}-${e}"/>`).join('')}</SegmentList>`));
    }
  }

  // fMP4, single file + EXT-X-BYTERANGE.
  ff('fmp4-byterange', () => ['-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
    '-hls_segment_type', 'fmp4', '-hls_flags', 'single_file', 'index.m3u8']);
}

/**
 * Long HLS for the memory test: TS, video + separate audio rendition, ~1 Mbit/s video
 * (noise keeps the bitrate up), 6 s segments. 2 h ≈ 0.9 GB. Generated once, cached.
 */
export function makeLongFixture(root, seconds = 7200) {
  const out = join(root, `long-${seconds}`);
  if (existsSync(join(out, 'index.m3u8'))) return out;
  mkdirSync(out, { recursive: true });
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10,noise=alls=30:allf=t', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', String(seconds), '-map', '0:v', '-map', '1:a',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-pix_fmt', 'yuv420p', '-b:v', '1M', '-maxrate', '1M', '-bufsize', '2M',
    '-c:a', 'aac', '-b:a', '64k',
    '-f', 'hls', '-hls_time', '6', '-hls_playlist_type', 'vod', '-hls_segment_filename', 'stream_%v/seg%d.ts',
    '-master_pl_name', 'index.m3u8', '-var_stream_map', 'v:0,agroup:aud a:0,agroup:aud,default:yes', 'stream_%v/media.m3u8'], { cwd: out });
  return out;
}

/** Demo media for store screenshots: HLS fMP4 ladder (720p/480p/360p) + shared audio rendition. */
export function makeDemoFixture(root, seconds = 60) {
  const out = join(root, 'demo-ladder');
  if (existsSync(join(out, 'index.m3u8'))) return out;
  mkdirSync(out, { recursive: true });
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...SRC, '-t', String(seconds),
    '-map', '0:v', '-map', '0:v', '-map', '0:v', '-map', '1:a',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k',
    '-s:v:0', '1280x720', '-b:v:0', '2500k', '-s:v:1', '854x480', '-b:v:1', '1200k', '-s:v:2', '640x360', '-b:v:2', '700k',
    '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4',
    '-hls_fmp4_init_filename', 'init.mp4', '-hls_segment_filename', 'stream_%v/seg%d.m4s', '-master_pl_name', 'index.m3u8',
    '-var_stream_map', 'v:0,agroup:aud v:1,agroup:aud v:2,agroup:aud a:0,agroup:aud,default:yes', 'stream_%v/media.m3u8'], { cwd: out });
  return out;
}
