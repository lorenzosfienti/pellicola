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

  // fMP4, single file + EXT-X-BYTERANGE.
  ff('fmp4-byterange', () => ['-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
    '-hls_segment_type', 'fmp4', '-hls_flags', 'single_file', 'index.m3u8']);
}
