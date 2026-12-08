// Generates HLS fixtures with the ffmpeg CLI (test tooling only, not shipped).
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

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

  // fMP4, single file + EXT-X-BYTERANGE.
  ff('fmp4-byterange', () => ['-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
    '-hls_segment_type', 'fmp4', '-hls_flags', 'single_file', 'index.m3u8']);
}
