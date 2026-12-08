// DASH: MPD parsing/resolution (unit) + full pipeline on ffmpeg-generated DASH (needs ffmpeg).
import { parseXml, parseDuration, fillTemplate, parseMpd, selectReps, dashInputs, repLabel } from '../src/mpd.js';
import { makeFixtures } from './e2e/fixtures.mjs';
import { hasFfmpeg, mergeToFile, check, rawDelta, dashLocalInputs } from './helpers.mjs';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { setLang } from '../src/i18n.js';

setLang('it'); // assertions below match the Italian messages

// ---------- unit ----------
assert.equal(parseDuration('PT1H2M3.5S'), 3723.5);
assert.equal(parseDuration('P1DT0.5S'), 86400.5);
assert.equal(parseDuration('PT0S'), 0);
assert.equal(fillTemplate('s-$RepresentationID$-$Number%05d$-$Time$-$Bandwidth$$$.m4s', { RepresentationID: 'v1', Number: 7, Time: 90000, Bandwidth: 5e5 }), 's-v1-00007-90000-500000$.m4s');
{
  const x = parseXml('<?xml version="1.0"?><!-- c --><a:Root x="1 &amp; 2"><B>text<![CDATA[ <raw> ]]></B><C/></a:Root>');
  const root = x.children[0];
  assert.equal(root.name, 'Root');
  assert.equal(root.attrs.x, '1 & 2');
  assert.equal(root.children[0].text, 'text <raw> ');
  assert.equal(root.children[1].name, 'C');
}
{
  // Inheritance (template on AdaptationSet), nested BaseURL, timeline r=-1, presentationTimeOffset.
  const mpd = `<MPD type="static" mediaPresentationDuration="PT10S"><BaseURL>https://cdn.example/v/</BaseURL>
    <Period><BaseURL>p1/</BaseURL>
      <AdaptationSet mimeType="video/mp4">
        <SegmentTemplate timescale="1000" presentationTimeOffset="5000" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Time$.m4s">
          <SegmentTimeline><S t="5000" d="4000" r="-1"/></SegmentTimeline>
        </SegmentTemplate>
        <Representation id="hi" bandwidth="3000000" height="720"/>
        <Representation id="lo" bandwidth="800000" height="360"><BaseURL>low/</BaseURL></Representation>
      </AdaptationSet>
      <AdaptationSet mimeType="audio/mp4" lang="en"><Representation id="a" bandwidth="128000"><SegmentTemplate timescale="1" duration="4" initialization="a/i.mp4" media="a/$Number$.m4s"/></Representation></AdaptationSet>
      <AdaptationSet mimeType="audio/mp4" lang="it"><Role value="main"/><Representation id="a-it" bandwidth="96000"><SegmentTemplate timescale="1" duration="4" startNumber="0" initialization="i.mp4" media="$Number$.m4s"/></Representation></AdaptationSet>
    </Period></MPD>`;
  const m = parseMpd(mpd, 'https://cdn.example/manifest.mpd');
  assert.deepEqual(m.periods[0].video.map(repLabel), ['720p · 3000 kbps', '360p · 800 kbps']);
  const [[v], [a]] = selectReps(m, 'lo');
  assert.equal(v.id, 'lo');
  assert.equal(a.id, 'a-it', 'Role=main preferita');
  const [vin, ain] = await dashInputs(m, 'lo', () => { throw new Error('no fetch'); });
  assert.deepEqual(vin.segments.map((s) => s.uri), ['https://cdn.example/v/p1/low/lo/5000.m4s', 'https://cdn.example/v/p1/low/lo/9000.m4s', 'https://cdn.example/v/p1/low/lo/13000.m4s']);
  assert.equal(vin.segments[0].map.uri, 'https://cdn.example/v/p1/low/lo/init.mp4');
  assert.deepEqual(ain.segments.map((s) => s.uri.split('/').pop()), ['0.m4s', '1.m4s', '2.m4s']);
  assert.throws(() => selectReps(parseMpd(mpd.replace('type="static"', 'type="dynamic"'), 'https://x/'), null), /live/);
  console.log('ok mpd unit');
}

if (!hasFfmpeg()) {
  console.log('dash: SKIP integrazione (ffmpeg/ffprobe non trovati)');
  process.exit(0);
}

// ---------- integration ----------
const SECONDS = 20;
const FIX = resolve(import.meta.dirname, 'fixtures/out');
const OUT = join(FIX, 'merged');
mkdirSync(OUT, { recursive: true });
makeFixtures(FIX, SECONDS);

const inputsFor = dashLocalInputs;

for (const [name, mpd, videoId, height] of [
  ['dash-number', 'dash-number/index.mpd', '0', 360],
  ['dash-number 180p', 'dash-number/index.mpd', '1', 180],
  ['dash-timeline', 'dash-timeline/index.mpd', null, 360],
  ['dash-sidx (SegmentBase)', 'dash-sidx/index.mpd', null, 360],
  ['dash-sidx (SegmentList)', 'dash-sidx/list.mpd', null, 360],
  ['dash-periods', 'dash-periods/index.mpd', null, 360],
]) {
  const file = join(OUT, `${name.replace(/[^a-z0-9]+/gi, '-')}.mp4`);
  const inputs = await inputsFor(join(FIX, mpd), videoId);
  await mergeToFile(inputs, file);
  check(name, file, SECONDS, undefined, { delta: rawDelta(inputs, OUT) });
  const h = JSON.parse((await import('node:child_process')).execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=height', '-of', 'json', file])).streams[0].height;
  assert.equal(h, height, `${name}: altezza`);
}

await assert.rejects(inputsFor(join(FIX, 'dash-drm/index.mpd'), null), /DRM/);
console.log('ok dash-drm refused');

console.log('dash: all tests passed');
