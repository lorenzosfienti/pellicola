import { parsePlaylist, variantLabel } from './m3u8.js';
import { parseMpd, selectReps, repLabel } from './mpd.js';

// ---------- Config ----------
// Chrome Web Store policy: no downloading from YouTube. Hard-blocked.
const BLOCKED_HOSTS = [/(^|\.)youtube\.com$/, /(^|\.)googlevideo\.com$/, /(^|\.)youtube-nocookie\.com$/];
const MIN_PROGRESSIVE_BYTES = 512 * 1024;
const RE_HLS_URL = /\.m3u8(\?|#|$)/i;
const RE_DASH_URL = /\.mpd(\?|#|$)/i;
const RE_SEGMENT = /\.(ts|m4s|m4f|cmfv|cmfa)(\?|#|$)/i;
const RE_HLS_CT = /mpegurl/i;
const RE_DASH_CT = /dash\+xml/i;
const RE_AV_CT = /^(video|audio)\//i;

// ---------- Per-tab store (survives SW restarts) ----------
const k = (tabId) => `tab:${tabId}`;
async function getItems(tabId) {
  return (await chrome.storage.session.get(k(tabId)))[k(tabId)] ?? [];
}
let writeChain = Promise.resolve(); // serialize read-modify-write
function mutate(tabId, fn) {
  writeChain = writeChain.then(async () => {
    const items = fn(await getItems(tabId));
    await chrome.storage.session.set({ [k(tabId)]: items });
    const visible = items.filter((i) => !i.hidden).length;
    chrome.action.setBadgeText({ tabId, text: visible ? String(visible) : '' }).catch(() => {});
  }).catch(console.error);
  return writeChain;
}
const clearTab = (tabId) => chrome.storage.session.remove(k(tabId))
  .then(() => chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {}));

chrome.action.setBadgeBackgroundColor({ color: '#e63946' });
chrome.tabs.onRemoved.addListener(clearTab);
chrome.tabs.onUpdated.addListener((tabId, info) => { if (info.url) clearTab(tabId); });

// ---------- Detection ----------
const header = (h, name) => h?.find((x) => x.name.toLowerCase() === name)?.value;
const isBlocked = (url) => { try { return BLOCKED_HOSTS.some((r) => r.test(new URL(url).hostname)); } catch { return false; } };

chrome.webRequest.onHeadersReceived.addListener(
  (d) => { onResponse(d).catch(console.error); },
  { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'other', 'object'] },
  ['responseHeaders'],
);

async function onResponse(d) {
  if (d.tabId < 0 || d.statusCode >= 400) return;
  if (isBlocked(d.url) || (d.initiator && isBlocked(d.initiator))) return;

  const ct = (header(d.responseHeaders, 'content-type') || '').split(';')[0].trim();
  let kind = null;
  if (RE_HLS_URL.test(d.url) || RE_HLS_CT.test(ct)) kind = 'hls';
  else if (RE_DASH_URL.test(d.url) || RE_DASH_CT.test(ct)) kind = 'dash';
  else if (RE_AV_CT.test(ct) && !RE_SEGMENT.test(d.url)) kind = 'progressive';
  if (!kind) return;

  const tab = await chrome.tabs.get(d.tabId).catch(() => null);
  if (!tab || isBlocked(tab.url)) return;

  const item = {
    id: crypto.randomUUID(), kind, url: d.url, contentType: ct,
    pageUrl: tab.url, pageTitle: tab.title || 'video', detectedAt: Date.now(),
  };

  if (kind === 'progressive') {
    const range = header(d.responseHeaders, 'content-range'); // bytes 0-1/12345
    const size = range ? +range.split('/')[1] : +header(d.responseHeaders, 'content-length');
    if (!size || size < MIN_PROGRESSIVE_BYTES) return;
    item.size = size;
    item.label = `${ct || 'media'} · ${(size / 1048576).toFixed(1)} MB`;
  }

  if (kind === 'hls') {
    try {
      const pl = parsePlaylist(await (await fetch(d.url)).text(), d.url);
      item.drm = pl.drm;
      if (pl.type === 'master') {
        item.variants = pl.variants.map((v) => ({ uri: v.uri, label: variantLabel(v), audioGroup: v.audioGroup }));
        item.demuxedAudio = pl.renditions.some((r) => r.type === 'AUDIO' && r.uri);
        item.label = `HLS · ${item.variants.length} qualità`;
      } else {
        item.live = !pl.endList;
        item.label = `HLS · ${fmtDur(pl.duration)}${item.live ? ' · LIVE' : ''}`;
      }
    } catch (e) { item.label = 'HLS'; item.error = String(e.message || e); }
  }

  if (kind === 'dash') {
    try {
      const model = parseMpd(await (await fetch(d.url)).text(), d.url);
      item.live = model.live;
      const first = model.periods[0];
      item.variants = (first?.video ?? []).map((r) => ({ uri: r.id, label: repLabel(r) }));
      try { if (!model.live) selectReps(model, null); } catch (e) { if (/DRM/.test(e.message)) item.drm = true; else item.error = e.message; }
      const dur = model.duration != null ? ` · ${fmtDur(model.duration)}` : '';
      item.label = `DASH · ${item.variants.length || 'solo audio'}${item.variants.length ? ' qualità' : ''}${dur}${item.live ? ' · LIVE' : ''}`;
    } catch (e) { item.label = 'DASH'; item.error = String(e.message || e); }
  }

  await mutate(d.tabId, (items) => {
    if (items.some((i) => i.url === item.url)) return items;
    // Hide media playlists already reachable via a detected master.
    const childUrls = new Set(items.flatMap((i) => i.variants?.map((v) => v.uri) ?? []));
    if (item.kind === 'hls' && childUrls.has(item.url)) item.hidden = true;
    if (item.variants) for (const i of items) if (item.variants.some((v) => v.uri === i.url)) i.hidden = true;
    return [...items, item];
  });
}

const fmtDur = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

// ---------- Offscreen doc (long-running HLS jobs) ----------
let creating = null;
async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument?.()) return;
  creating ??= chrome.offscreen.createDocument({
    url: 'src/offscreen.html', reasons: ['BLOBS'],
    justification: 'Download HLS segments and assemble them into a single file on disk (OPFS)',
  }).finally(() => { creating = null; });
  await creating;
}

// Send Referer/Origin of the source page on extension-initiated requests to the media host.
let ruleSeq = 1000;
async function addHeaderRule(item, mediaUrls) {
  const id = ruleSeq++;
  await chrome.declarativeNetRequest.updateSessionRules({
    addRules: [{
      id, priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'referer', operation: 'set', value: item.pageUrl },
          { header: 'origin', operation: 'set', value: new URL(item.pageUrl).origin },
        ],
      },
      condition: {
        tabIds: [chrome.tabs.TAB_ID_NONE],
        initiatorDomains: [chrome.runtime.id],
        requestDomains: [...new Set(mediaUrls.map((u) => new URL(u).hostname))],
      },
    }],
  });
  return id;
}

// ---------- Jobs ----------
const jobs = new Map(); // jobId -> { ruleId, filename }
const safeName = (s) => s.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'video';

async function startDownload(item, variantUri) {
  if (item.drm) throw new Error('Contenuto protetto da DRM: non supportato.');
  const base = safeName(item.pageTitle);

  if (item.kind === 'progressive') {
    const ext = (item.contentType.split('/')[1] || 'mp4').replace('mpeg', 'mp3').replace('quicktime', 'mov');
    await chrome.downloads.download({ url: item.url, filename: `${base}.${ext}`, saveAs: false });
    return { direct: true };
  }
  if (item.kind === 'hls' || item.kind === 'dash') {
    if (item.live) throw new Error('Stream live: registrazione non supportata.');
    await ensureOffscreen();
    const jobId = crypto.randomUUID();
    // HLS: variant playlist URL. DASH: video Representation id.
    const variant = variantUri || item.variants?.[0]?.uri || (item.kind === 'hls' ? item.url : null);
    const hosts = item.kind === 'hls' && variant ? [item.url, variant] : [item.url];
    const ruleId = await addHeaderRule(item, hosts);
    jobs.set(jobId, { ruleId, filename: base });
    chrome.runtime.sendMessage({ to: 'offscreen', type: 'job-start', kind: item.kind, jobId, url: item.url, variantUri: variant });
    return { jobId };
  }
  throw new Error('Formato non ancora supportato.');
}

async function finishJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) return;
  jobs.delete(jobId);
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [job.ruleId] }).catch(() => {});
  maybeCloseOffscreen();
}

// downloadId -> jobId of OPFS-backed blob downloads still being copied (survives SW restarts).
const PENDING = 'pendingDownloads';
const getPending = async () => (await chrome.storage.session.get(PENDING))[PENDING] ?? {};
const setPending = (p) => chrome.storage.session.set({ [PENDING]: p });

// Closing the offscreen doc revokes its blob URLs: wait for running jobs and in-flight copies.
function maybeCloseOffscreen() {
  setTimeout(async () => {
    if (jobs.size || Object.keys(await getPending()).length) return;
    chrome.offscreen.closeDocument().catch(() => {});
  }, 60_000);
}

chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state || delta.state.current === 'in_progress') return;
  const pending = await getPending();
  const jobId = pending[delta.id];
  if (!jobId) return;
  delete pending[delta.id];
  await setPending(pending);
  chrome.runtime.sendMessage({ to: 'offscreen', type: 'release', jobId }).catch(() => {});
  maybeCloseOffscreen();
});

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.to !== 'background') return;
  (async () => {
    switch (msg.type) {
      case 'list': return (await getItems(msg.tabId)).filter((i) => !i.hidden);
      case 'download': return startDownload(msg.item, msg.variantUri);
      case 'cancel':
        chrome.runtime.sendMessage({ to: 'offscreen', type: 'job-cancel', jobId: msg.jobId });
        return finishJob(msg.jobId);
      case 'job-done': {
        const job = jobs.get(msg.jobId);
        try {
          const id = await chrome.downloads.download({ url: msg.blobUrl, filename: `${job?.filename ?? 'video'}.${msg.ext}` });
          await setPending({ ...(await getPending()), [id]: msg.jobId });
          // Tiny files may finish before the pending entry exists: settle them here.
          const [d] = await chrome.downloads.search({ id });
          if (d && d.state !== 'in_progress') {
            const { [id]: _, ...rest } = await getPending();
            await setPending(rest);
            chrome.runtime.sendMessage({ to: 'offscreen', type: 'release', jobId: msg.jobId }).catch(() => {});
          }
        } catch (e) {
          chrome.runtime.sendMessage({ to: 'offscreen', type: 'release', jobId: msg.jobId }).catch(() => {});
          throw e;
        }
        return finishJob(msg.jobId);
      }
      case 'job-error': return finishJob(msg.jobId);
    }
  })().then((r) => reply({ ok: true, data: r }), (e) => reply({ ok: false, error: String(e.message || e) }));
  return true;
});
