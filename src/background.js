import { parsePlaylist, variantLabel } from './m3u8.js';
import { parseMpd, selectReps, repLabel } from './mpd.js';
import { t } from './i18n.js';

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
  .then(() => chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {}))
  .then(() => updateJobs((all) => { for (const [id, j] of Object.entries(all)) if (j.tabId === tabId && !ACTIVE.includes(j.state)) delete all[id]; }));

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
  }

  if (kind === 'hls') {
    try {
      const pl = parsePlaylist(await (await fetch(d.url)).text(), d.url);
      item.drm = pl.drm;
      if (pl.type === 'master') {
        item.variants = pl.variants.map((v) => ({ uri: v.uri, label: variantLabel(v), audioGroup: v.audioGroup }));
        item.demuxedAudio = pl.renditions.some((r) => r.type === 'AUDIO' && r.uri);
      } else {
        item.live = !pl.endList;
        item.duration = pl.duration;
      }
    } catch (e) { item.error = String(e.message || e); }
  }

  if (kind === 'dash') {
    try {
      const model = parseMpd(await (await fetch(d.url)).text(), d.url);
      item.live = model.live;
      const first = model.periods[0];
      item.variants = (first?.video ?? []).map((r) => ({ uri: r.id, label: repLabel(r) }));
      try { if (!model.live) selectReps(model, null); } catch (e) { if (e.code === 'drm') item.drm = true; else item.error = e.message; }
      item.duration = model.duration;
    } catch (e) { item.error = String(e.message || e); }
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
// jobId -> { tabId, url, variant, filename, ruleId, state: running|saving|done|error, done, total, bytes, error }.
// saving: the MP4 is complete in OPFS and chrome.downloads is copying it to disk. Only a
// "complete" download makes the job done; an interrupted one (rejected, cancelled, disk full)
// is an error, never a saved file.
// Kept in session storage so a reopened popup can show running downloads and so a service
// worker restart doesn't lose the file name or the header rule to remove.
const JOBS = 'jobs';
const ACTIVE = ['running', 'saving'];
const getJobs = async () => (await chrome.storage.session.get(JOBS))[JOBS] ?? {};
let jobsChain = Promise.resolve();
function updateJobs(fn) {
  jobsChain = jobsChain.then(async () => {
    const all = await getJobs();
    const r = fn(all);
    await chrome.storage.session.set({ [JOBS]: all });
    return r;
  });
  return jobsChain;
}
const runningJobs = async () => Object.values(await getJobs()).filter((j) => j.state === 'running').length;
// Progress arrives per segment: keep the latest in memory, persist at most twice a second.
const progress = new Map();
let progressTimer = null;
function noteProgress(m) {
  progress.set(m.jobId, m);
  progressTimer ??= setTimeout(() => {
    progressTimer = null;
    const batch = [...progress.values()];
    progress.clear();
    updateJobs((all) => { for (const p of batch) if (all[p.jobId]?.state === 'running') Object.assign(all[p.jobId], { done: p.done, total: p.total, bytes: p.bytes }); });
  }, 500);
}
const safeName = (s) => s.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'video';

async function startDownload(item, variantUri, tabId) {
  if (item.drm) throw new Error(t('drm'));
  const base = safeName(item.pageTitle);

  if (item.kind === 'progressive') {
    const ext = (item.contentType.split('/')[1] || 'mp4').replace('mpeg', 'mp3').replace('quicktime', 'mov');
    await chrome.downloads.download({ url: item.url, filename: `${base}.${ext}`, saveAs: false });
    return { direct: true };
  }
  if (item.kind === 'hls' || item.kind === 'dash') {
    if (item.live) throw new Error(t('live'));
    await ensureOffscreen();
    const jobId = crypto.randomUUID();
    // HLS: variant playlist URL. DASH: video Representation id.
    const variant = variantUri || item.variants?.[0]?.uri || (item.kind === 'hls' ? item.url : null);
    const hosts = item.kind === 'hls' && variant ? [item.url, variant] : [item.url];
    const ruleId = await addHeaderRule(item, hosts);
    const label = [item.kind.toUpperCase(), item.variants?.find((v) => v.uri === variant)?.label].filter(Boolean).join(' · ');
    await updateJobs((all) => { all[jobId] = { tabId, url: item.url, variant, label, filename: base, ruleId, state: 'running', done: 0, total: 0, bytes: 0, started: Date.now() }; });
    chrome.runtime.sendMessage({ to: 'offscreen', type: 'job-start', kind: item.kind, jobId, url: item.url, variantUri: variant });
    return { jobId };
  }
  throw new Error(t('unsupported'));
}

async function finishJob(jobId, state, error) {
  const job = await updateJobs((all) => {
    const j = all[jobId];
    if (!j) return null;
    // Cancelled jobs disappear; finished/failed ones stay visible until the tab is cleared.
    if (state === 'cancelled') delete all[jobId];
    else Object.assign(all[jobId], { state, error: error ?? null, ...(state === 'done' && { done: j.total }) });
    return j;
  });
  if (!job) return;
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
    if ((await runningJobs()) || Object.keys(await getPending()).length) return;
    chrome.offscreen.closeDocument().catch(() => {});
  }, 60_000);
}

const toPopup = (m) => chrome.runtime.sendMessage({ to: 'popup', ...m }).catch(() => {});

/** End of the OPFS -> disk hand-off. The pending entry makes it run once per download. */
async function settleSave(downloadId, state, reason) {
  const { [downloadId]: jobId, ...rest } = await getPending();
  if (!jobId) return;
  await setPending(rest);
  chrome.runtime.sendMessage({ to: 'offscreen', type: 'release', jobId }).catch(() => {});
  await saveEnded(jobId, state, reason);
}

async function saveEnded(jobId, state, reason) {
  if (state === 'complete') {
    await finishJob(jobId, 'done');
    toPopup({ type: 'done', jobId });
  } else {
    const error = t('saveFailed', { reason: reason || state });
    await finishJob(jobId, 'error', error);
    toPopup({ type: 'error', jobId, error });
  }
  maybeCloseOffscreen();
}

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta.state || delta.state.current === 'in_progress') return;
  settleSave(delta.id, delta.state.current, delta.error?.current);
});

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.to === 'popup' && msg.type === 'progress') noteProgress(msg);
  if (msg.to !== 'background') return;
  (async () => {
    switch (msg.type) {
      case 'list': return (await getItems(msg.tabId)).filter((i) => !i.hidden);
      case 'download': return startDownload(msg.item, msg.variantUri, msg.tabId);
      // tabId omitted: jobs of every tab (the popup shows other tabs' downloads too).
      case 'jobs': return Object.entries(await getJobs()).filter(([, j]) => msg.tabId == null || j.tabId === msg.tabId).map(([jobId, j]) => ({ jobId, ...j }));
      case 'cancel':
        chrome.runtime.sendMessage({ to: 'offscreen', type: 'job-cancel', jobId: msg.jobId });
        return finishJob(msg.jobId, 'cancelled');
      case 'job-done': {
        const job = (await getJobs())[msg.jobId];
        await updateJobs((all) => { if (all[msg.jobId]) Object.assign(all[msg.jobId], { state: 'saving', done: all[msg.jobId].total }); });
        toPopup({ type: 'saving', jobId: msg.jobId });
        let id;
        try {
          id = await chrome.downloads.download({ url: msg.blobUrl, filename: `${job?.filename ?? 'video'}.${msg.ext}` });
        } catch (e) {
          chrome.runtime.sendMessage({ to: 'offscreen', type: 'release', jobId: msg.jobId }).catch(() => {});
          return saveEnded(msg.jobId, 'interrupted', String(e.message || e));
        }
        await setPending({ ...(await getPending()), [id]: msg.jobId });
        // Tiny files may finish before the pending entry exists: settle them here.
        const [d] = await chrome.downloads.search({ id });
        if (d && d.state !== 'in_progress') await settleSave(id, d.state, d.error);
        return;
      }
      case 'job-error': return finishJob(msg.jobId, 'error', msg.error);
    }
  })().then((r) => reply({ ok: true, data: r }), (e) => reply({ ok: false, error: String(e.message || e) }));
  return true;
});
