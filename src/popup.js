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
for (const item of items) $('#list').append(render(item));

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
    const r = await send({ type: 'download', item, variantUri: select?.value });
    if (!r.ok) return showError(li, r.error, btn);
    if (r.data.direct) return ($('.status', li).textContent = t('started'));
    rows.set(r.data.jobId, li);
    const cancel = document.createElement('button');
    cancel.className = 'ghost';
    cancel.textContent = t('cancel');
    cancel.onclick = () => send({ type: 'cancel', jobId: r.data.jobId });
    row.append(cancel);
    $('.status', li).innerHTML = '<progress value="0" max="1"></progress><div class="pct"></div>';
  };
  row.append(btn);
  return li;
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
  if (msg.type === 'progress') {
    const p = $('progress', li);
    if (p) { p.max = msg.total; p.value = msg.done; }
    const pct = $('.pct', li);
    if (pct) pct.textContent = `${Math.floor((msg.done / msg.total) * 100)}% · ${(msg.bytes / 1048576).toFixed(1)} MB`;
  } else if (msg.type === 'done') {
    $('.status', li).innerHTML = '';
    $('.status', li).append(Object.assign(document.createElement('span'), { className: 'ok', textContent: t('done') }));
    $('button.ghost', li)?.remove();
  } else if (msg.type === 'error') {
    showError(li, msg.error);
    $('button.ghost', li)?.remove();
  }
});
