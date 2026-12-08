import { parsePlaylist, ivFor, variantLabel } from '../src/m3u8.js';
import assert from 'node:assert/strict';
import { webcrypto as crypto } from 'node:crypto';

const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"
hi/index.m3u8`;
const m = parsePlaylist(master, 'https://cdn.example.com/v/master.m3u8');
assert.equal(m.type, 'master');
assert.equal(m.variants[0].uri, 'https://cdn.example.com/v/hi/index.m3u8');
assert.equal(variantLabel(m.variants[0]), '1080p · 5000 kbps');

const media = `#EXTM3U
#EXT-X-MEDIA-SEQUENCE:7
#EXT-X-KEY:METHOD=AES-128,URI="key.bin"
#EXTINF:6.0,
s0.ts
#EXTINF:4.5,
s1.ts
#EXT-X-ENDLIST`;
const p = parsePlaylist(media, 'https://cdn.example.com/v/hi/index.m3u8');
assert.equal(p.segments.length, 2);
assert.equal(p.segments[1].seq, 8);
assert.equal(p.duration, 10.5);
assert.ok(p.endList && !p.drm);
assert.equal(p.segments[0].key.uri, 'https://cdn.example.com/v/hi/key.bin');
assert.equal(ivFor(p.segments[1])[15], 8);

// AES-128 roundtrip with implicit IV
const raw = crypto.getRandomValues(new Uint8Array(16));
const key = await crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['encrypt', 'decrypt']);
const plain = new TextEncoder().encode('segment payload');
const enc = await crypto.subtle.encrypt({ name: 'AES-CBC', iv: ivFor(p.segments[1]) }, key, plain);
const dec = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivFor(p.segments[1]) }, key, enc);
assert.equal(new TextDecoder().decode(dec), 'segment payload');

const drm = parsePlaylist(`#EXTM3U
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"
#EXTINF:6,
a.ts`, 'https://x/y.m3u8');
assert.ok(drm.drm && !drm.endList);

const fmp4 = parsePlaylist(`#EXTM3U
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4,
#EXT-X-BYTERANGE:1000@0
main.mp4
#EXTINF:4,
#EXT-X-BYTERANGE:1200
main.mp4
#EXT-X-ENDLIST`, 'https://x/v/p.m3u8');
assert.equal(fmp4.map.uri, 'https://x/v/init.mp4');
assert.deepEqual(fmp4.segments[1].range, { length: 1200, offset: 1000 });
console.log('all tests passed');
