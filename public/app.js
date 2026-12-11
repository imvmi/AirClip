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
  $('#sync-status span:last-child').textContent = text;
  $('#sync-status').classList.toggle('offline', offline);
}
function showLogin(message = '', preserveDraft = false) {
  authenticated = false; generation++; feedRequest++; version = ''; visibleItems = []; cursor = null;
  clearTimeout(pollTimer);
  if (!preserveDraft) { pendingFiles = []; textAttempt = null; fileAttempts = new WeakMap(); $('#text-input').value = ''; }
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
  $('#toggle-password').textContent = shown ? '隐藏' : '显示';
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
    trash: ['M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7']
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
  const button = element('button', `card-action ${className}`, text);
  button.type = 'button'; button.setAttribute('aria-label', label);
  button.title = label;
  if (iconName) button.prepend(icon(iconName));
  button.addEventListener('click', handler); return button;
}
function downloadLink(item, text = '下载') {
  const a = element('a', 'card-action', text);
  a.prepend(icon('download'));
  a.href = `/api/items/${item.id}/content`; a.download = item.name; a.setAttribute('aria-label', `下载 ${item.name}`);
  return a;
}
async function copyText(item, button) {
  try { await navigator.clipboard.writeText(item.text); toast('已复制，去粘贴吧'); }
  catch {
    const pre = button.closest('.clip-card').querySelector('.clip-text');
    pre.classList.add('expanded'); const range = document.createRange(); range.selectNodeContents(pre);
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
function card(item) {
  const node = element('article', 'clip-card'); node.dataset.id = item.id;
  const top = element('div', 'card-top');
  const typeIcon = element('span', `type-icon ${item.kind}`); typeIcon.append(icon(item.kind)); top.append(typeIcon);
  top.append(element('span', '', { text: '文字', image: '图片', file: '文件' }[item.kind]));
  top.append(element('span', '', '·'));
  const time = element('time', 'created-time', age(item.created_at));
  time.dateTime = new Date(item.created_at * 1000).toISOString(); time.title = new Date(item.created_at * 1000).toLocaleString('zh-CN');
  top.append(time, element('span', 'device-tag', item.device || '我的设备')); node.append(top);
  if (item.kind === 'text') {
    const pre = element('pre', 'clip-text', item.text); node.append(pre);
    if (item.text.length > 150 || item.text.split('\n').length > 5) {
      const expand = element('button', 'expand-button', '展开全文 ↓');
      expand.addEventListener('click', () => { const expanded = pre.classList.toggle('expanded'); expand.textContent = expanded ? '收起 ↑' : '展开全文 ↓'; });
      node.append(expand);
    }
  } else if (item.kind === 'image') {
    const button = element('button', 'image-preview-button'); button.setAttribute('aria-label', `预览 ${item.name}`);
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
  const bottom = element('div', 'card-bottom'); bottom.append(element('span', 'expiry', expiry(item.expires_at)));
  const actions = element('div', 'card-actions');
  if (item.kind === 'text') actions.append(action('复制', '复制文字', event => copyText(item, event.currentTarget), '', 'copy'));
  else {
    if (item.kind === 'image') actions.append(action('预览', `预览 ${item.name}`, () => openPreview(item)));
    actions.append(downloadLink(item));
  }
  actions.append(action('', '删除这条内容', () => { deleteTarget = item.id; $('#delete-dialog').showModal(); }, 'delete', 'trash'));
  bottom.append(actions); node.append(bottom); return node;
}
function renderFeed() {
  const feed = $('#feed'), existing = new Map([...feed.children].map(node => [node.dataset.id, node]));
  const anchor = window.scrollY > 0 ? [...feed.children].find(node => {
    const rect = node.getBoundingClientRect(); return rect.bottom > 0 && rect.top < window.innerHeight;
  }) : null;
  const anchorTop = anchor?.getBoundingClientRect().top;
  const ids = new Set(visibleItems.map(item => item.id));
  for (const [id, node] of existing) if (!ids.has(id)) node.remove();
  let position = feed.firstElementChild;
  for (const item of visibleItems) {
    const node = existing.get(item.id) || card(item);
    if (node !== position) feed.insertBefore(node, position);
    position = node.nextElementSibling;
  }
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
    $('#storage-detail').textContent = `有效文件 ${sizeLabel(state.active_bytes || 0)} · 待回收 ${sizeLabel(state.reclaimable_bytes || 0)} · 上传预留 ${sizeLabel(state.uploading_bytes || 0)}`;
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
$('#refresh').addEventListener('click', async () => { $('#refresh').disabled = true; await refresh(true); $('#refresh').disabled = false; });
$('#load-more').addEventListener('click', () => loadFeed(true).catch(error => toast(error.message)));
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
  $('#text-count').textContent = bytes ? `${sizeLabel(bytes)} / 64 KB` : '文字与链接 · 64 KB';
}
$('#text-input').addEventListener('input', updateTextCount);
function renderPending() {
  $('#pending-files').replaceChildren(...pendingFiles.map((file, index) => {
    const row = element('div', 'pending-file');
    row.append(element('span', '', file.name), element('small', '', sizeLabel(file.size)));
    const remove = element('button', '', '×'); remove.type = 'button'; remove.disabled = sending; remove.setAttribute('aria-label', `移除 ${file.name}`);
    remove.addEventListener('click', () => { pendingFiles.splice(index, 1); renderPending(); }); row.append(remove); return row;
  }));
}
function addFiles(files) {
  if (sending) return;
  const errors = [];
  for (const file of files) {
    if (!file.size) errors.push(`${file.name} 是空文件`);
    else if (file.size > MAX_FILE) errors.push(`${file.name} 超过 20 MB`);
    else if (pendingFiles.length >= 10) { errors.push('一次最多发送 10 个文件'); break; }
    else pendingFiles.push(file);
  }
  renderPending(); $('#send-error').textContent = errors.join('\n');
}
$('#file-input').addEventListener('change', event => { addFiles(event.target.files); event.target.value = ''; });
document.addEventListener('paste', event => {
  if (!authenticated || sending || event.target === deviceInput) return;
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
  for (const control of [$('#text-input'), $('#file-input'), $('#ttl'), $('#send-button'), $('#logout')]) control.disabled = value;
  $('#send-button span:first-child').textContent = value ? '发送中…' : '发送';
  renderPending();
}
$('#send-form').addEventListener('submit', async event => {
  event.preventDefault(); if (sending) return;
  const text = $('#text-input').value;
  if (!text.trim() && !pendingFiles.length) { $('#send-error').textContent = '写一段文字，或选一个文件吧。'; $('#text-input').focus(); return; }
  if (new TextEncoder().encode(text).length > MAX_TEXT) { $('#send-error').textContent = '文字超过 64 KB，请另存为文件上传。'; return; }
  const options = { ttl: Number($('#ttl').value), device: deviceInput.value.trim() };
  setSending(true); $('#send-error').textContent = ''; let sent = 0;
  try {
    if (text.trim()) {
      const signature = JSON.stringify({ text, ...options });
      if (textAttempt?.signature !== signature) textAttempt = { signature, request_id: crypto.randomUUID() };
      try { await post('/api/items', { text, ...options, request_id: textAttempt.request_id }); }
      catch (error) { if (error.status === 410) textAttempt = null; throw error; }
      textAttempt = null; $('#text-input').value = ''; updateTextCount(); sent++;
    }
    for (const file of [...pendingFiles]) {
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
    toast(`已发送${sent > 1 ? ` ${sent} 条内容` : ''}，在另一台设备上拾起吧`);
  } catch (error) { $('#send-error').textContent = `${sent ? `已发送 ${sent} 条；剩余内容未发送。\n` : ''}${error.message}`; }
  finally { setSending(false); $('#upload-progress').hidden = true; await refresh(true); }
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
