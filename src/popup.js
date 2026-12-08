import { t, getLang } from './i18n.js';

document.documentElement.lang = getLang();

const $ = (s, el = document) => el.querySelector(s);

// Function declarations (hoisted): used by the top-level render loop below.
function fmtDur(s) {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(Math.round(s % 60)).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

/** One-line summary, built here so it follows the popup's language. */
function describe(item) {
  if (item.kind === 'progressive') return `${item.contentType || 'media'} · ${(item.size / 1048576).toFixed(1)} MB`;
  const parts = [item.kind.toUpperCase()];
  if (item.variants?.length) parts.push(t('qualities', { n: item.variants.length }));
  else if (item.kind === 'dash') parts.push(t('audioOnly'));
  if (item.duration) parts.push(fmtDur(item.duration));
  if (item.demuxedAudio) parts.push(t('separateAudio'));
  if (item.live) parts.push('LIVE');
  return parts.join(' · ');
}

const send = (m) => chrome.runtime.sendMessage({ to: 'background', ...m });
const rows = new Map(); // jobId -> <li>

// ?tabId=N renders the popup for a given tab outside the action menu (screenshots, E2E).
const forced = new URLSearchParams(location.search).get('tabId');
const tabId = forced ? +forced : (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id;
const res = await send({ type: 'list', tabId });
const items = res?.data ?? [];

$('#count').textContent = items.length ? t('count', { n: items.length }) : '';
$('#empty').textContent = t('empty');
$('#empty').hidden = items.length > 0;
const byUrl = new Map();
for (const item of items) { const li = render(item); byUrl.set(item.url, li); $('#list').append(li); }

// Downloads keep running while the popup is closed: restore their state on this tab's items,
// and list the ones started from other tabs (or whose item is gone) in their own section.
const others = [];
for (const job of ((await send({ type: 'jobs' }))?.data ?? []).sort((a, b) => b.started - a.started)) {
  const li = job.tabId === tabId ? byUrl.get(job.url) : null;
  if (!li) { others.push(job); continue; }
  const select = $('select', li);
  if (select && job.variant) select.value = job.variant;
  restore(li, job);
}
if (others.length) {
  $('#others h2').textContent = t('otherTabs');
  for (const job of others) $('#others ul').append(renderJob(job));
  $('#others').hidden = false;
  $('#empty').hidden = true;
}

function restore(li, job) {
  if (job.state === 'running') { tracking(li, job.jobId); showProgress(li, job); }
  else if (job.state === 'saving') { rows.set(job.jobId, li); showSaving(li); }
  else if (job.state === 'done') showDone(li);
  else if (job.state === 'error') showError(li, job.error, $('.row button', li));
}

/** A job from another tab: title (click to switch to that tab), quality, live status. */
function renderJob(job) {
  const li = document.createElement('li');
  li.innerHTML = '<div class="title"></div><div class="meta"></div><div class="row"></div><div class="status"></div>';
  $('.title', li).textContent = job.filename;
  $('.title', li).onclick = () => chrome.tabs.update(job.tabId, { active: true }).then(() => window.close(), () => {});
  $('.meta', li).textContent = job.label ?? '';
  restore(li, job);
  return li;
}

function render(item) {
  const li = document.createElement('li');
  const blocked = item.drm ? 'DRM' : item.live ? 'Live' : null;
  li.innerHTML = `
    <div class="title"></div>
    <div class="meta"></div>
    <div class="row"></div>
    <div class="status"></div>`;
  $('.title', li).textContent = item.pageTitle;
  $('.meta', li).textContent = describe(item);

  const row = $('.row', li);
  let select = null;
  if (item.variants?.length) {
    select = document.createElement('select');
    for (const v of item.variants) select.add(new Option(v.label || v.uri, v.uri));
    row.append(select);
  }
  const btn = document.createElement('button');
  btn.textContent = blocked ? blocked : t('download');
  btn.disabled = !!blocked;
  btn.onclick = async () => {
    btn.disabled = true;
    const r = await send({ type: 'download', item, variantUri: select?.value, tabId });
    if (!r.ok) return showError(li, r.error, btn);
    if (r.data.direct) return ($('.status', li).textContent = t('started'));
    tracking(li, r.data.jobId);
  };
  row.append(btn);
  return li;
}

/** Running job UI: disabled Download, Cancel button, progress bar. */
function tracking(li, jobId) {
  rows.set(jobId, li);
  const start = $('.row button', li);
  if (start) start.disabled = true;
  const cancel = document.createElement('button');
  cancel.className = 'ghost';
  cancel.textContent = t('cancel');
  cancel.onclick = async () => {
    await send({ type: 'cancel', jobId });
    rows.delete(jobId);
    cancel.remove();
    $('.status', li).textContent = t('cancelled');
    if (start) start.disabled = false;
  };
  $('.row', li).append(cancel);
  $('.status', li).innerHTML = '<progress value="0" max="1"></progress><div class="pct"></div>';
}

function showProgress(li, { done, total, bytes }) {
  if (!total) return;
  const p = $('progress', li);
  if (p) { p.max = total; p.value = done; }
  const pct = $('.pct', li);
  if (pct) pct.textContent = `${Math.floor((done / total) * 100)}% · ${(bytes / 1048576).toFixed(1)} MB`;
}

/** OPFS file complete, Chrome is writing it to disk: not done until the save succeeds. */
function showSaving(li) {
  $('button.ghost', li)?.remove();
  const start = $('.row button', li);
  if (start) start.disabled = true;
  $('.status', li).textContent = t('saving');
}

function showDone(li) {
  $('.status', li).innerHTML = '';
  $('.status', li).append(Object.assign(document.createElement('span'), { className: 'ok', textContent: t('done') }));
  $('button.ghost', li)?.remove();
  const start = $('.row button', li);
  if (start) start.disabled = true;
}

function showError(li, error, btn) {
  $('.status', li).innerHTML = '';
  const p = document.createElement('div');
  p.className = 'err';
  p.textContent = error;
  $('.status', li).append(p);
  if (btn) btn.disabled = false;
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.to !== 'popup') return;
  const li = rows.get(msg.jobId);
  if (!li) return;
  if (msg.type === 'progress') showProgress(li, msg);
  else if (msg.type === 'saving') showSaving(li);
  else if (msg.type === 'done') showDone(li);
  else if (msg.type === 'error') {
    showError(li, msg.error);
    $('button.ghost', li)?.remove();
  }
});
