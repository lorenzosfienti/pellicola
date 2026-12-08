const $ = (s, el = document) => el.querySelector(s);
const send = (m) => chrome.runtime.sendMessage({ to: 'background', ...m });
const rows = new Map(); // jobId -> <li>

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const res = await send({ type: 'list', tabId: tab.id });
const items = res?.data ?? [];

$('#count').textContent = items.length ? `${items.length} media` : '';
$('#empty').hidden = items.length > 0;
for (const item of items) $('#list').append(render(item));

function render(item) {
  const li = document.createElement('li');
  const blocked = item.drm ? 'DRM' : item.live ? 'Live' : item.kind === 'dash' ? 'DASH (fase 2)' : null;
  li.innerHTML = `
    <div class="title"></div>
    <div class="meta"></div>
    <div class="row"></div>
    <div class="status"></div>`;
  $('.title', li).textContent = item.pageTitle;
  $('.meta', li).textContent = item.label + (item.demuxedAudio ? ' · audio separato' : '');

  const row = $('.row', li);
  let select = null;
  if (item.variants?.length) {
    select = document.createElement('select');
    for (const v of item.variants) select.add(new Option(v.label || v.uri, v.uri));
    row.append(select);
  }
  const btn = document.createElement('button');
  btn.textContent = blocked ? blocked : 'Scarica';
  btn.disabled = !!blocked;
  btn.onclick = async () => {
    btn.disabled = true;
    const r = await send({ type: 'download', item, variantUri: select?.value });
    if (!r.ok) return showError(li, r.error, btn);
    if (r.data.direct) return ($('.status', li).textContent = 'Download avviato ✓');
    rows.set(r.data.jobId, li);
    const cancel = document.createElement('button');
    cancel.className = 'ghost';
    cancel.textContent = 'Annulla';
    cancel.onclick = () => send({ type: 'cancel', jobId: r.data.jobId });
    row.append(cancel);
    $('.status', li).innerHTML = '<progress value="0" max="1"></progress>';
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
    if (p) { p.max = msg.total; p.value = msg.done; p.title = `${(msg.bytes / 1048576).toFixed(1)} MB`; }
  } else if (msg.type === 'done') {
    $('.status', li).textContent = 'Completato ✓';
    $('button.ghost', li)?.remove();
  } else if (msg.type === 'error') {
    showError(li, msg.error);
    $('button.ghost', li)?.remove();
  }
});
