import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';

const [html, appSource, clientSource] = await Promise.all([
  readFile('public/index.html', 'utf8'), readFile('public/app.js', 'utf8'), readFile('public/client.js', 'utf8')
]);
const tick = () => new Promise(resolve => setImmediate(resolve));
const state = { bytes: 0, count: 0, version: '1:0', active_bytes: 0, reclaimable_bytes: 0, uploading_bytes: 0 };
function clip(n, extra = {}) {
  return { id: `item-${n}`, kind: 'text', text: 'long text '.repeat(30), device: 'test',
    created_at: 10000 - n, expires_at: Math.floor(Date.now() / 1000) + 3600, ...extra };
}
async function environment() {
  const { document, Event, HTMLElement } = parseHTML(html);
  const timers = new Map(), handlers = {}, requests = [];
  let nextTimer = 0, scrollY = 0;
  let responder = () => Response.json({ error: '请先解锁你的空间。' }, { status: 401 });
  HTMLElement.prototype.getBoundingClientRect = function () {
    const index = this.parentElement?.id === 'feed' ? [...this.parentElement.children].indexOf(this) : 0;
    return { top: index * 100 - scrollY, bottom: (index + 1) * 100 - scrollY };
  };
  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.close = () => dialog.removeAttribute('open'); dialog.showModal = () => dialog.setAttribute('open', '');
  }
  const context = vm.createContext({
    document, navigator: { userAgent: 'Test', platform: 'Linux', onLine: true },
    window: { get scrollY() { return scrollY; }, innerHeight: 800, addEventListener: (type, fn) => { handlers[type] = fn; }, scrollBy: (_x, y) => { scrollY += y; } },
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: (fn, delay) => { const id = ++nextTimer; timers.set(id, { fn, delay }); return id; },
    clearTimeout: id => timers.delete(id), setInterval() {},
    URLSearchParams, TextEncoder, AbortSignal, crypto, File, Blob, Response, TypeError, SyntaxError,
    fetch: async (path, options) => { requests.push({ path, options }); return responder(path, options); }
  });
  vm.runInContext(clientSource, context); vm.runInContext(appSource, context);
  await tick(); await tick();
  return { document, Event, timers, handlers, requests,
    run: code => vm.runInContext(code, context),
    respond: fn => { responder = fn; },
    set: (key, value) => { context[key] = value; },
    scroll: value => { scrollY = value; }, getScroll: () => scrollY,
    async submit() {
      document.querySelector('#send-form').dispatchEvent(new Event('submit', { cancelable: true }));
      for (let i = 0; i < 40; i++) { await tick(); if (!vm.runInContext('sending || refreshing', context)) return; }
      throw new Error('Send did not finish');
    }
  };
}

test('incremental rendering retains expanded nodes and the reading anchor while removing deleted items', async () => {
  const e = await environment();
  e.set('initial', [clip(1), clip(2), clip(3)]);
  e.run('showApp(); visibleItems = initial; renderFeed();');
  const card = e.document.querySelector('[data-id="item-2"]');
  card.querySelector('.expand-button').click(); e.scroll(110);
  e.set('updated', [clip(0), clip(1), clip(2)]);
  e.run('visibleItems = updated; renderFeed();');
  assert.equal(e.document.querySelector('[data-id="item-2"]'), card);
  assert.ok(card.querySelector('.clip-text').classList.contains('expanded'));
  assert.equal(e.document.querySelector('[data-id="item-3"]'), null);
  assert.equal(e.getScroll(), 210);
});
test('refresh reconciles all loaded pages through a deleted boundary instead of collapsing to page one', async () => {
  const e = await environment(), initial = Array.from({ length: 60 }, (_, i) => clip(i + 1));
  e.set('initial', initial); e.run('showApp(); visibleItems = initial; renderFeed();');
  const card = e.document.querySelector('[data-id="item-45"]'); card.querySelector('.expand-button').click();
  const changed = [clip(0), ...initial.filter(item => item.id !== 'item-60'), clip(61)];
  e.respond(path => {
    const page = new URL(path, 'https://test').searchParams.get('cursor');
    const offset = Number(page || 0);
    return Response.json({ items: changed.slice(offset, offset + 30), cursor: offset + 30 < changed.length ? String(offset + 30) : null });
  });
  await e.run('loadFeed(false, true)');
  assert.equal(e.document.querySelectorAll('.clip-card').length, 61);
  assert.equal(e.document.querySelector('[data-id="item-45"]'), card);
  assert.ok(card.querySelector('.clip-text').classList.contains('expanded'));
  assert.ok(e.document.querySelector('[data-id="item-61"]'));
});
test('session expiry preserves draft text, files and retry identifiers; explicit logout clears them', async () => {
  const e = await environment(); e.set('file', new File(['data'], 'test.txt'));
  e.run("showApp(); $('#text-input').value = 'unfinished'; pendingFiles = [file]; textAttempt = { request_id: 'stable' }; renderPending();");
  await assert.rejects(e.run("api('/api/state')"));
  assert.equal(e.document.querySelector('#text-input').value, 'unfinished');
  assert.equal(e.run('pendingFiles[0]'), e.run('file'));
  assert.equal(e.run('textAttempt.request_id'), 'stable');
  e.run('showApp()'); e.respond(() => Response.json({ ok: true }));
  e.document.querySelector('#logout').click(); await tick();
  assert.equal(e.document.querySelector('#text-input').value, '');
  assert.equal(e.run('pendingFiles.length'), 0); assert.equal(e.run('textAttempt'), null);
});
test('text retry after a lost response reuses the same request identifier and retains input until confirmed', async () => {
  const e = await environment(); let writes = 0;
  e.run("showApp(); $('#text-input').value = 'send once';");
  e.respond((path, options) => {
    if (path === '/api/items' && options.method === 'POST') {
      if (++writes === 1) throw new TypeError('Response lost');
      return Response.json({ id: 'sent' }, { status: 201 });
    }
    return Response.json(path === '/api/state' ? state : { items: [], cursor: null });
  });
  await e.submit(); assert.equal(e.document.querySelector('#text-input').value, 'send once');
  await e.submit(); assert.equal(e.document.querySelector('#text-input').value, '');
  const bodies = e.requests.filter(r => r.options.method === 'POST').map(r => JSON.parse(r.options.body));
  assert.equal(bodies.length, 2); assert.equal(bodies[0].request_id, bodies[1].request_id);
});
test('idle polling backs off, activity resets it, and offline/hidden pages stop scheduling requests', async () => {
  const e = await environment(); e.run('showApp()');
  e.respond(path => Response.json(path === '/api/state' ? state : { items: [], cursor: null }));
  await e.run('refresh(true)'); assert.equal(e.run('pollDelay'), 5000);
  for (let i = 0; i < 5; i++) await e.run('refresh()');
  assert.equal(e.run('pollDelay'), 60000);
  await e.run('refresh(true)'); assert.equal(e.run('pollDelay'), 5000);
  e.run('navigator.onLine = false; schedulePoll()'); assert.equal(e.timers.size, 0);
  e.run('navigator.onLine = true; document.hidden = true; schedulePoll()'); assert.equal(e.timers.size, 0);
});
test('request timeout releases synchronization and send controls while preserving the draft', async () => {
  const e = await environment();
  e.run("showApp(); $('#text-input').value = 'keep';");
  e.respond(() => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); });
  await e.submit();
  assert.equal(e.run('sending || refreshing'), false);
  assert.equal(e.document.querySelector('#text-input').value, 'keep');
  assert.equal(e.document.querySelector('#send-button').disabled, false);
  assert.match(e.document.querySelector('#send-error').textContent, /超时/);
  assert.ok(e.requests.every(r => r.options.signal instanceof AbortSignal));
});
test('thumbnail cards fetch the derivative while full preview and downloads retain original URLs', async () => {
  const e = await environment();
  e.set('picture', clip(1, { kind: 'image', name: 'photo.png', size: 1000000, thumbnail_size: 50000 }));
  e.run('showApp(); visibleItems = [picture]; renderFeed();');
  assert.equal(e.document.querySelector('.image-preview-button img').src, '/api/items/item-1/thumbnail');
  e.document.querySelector('.image-preview-button').click();
  assert.equal(e.document.querySelector('#preview-image').src, '/api/items/item-1/content?preview=1');
  assert.equal(e.document.querySelector('#preview-download').href, '/api/items/item-1/content');
});
test('expired cards are removed from both state and DOM, restoring the empty state', async () => {
  const e = await environment(); e.set('old', clip(1, { expires_at: 1 }));
  e.run('showApp(); visibleItems = [old]; renderFeed();');
  assert.equal(e.run('visibleItems.length'), 0);
  assert.equal(e.document.querySelectorAll('.clip-card').length, 0);
  assert.equal(e.document.querySelector('#empty-state').hidden, false);
});

test('an old unauthorized response cannot close a newly authenticated session', async () => {
  const e = await environment(); e.run('showApp()');
  let finish;
  e.respond(() => new Promise(resolve => { finish = resolve; }));
  const old = e.run("api('/api/state')");
  e.run('showApp()');
  finish(Response.json({ error: 'expired' }, { status: 401 }));
  await assert.rejects(old);
  assert.equal(e.run('authenticated'), true);
});
test('new cards do not move the page when the user is at the top', async () => {
  const e = await environment(); e.set('initial', [clip(1)]);
  e.run('showApp(); visibleItems = initial; renderFeed()');
  e.set('updated', [clip(0), clip(1)]); e.run('visibleItems = updated; renderFeed()');
  assert.equal(e.getScroll(), 0);
});
