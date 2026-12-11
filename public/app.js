const $ = selector => document.querySelector(selector);
const MAX_FILE = 20 * 1024 * 1024;
const MAX_TEXT = 64 * 1024;
let authenticated = false, generation = 0, filter = 'all', cursor = null;
let version = '', refreshing = false, feedRequest = 0, sending = false;
let pendingFiles = [], visibleItems = [], deleteTarget = null, toastTimer;
let textAttempt = null, fileAttempts = new WeakMap();
let pollTimer, pollDelay = 5000, refreshAgain = false;
const deviceInput = $('#device-name');
try { deviceInput.value = localStorage.getItem('clipboard-device') || ''; } catch { /* Storage can be disabled. */ }
if (!deviceInput.value) {
  const agent = navigator.userAgent;
  deviceInput.value = /iPhone/.test(agent) ? '我的 iPhone' : /iPad/.test(agent) || (/Mac/.test(navigator.platform) && navigator.maxTouchPoints > 1) ? '我的 iPad' : /Android/.test(agent) ? '我的 Android' : /Mac/.test(navigator.platform) ? '我的 Mac' : /Win/.test(navigator.platform) ? '我的 Windows' : '我的电脑';
}
deviceInput.addEventListener('change', () => { try { localStorage.setItem('clipboard-device', deviceInput.value.trim()); } catch { /* Optional preference. */ } });

function sizeLabel(bytes) {
  if (bytes === 0) return '0 B';
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), 3);
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1).replace(/\.0$/, '')} ${['B', 'KB', 'MB', 'GB'][i]}`;
}
function toast(message) {
  clearTimeout(toastTimer); $('#toast').textContent = message; $('#toast').hidden = false;
  toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 3500);
}
function syncStatus(text, offline = false) {
  $('#sync-status').textContent = text;
  $('#refresh').classList.toggle('offline', offline);
}
function showLogin(message = '', preserveDraft = false) {
  authenticated = false; generation++; feedRequest++; version = ''; visibleItems = []; cursor = null;
  clearTimeout(pollTimer);
  if (!preserveDraft) { pendingFiles = []; textAttempt = null; fileAttempts = new WeakMap(); $('#text-input').value = ''; }
  updateComposer();
  $('#boot').hidden = true; $('#app-view').hidden = true; $('#login-view').hidden = false;
  $('#login-error').textContent = message; $('#feed').replaceChildren();
  $('#send-error').textContent = ''; $('#password').value = ''; renderPending(); updateTextCount();
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  $('#preview-image').removeAttribute('src');
}
function showApp() {
  authenticated = true; generation++;
  $('#boot').hidden = true; $('#login-view').hidden = true; $('#app-view').hidden = false;
  $('#password').value = ''; $('#login-error').textContent = ''; pollDelay = 5000;
}
async function api(path, options = {}) {
  const session = generation;
  try {
    return await ClipboardClient.json(path, { ...options,
      headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers } });
  } catch (error) {
    if (error.status === 401 && path !== '/api/login' && authenticated && session === generation)
      showLogin('登录已过期，请重新解锁。未发送的内容仍保留在此窗口。', true);
    throw error;
  }
}
const post = (path, data = {}) => api(path, { method: 'POST', body: JSON.stringify(data) });
$('#login-form').addEventListener('submit', async event => {
  event.preventDefault(); const button = $('.login-submit');
  button.disabled = true; $('#login-error').textContent = '';
  try { await post('/api/login', { password: $('#password').value }); showApp(); await refresh(true); }
  catch (error) { $('#login-error').textContent = error.message || '连接失败，请检查网络。'; }
  finally { button.disabled = false; }
});
$('#toggle-password').addEventListener('click', () => {
  const shown = $('#password').type === 'password';
  $('#password').type = shown ? 'text' : 'password';
  $('#toggle-password').setAttribute('aria-pressed', String(shown));
  $('#toggle-password').setAttribute('aria-label', shown ? '隐藏密码' : '显示密码');
});
$('#logout').addEventListener('click', async () => {
  $('#logout').disabled = true;
  try { await post('/api/logout'); showLogin(); toast('已退出这台设备'); }
  catch (error) { if (error.status === 401) { showLogin(); toast('已退出这台设备'); } else toast(error.message); }
  finally { $('#logout').disabled = false; }
});

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function icon(name) {
  const paths = {
    text: ['M4 6h16M4 12h16M4 18h10'],
    image: ['M4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z', 'm3 17 5-5 4 4 4-6 5 7', 'M8 7h.01'],
    file: ['M14 2H5a1 1 0 0 0-1 1v18a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V8Z', 'M14 2v6h6M8 13h8M8 17h5'],
    copy: ['M8 8h12v12H8Z', 'M16 8V4H4v12h4'],
    download: ['M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5'],
    trash: ['M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7'],
    link: ['M10 14a4.5 4.5 0 0 0 6.4 0l3.3-3.3a4.5 4.5 0 0 0-6.4-6.4L12 5.6', 'M14 10a4.5 4.5 0 0 0-6.4 0l-3.3 3.3a4.5 4.5 0 0 0 6.4 6.4l1.3-1.3'],
    open: ['M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5']
  };
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [key, value] of Object.entries({ class: 'icon', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(key, value);
  for (const d of paths[name]) { const path = document.createElementNS('http://www.w3.org/2000/svg', 'path'); path.setAttribute('d', d); svg.append(path); }
  return svg;
}
function age(timestamp) {
  const seconds = Math.max(0, Date.now() / 1000 - timestamp);
  if (seconds < 60) return '刚刚';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
  return new Date(timestamp * 1000).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function expiry(timestamp) {
  const seconds = timestamp - Date.now() / 1000;
  if (seconds <= 0) return '已过期';
  if (seconds < 60) return '即将过期';
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} 分钟后过期`;
  if (seconds < 86400) return `${Math.ceil(seconds / 3600)} 小时后过期`;
  return `${Math.ceil(seconds / 86400)} 天后过期`;
}
function action(text, label, handler, className = '', iconName) {
  const button = element('button', `card-action ${className}`);
  if (text) button.append(element('span', 'action-label', text));
  button.type = 'button'; button.setAttribute('aria-label', label);
  button.title = label;
  if (iconName) button.prepend(icon(iconName));
  button.addEventListener('click', handler); return button;
}
function downloadLink(item, text = '下载') {
  const a = element('a', 'card-action'); a.append(icon('download'), element('span', 'action-label', text));
  a.href = `/api/items/${item.id}/content`; a.download = item.name; a.setAttribute('aria-label', `下载 ${item.name}`);
  return a;
}
async function copyText(item, button) {
  try { await navigator.clipboard.writeText(item.text); toast('已复制，去粘贴吧'); }
  catch {
    const pre = button.closest('.clip-card').querySelector('.clip-text');
    if (!pre.classList.contains('expanded')) pre.closest('.clip-card').querySelector('.expand-button')?.click();
    const range = document.createRange(); range.selectNodeContents(pre);
    const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    toast(matchMedia('(pointer: coarse)').matches ? '已选中文字，请长按文字选择复制' : '已选中文字，请按 Ctrl / ⌘ + C');
  }
}
function openPreview(item) {
  $('#preview-title').textContent = item.name;
  $('#preview-image').src = `/api/items/${item.id}/content?preview=1`; $('#preview-image').alt = item.name;
  $('#preview-download').href = `/api/items/${item.id}/content`; $('#preview-download').download = item.name;
  $('#preview-dialog').showModal();
}
const URL_PATTERN = /https?:\/\/[^\s<>"'，。；、）】」]+[^\s<>"'，。；、）】」.,;:!?)\]]/g;
const KIND_LABEL = { text: '文字', image: '图片', file: '文件' };
function linkify(pre, text) {
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    if (match.index > last) pre.append(text.slice(last, match.index));
    const a = element('a', 'clip-link', match[0]); a.href = match[0]; a.target = '_blank'; a.rel = 'noopener noreferrer';
    pre.append(a); last = match.index + match[0].length;
  }
  if (last < text.length) pre.append(text.slice(last));
}
function singleUrl(text) {
  const value = text.trim();
  return /^https?:\/\/\S+$/.test(value) ? value : null;
}
function fitExpand(node) {
  const pre = node.querySelector('.clip-text'), button = node.querySelector('.expand-button');
  if (!pre || !button || pre.classList.contains('expanded')) return;
  // Without layout (tests, hidden tabs) keep the length heuristic; otherwise trust the real overflow.
  if (pre.clientHeight > 0) button.hidden = pre.scrollHeight <= pre.clientHeight + 2;
  pre.classList.toggle('clamped', !button.hidden);
}
function card(item) {
  const node = element('article', 'clip-card'); node.dataset.id = item.id; node.dataset.kind = item.kind; node.dataset.shared = String(Boolean(item.shared));
  if (item.kind === 'text') {
    const pre = element('pre', 'clip-text'); linkify(pre, item.text); node.append(pre);
    if (item.text.length <= 200) {
      pre.classList.add('tap-copy'); pre.title = '点按复制';
      pre.addEventListener('click', event => {
        if (event.target.closest('a') || String(window.getSelection?.() || '')) return;
        copyText(item, pre);
      });
    }
    const expand = element('button', 'expand-button', '展开全文 ↓'); expand.type = 'button';
    expand.hidden = !(item.text.length > 150 || item.text.split('\n').length > 5);
    pre.classList.toggle('clamped', !expand.hidden);
    expand.addEventListener('click', () => {
      const expanded = pre.classList.toggle('expanded'); pre.classList.toggle('clamped', !expanded);
      expand.textContent = expanded ? '收起 ↑' : '展开全文 ↓';
    });
    node.append(expand);
  } else if (item.kind === 'image') {
    const button = element('button', 'image-preview-button'); button.type = 'button'; button.setAttribute('aria-label', `预览 ${item.name}`);
    const img = element('img'); img.src = item.thumbnail_size ? `/api/items/${item.id}/thumbnail` : `/api/items/${item.id}/content?preview=1`; img.decoding = 'async'; img.alt = item.name; img.loading = 'lazy';
    img.addEventListener('error', () => { img.alt = '预览暂不可用，可尝试下载原图'; });
    button.append(img); button.addEventListener('click', () => openPreview(item));
    node.append(button, element('p', 'image-filename', `${item.name} · ${sizeLabel(item.size)}`));
  } else {
    const body = element('div', 'file-body');
    body.append(element('span', 'file-symbol', item.name.includes('.') ? item.name.split('.').at(-1).slice(0, 5).toUpperCase() : 'FILE'));
    const details = element('div', 'file-details'); details.append(element('strong', '', item.name), element('small', '', sizeLabel(item.size)));
    body.append(details); node.append(body);
  }
  const bottom = element('div', 'card-bottom');
  const meta = element('div', 'card-meta');
  const typeIcon = element('span', `type-icon ${item.kind}`); typeIcon.append(icon(item.kind)); typeIcon.title = KIND_LABEL[item.kind];
  const time = element('time', 'created-time', age(item.created_at));
  time.dateTime = new Date(item.created_at * 1000).toISOString(); time.title = new Date(item.created_at * 1000).toLocaleString('zh-CN');
  meta.append(typeIcon, element('span', 'sr-only', KIND_LABEL[item.kind]), time,
    element('span', 'meta-sep device-sep', '·'), element('span', 'device-tag', item.device || '我的设备'),
    element('span', 'meta-sep', '·'));
  const expiryButton = element('button', 'expiry', expiry(item.expires_at)); expiryButton.type = 'button'; expiryButton.title = '修改保留时间';
  expiryButton.addEventListener('click', () => { expiryTarget = item.id; $('#expiry-dialog').showModal(); }); meta.append(expiryButton);
  const actions = element('div', 'card-actions');
  if (item.kind === 'text') {
    const url = singleUrl(item.text);
    if (url) {
      const open = element('a', 'card-action open-link'); open.append(icon('open'), element('span', 'action-label', '打开'));
      open.href = url; open.target = '_blank'; open.rel = 'noopener noreferrer'; open.setAttribute('aria-label', '在新标签页打开链接');
      actions.append(open);
    }
    actions.append(action('复制', '复制文字', event => copyText(item, event.currentTarget), '', 'copy'));
  } else actions.append(downloadLink(item));
  actions.append(action(item.shared ? '已分享' : '分享', item.shared ? '已分享：复制链接或取消分享' : '复制分享链接',
    () => item.shared ? openShareDialog(item) : shareItem(item), item.shared ? 'shared' : '', 'link'));
  actions.append(action('', '删除这条内容', () => { deleteTarget = item.id; $('#delete-dialog').showModal(); }, 'delete', 'trash'));
  bottom.append(meta, actions); node.append(bottom); return node;
}
// Retention: picking 1 h / 24 h / 7 d restarts the countdown from now.
let expiryTarget = null;
for (const button of document.querySelectorAll('[data-ttl]')) button.addEventListener('click', async () => {
  const item = visibleItems.find(current => current.id === expiryTarget);
  if (!item) { $('#expiry-dialog').close(); return; }
  button.disabled = true;
  try {
    const { expires_at } = await api(`/api/items/${item.id}`, { method: 'PATCH', body: JSON.stringify({ ttl: Number(button.dataset.ttl) }) });
    item.expires_at = expires_at; $('#expiry-dialog').close(); updateTimes(); toast(`已改为${expiry(expires_at)}`);
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; }
});
// Sharing: the link is generated on demand and the item is marked shared at the same time.
let shareTarget = null;
const shareLink = id => post(`/api/items/${id}/share`).then(data => data.url);
function markShared(id, shared) {
  const item = visibleItems.find(current => current.id === id);
  if (item) { item.shared = shared ? 1 : 0; renderFeed(); }
}
async function shareItem(item) {
  const link = shareLink(item.id); link.catch(() => {});
  try {
    // Safari only keeps the click's clipboard permission if the write starts now and resolves later.
    if (globalThis.ClipboardItem && navigator.clipboard?.write)
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': link.then(url => new Blob([url], { type: 'text/plain' })) })]);
    else await navigator.clipboard.writeText(await link);
    markShared(item.id, true); toast('分享链接已复制');
  } catch {
    try { const url = await link; markShared(item.id, true); openShareDialog(item, url); }
    catch (error) { toast(error.message); }
  }
}
async function openShareDialog(item, url) {
  shareTarget = item.id; $('#share-link').value = url || '';
  $('#share-dialog').showModal();
  if (!url) {
    try { $('#share-link').value = await shareLink(item.id); }
    catch (error) { $('#share-dialog').close(); toast(error.message); return; }
  }
  $('#share-link').select?.();
}
$('#copy-share-link').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('#share-link').value); $('#share-dialog').close(); toast('分享链接已复制'); }
  catch { $('#share-link').select?.(); toast('已选中链接，请手动复制'); }
});
$('#unshare').addEventListener('click', async () => {
  if (!shareTarget) return;
  $('#unshare').disabled = true;
  try { await api(`/api/items/${shareTarget}/share`, { method: 'DELETE' }); markShared(shareTarget, false); $('#share-dialog').close(); toast('已取消分享，链接已失效'); }
  catch (error) { toast(error.message); }
  finally { $('#unshare').disabled = false; }
});
function renderFeed() {
  const feed = $('#feed'), existing = new Map([...feed.children].map(node => [node.dataset.id, node]));
  const anchor = window.scrollY > 0 ? [...feed.children].find(node => {
    const rect = node.getBoundingClientRect(); return rect.bottom > 0 && rect.top < window.innerHeight;
  }) : null;
  const anchorTop = anchor?.getBoundingClientRect().top;
  const ids = new Set(visibleItems.map(item => item.id));
  for (const [id, node] of existing) if (!ids.has(id)) node.remove();
  let position = feed.firstElementChild; const created = [];
  for (const item of visibleItems) {
    let node = existing.get(item.id);
    if (node && node.dataset.shared !== String(Boolean(item.shared))) {
      const fresh = card(item); if (position === node) position = fresh; node.replaceWith(fresh); node = fresh; created.push(node);
    }
    if (!node) { node = card(item); created.push(node); }
    if (node !== position) feed.insertBefore(node, position);
    position = node.nextElementSibling;
  }
  created.forEach(fitExpand);
  if (anchor?.isConnected) window.scrollBy(0, anchor.getBoundingClientRect().top - anchorTop);
  $('#empty-state').hidden = visibleItems.length > 0;
  $('#empty-state h3').textContent = filter === 'all' ? '还没有内容' : `还没有${{ text: '文字', image: '图片', file: '文件' }[filter]}`;
  $('#load-more').hidden = !cursor;
  updateTimes();
}
async function loadFeed(append = false, preserve = false) {
  const requestId = ++feedRequest, session = generation, selectedFilter = filter;
  // Refresh through the previously loaded boundary, including deletions and new arrivals.
  const boundary = preserve && visibleItems.length > 30 ? visibleItems.at(-1) : null;
  const current = () => requestId === feedRequest && session === generation && authenticated;
  $('#feed').setAttribute('aria-busy', 'true'); $('#load-more').disabled = true;
  let next = append ? cursor : null, items = [];
  try {
    do {
      const params = new URLSearchParams({ kind: selectedFilter });
      if (next) params.set('cursor', next);
      const data = await api(`/api/items?${params}`);
      if (!current()) return false;
      items.push(...data.items); next = data.cursor;
      const last = items.at(-1);
      if (!boundary || !next || !last || last.created_at < boundary.created_at ||
        (last.created_at === boundary.created_at && last.id <= boundary.id)) break;
    } while (true);
    const merged = append ? [...visibleItems, ...items] : items;
    visibleItems = [...new Map(merged.map(item => [item.id, item])).values()]
      .filter(item => item.expires_at > Date.now() / 1000);
    cursor = next; renderFeed(); $('#feed-error').hidden = true;
    return true;
  } finally {
    if (requestId === feedRequest) { $('#feed').setAttribute('aria-busy', 'false'); $('#load-more').disabled = false; }
  }
}
function schedulePoll() {
  clearTimeout(pollTimer);
  if (authenticated && !document.hidden && navigator.onLine !== false)
    pollTimer = setTimeout(() => { updateTimes(); refresh(); }, pollDelay);
}
async function refresh(force = false) {
  if (!authenticated) return;
  if (refreshing) { if (force) refreshAgain = true; return; }
  clearTimeout(pollTimer);
  refreshing = true; const session = generation;
  try {
    const state = await api('/api/state');
    if (session !== generation || !authenticated) return;
    $('#storage-label').textContent = `${sizeLabel(state.bytes)} / 1 GB`;
    $('#storage-bar').value = state.bytes; $('#item-count').textContent = state.count;
    const changed = state.version !== version;
    if (force || changed) {
      const applied = await loadFeed(false, true);
      if (session !== generation || !authenticated) return;
      if (applied) version = state.version;
    }
    pollDelay = ClipboardClient.nextDelay(pollDelay, force || changed);
    syncStatus('已同步'); $('#feed-error').hidden = true;
  } catch (error) {
    if (authenticated && session === generation) {
      pollDelay = ClipboardClient.nextDelay(pollDelay);
      syncStatus('连接中断', true); $('#feed-error').textContent = error.message; $('#feed-error').hidden = false;
    }
  } finally {
    refreshing = false;
    if (refreshAgain && authenticated) { refreshAgain = false; void refresh(true); }
    else { refreshAgain = false; schedulePoll(); }
  }
}
for (const button of document.querySelectorAll('[data-filter]')) button.addEventListener('click', async () => {
  filter = button.dataset.filter; cursor = null; visibleItems = []; version = ''; $('#feed').replaceChildren();
  for (const tab of document.querySelectorAll('[data-filter]')) tab.setAttribute('aria-pressed', String(tab === button));
  try { await loadFeed(); } catch (error) { toast(error.message); }
});
$('#refresh').addEventListener('click', async () => {
  if (!authenticated) return;
  $('#refresh').disabled = true; syncStatus('同步中…');
  await refresh(true); $('#refresh').disabled = false;
});
$('#load-more').addEventListener('click', () => loadFeed(true).catch(error => toast(error.message)));
$('#open-settings').addEventListener('click', () => $('#settings-dialog').showModal());
for (const radio of document.querySelectorAll('input[name="theme"]')) {
  radio.checked = radio.value === (globalThis.AirClipTheme?.get() || 'system');
  radio.addEventListener('change', () => { if (radio.checked) globalThis.AirClipTheme?.set(radio.value); });
}
$('#close-settings').addEventListener('click', () => $('#settings-dialog').close());
for (const dialog of document.querySelectorAll('dialog')) dialog.addEventListener('click', event => {
  if (event.target !== dialog) return;
  const box = dialog.getBoundingClientRect(); // Clicks on the dialog's own padding land here too.
  if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close();
});
$('#close-preview').addEventListener('click', () => $('#preview-dialog').close());
$('#preview-dialog').addEventListener('close', () => $('#preview-image').removeAttribute('src'));
$('#cancel-delete').addEventListener('click', () => $('#delete-dialog').close());
$('#confirm-delete').addEventListener('click', async () => {
  if (!deleteTarget) return;
  $('#confirm-delete').disabled = true;
  try { await api(`/api/items/${deleteTarget}`, { method: 'DELETE' }); $('#delete-dialog').close(); deleteTarget = null; await refresh(true); toast('已删除'); }
  catch (error) { toast(error.message); }
  finally { $('#confirm-delete').disabled = false; }
});

function updateTextCount() {
  const bytes = new TextEncoder().encode($('#text-input').value).length;
  // Only surface the size limit when it starts to matter.
  $('#text-count').textContent = bytes > MAX_TEXT / 2 ? `${sizeLabel(bytes)} / 64 KB` : '';
  $('.compose-meta').hidden = !$('#text-count').textContent;
}
const composer = $('#drop-zone');
const mobileLayout = () => globalThis.matchMedia?.('(max-width: 720px)').matches ?? false;
function autoGrow() {
  const input = $('#text-input');
  if (!input.style || !(input.scrollHeight > 0)) return;
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight + 2, Math.round((window.innerHeight || 800) * 0.45))}px`;
}
// On phones the composer stays one line until it is used, so the feed is visible on the first screen.
function updateComposer(forceOpen = false) {
  const busy = forceOpen || sending || pendingFiles.length > 0 || $('#text-input').value.length > 0 ||
    Boolean($('#send-error').textContent) || Boolean(document.activeElement && composer.contains(document.activeElement));
  composer.classList.toggle('collapsed', !busy);
}
$('#text-input').addEventListener('input', () => { updateTextCount(); autoGrow(); updateComposer(); });
composer.addEventListener('focusin', () => updateComposer(true));
document.addEventListener('pointerdown', event => {
  if (!composer.contains(event.target)) setTimeout(() => updateComposer(), 0);
});
composer.addEventListener('focusout', event => {
  if (!event.relatedTarget && mobileLayout()) return; // Taps on labels move focus nowhere; pointerdown handles leaving.
  if (!composer.contains(event.relatedTarget)) setTimeout(() => updateComposer(), 0);
});
let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { document.querySelectorAll('.clip-card').forEach(fitExpand); autoGrow(); }, 150);
});
function renderPending() {
  $('#pending-files').replaceChildren(...pendingFiles.map((file, index) => {
    const row = element('div', 'pending-file');
    row.append(element('span', '', file.name), element('small', '', sizeLabel(file.size)));
    const remove = element('button', '', '×'); remove.type = 'button'; remove.disabled = sending; remove.setAttribute('aria-label', `移除 ${file.name}`);
    remove.addEventListener('click', () => { pendingFiles.splice(index, 1); renderPending(); updateComposer(); }); row.append(remove); return row;
  }));
}
function addFiles(files) {
  // Files added while a send is running wait in the list and go out with the next send.
  const errors = [], before = pendingFiles.length;
  for (const file of files) {
    if (!file.size) errors.push(`${file.name} 是空文件`);
    else if (file.size > MAX_FILE) errors.push(`${file.name} 超过 20 MB`);
    else if (pendingFiles.length >= 10) { errors.push('一次最多发送 10 个文件'); break; }
    else pendingFiles.push(file);
  }
  renderPending(); $('#send-error').textContent = errors.join('\n'); updateComposer();
  if (sending && pendingFiles.length > before) toast('正在发送，新文件已加入待发送列表');
}
$('#file-input').addEventListener('change', event => { addFiles(event.target.files); event.target.value = ''; });
document.addEventListener('paste', event => {
  if (!authenticated || event.target === deviceInput) return;
  const files = [...(event.clipboardData?.files || [])];
  if (files.length) { event.preventDefault(); addFiles(files); }
});
const dropZone = $('#drop-zone'); let dragDepth = 0;
document.addEventListener('dragover', event => { if (authenticated && event.dataTransfer.types.includes('Files')) event.preventDefault(); });
document.addEventListener('drop', event => { if (authenticated && event.dataTransfer.types.includes('Files')) event.preventDefault(); });
dropZone.addEventListener('dragenter', event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); dragDepth++; dropZone.classList.add('dragging'); } });
dropZone.addEventListener('dragleave', () => { if (--dragDepth <= 0) dropZone.classList.remove('dragging'); });
dropZone.addEventListener('drop', event => { event.preventDefault(); dragDepth = 0; dropZone.classList.remove('dragging'); addFiles(event.dataTransfer.files); });
document.addEventListener('keydown', event => {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && authenticated && !sending && !document.querySelector('dialog[open]')) {
    event.preventDefault(); $('#send-form').requestSubmit();
  }
});
function upload(url, file) {
  const session = generation;
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest(); xhr.open('PUT', url); xhr.timeout = 300000;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.addEventListener('progress', event => {
      const percent = event.lengthComputable ? Math.round(event.loaded / event.total * 100) : 0;
      $('#progress-bar').value = percent; $('#progress-label').textContent = `${file.name} · ${percent === 100 ? '正在保存…' : `${percent}%`}`;
    });
    xhr.addEventListener('load', () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else {
        let message = '上传失败，请重试。'; try { message = JSON.parse(xhr.responseText).error || message; } catch { /* Network gateway response. */ }
        if (xhr.status === 401 && session === generation) showLogin('登录已过期，请重新解锁。未发送的内容仍保留在此窗口。', true);
        reject(new Error(message));
      }
    });
    xhr.addEventListener('error', () => reject(new Error('上传中断，请检查网络后重试。')));
    xhr.addEventListener('timeout', () => reject(new Error('上传超时，请重试。')));
    xhr.send(file);
  });
}
function setSending(value) {
  sending = value;
  for (const control of [$('#text-input'), $('#ttl'), $('#send-button'), $('#logout')]) control.disabled = value;
  $('#send-button span:first-child').textContent = value ? '发送中…' : '发送';
  renderPending();
}
$('#send-form').addEventListener('submit', async event => {
  event.preventDefault(); if (sending) return;
  const text = $('#text-input').value;
  if (!text.trim() && !pendingFiles.length) { $('#send-error').textContent = '写一段文字，或选一个文件吧。'; $('#text-input').focus(); return; }
  if (new TextEncoder().encode(text).length > MAX_TEXT) { $('#send-error').textContent = '文字超过 64 KB，请另存为文件上传。'; return; }
  const options = { ttl: Number(document.querySelector('input[name="ttl"]:checked')?.value || 86400), device: deviceInput.value.trim() };
  const batch = [...pendingFiles];
  setSending(true); $('#send-error').textContent = ''; let sent = 0;
  try {
    if (text.trim()) {
      const signature = JSON.stringify({ text, ...options });
      if (textAttempt?.signature !== signature) textAttempt = { signature, request_id: crypto.randomUUID() };
      try { await post('/api/items', { text, ...options, request_id: textAttempt.request_id }); }
      catch (error) { if (error.status === 410) textAttempt = null; throw error; }
      textAttempt = null; $('#text-input').value = ''; $('#text-input').style?.removeProperty?.('height'); updateTextCount(); sent++;
    }
    for (const file of batch) {
      let attempt = fileAttempts.get(file);
      if (!attempt) {
        attempt = { name: file.name, size: file.size, mime: file.type, ...options,
          request_id: crypto.randomUUID(), thumbnail: await ClipboardClient.thumbnail(file) };
        fileAttempts.set(file, attempt);
      }
      let reservation;
      try { reservation = await post('/api/uploads', attempt); }
      catch (error) { if (error.status === 410) fileAttempts.delete(file); throw error; }
      if (reservation.status === 'uploading') throw new Error('文件仍在保存，请稍后重试；不会重复上传。');
      $('#upload-progress').hidden = false; $('#progress-bar').value = 0; $('#progress-label').textContent = `${file.name} · 准备上传`;
      if (reservation.status !== 'ready') {
        try { await upload(reservation.upload_url, file); }
        catch (error) {
          // An interrupted response does not mean the server failed. Keep its reservation.
          const result = await api(`/api/items/${reservation.id}`).catch(() => null);
          if (result?.status !== 'ready') throw error;
        }
      }
      fileAttempts.delete(file);
      pendingFiles = pendingFiles.filter(current => current !== file); renderPending(); sent++;
    }
    toast(pendingFiles.length ? `已发送 ${sent} 条，还有 ${pendingFiles.length} 个文件待发送` : `已发送${sent > 1 ? ` ${sent} 条内容` : ''}，在另一台设备上拾起吧`);
  } catch (error) { $('#send-error').textContent = `${sent ? `已发送 ${sent} 条；剩余内容未发送。\n` : ''}${error.message}`; }
  finally { setSending(false); $('#upload-progress').hidden = true; updateComposer(); await refresh(true); }
});

function updateTimes() {
  const timestamp = Date.now() / 1000;
  if (visibleItems.some(item => item.expires_at <= timestamp)) {
    visibleItems = visibleItems.filter(item => item.expires_at > timestamp); renderFeed(); return;
  }
  for (const item of visibleItems) {
    const node = document.querySelector(`[data-id="${item.id}"]`);
    if (node) { node.querySelector('.created-time').textContent = age(item.created_at); node.querySelector('.expiry').textContent = expiry(item.expires_at); }
  }
}
setInterval(() => { if (authenticated && !document.hidden) updateTimes(); }, 5000);
document.addEventListener('visibilitychange', () => { clearTimeout(pollTimer); if (!document.hidden && authenticated) { pollDelay = 5000; updateTimes(); refresh(true); } });
window.addEventListener('online', () => { if (authenticated) refresh(true); });
window.addEventListener('offline', () => { clearTimeout(pollTimer); if (authenticated) syncStatus('离线', true); });
window.addEventListener('beforeunload', event => { if (sending) { event.preventDefault(); event.returnValue = ''; } });
(async () => {
  try { await api('/api/state'); showApp(); await refresh(true); }
  catch (error) { showLogin(error.message === '请先解锁你的空间。' ? '' : error.message); }
})();
