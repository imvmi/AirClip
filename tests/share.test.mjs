import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { IDBFactory } from 'fake-indexeddb';

const storeCode = await readFile('public/share-store.js', 'utf8');
const receiverCode = await readFile('public/share-target.js', 'utf8');
const swCode = await readFile('public/sw.js', 'utf8');
const origin = 'https://clipboard.test';
function environment() {
  const handlers = {}, indexedDB = new IDBFactory();
  const context = vm.createContext({ indexedDB, crypto, TextEncoder, URL, Response, Blob,
    self: { location: { origin }, addEventListener(name, fn) { handlers[name] = fn; } },
    importScripts() {},
    caches: { open: async () => ({ match: async path => new Response(`PUBLIC ${path}`) }) },
    fetch: async () => { throw new Error('Offline'); }
  });
  vm.runInContext(storeCode, context);
  vm.runInContext(receiverCode, context);
  vm.runInContext(swCode, context);
  return { store: context.ShareStore, receive: context.receiveShare, handlers, indexedDB };
}
function form({ text = '来自手机的文字', file = false } = {}) {
  const data = new FormData(); data.set('text', text);
  if (file) data.append('files', new File(['file content'], '笔记.txt', { type: 'text/plain' }));
  return data;
}
const post = body => new Request(`${origin}/share-target`, { method: 'POST', body });

test('manifest registers multipart text, links and arbitrary files at the guarded share route', async () => {
  const { share_target: target } = JSON.parse(await readFile('public/manifest.webmanifest', 'utf8'));
  assert.equal(target.action, '/share-target'); assert.equal(target.method, 'POST');
  assert.equal(target.enctype, 'multipart/form-data');
  assert.deepEqual(target.params, { title: 'title', text: 'text', url: 'url', files: [{ name: 'files', accept: ['*/*'] }] });
});

test('share receiver stages mixed data offline and redirects with only a random draft ID', async () => {
  const { store, receive } = environment();
  const data = form({ file: true }); data.set('title', '页面标题'); data.set('url', 'https://example.com/private');
  const response = await receive(post(data));
  assert.equal(response.status, 303); assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const location = new URL(response.headers.get('Location'));
  assert.equal(location.pathname, '/share'); assert.deepEqual([...location.searchParams.keys()], ['id']);
  const draft = await store.get(location.searchParams.get('id'));
  assert.equal(draft.text, '页面标题\n\n来自手机的文字\n\nhttps://example.com/private');
  assert.equal(draft.files[0].name, '笔记.txt');
  assert.equal(draft.files[0].type, 'text/plain');
  assert.equal(await draft.files[0].blob.text(), 'file content');
  assert.equal(draft.sent, 0);
});

test('share parsing deduplicates exact title/text/url and enforces text, count, file and aggregate limits', () => {
  const { store } = environment();
  const data = form(); data.set('title', '来自手机的文字'); data.set('url', '来自手机的文字');
  assert.equal(store.parse(data).text, '来自手机的文字');
  assert.throws(() => store.parse(form({ text: '中'.repeat(22000) })), { code: 'text-large' });
  const files = (...sizes) => ({ get: () => null, getAll: () => sizes.map(size => ({ name: 'x', size })) });
  assert.throws(() => store.parse(files(0)), { code: 'empty-file' });
  assert.throws(() => store.parse(files(20 * 1024 * 1024 + 1)), { code: 'file-large' });
  assert.throws(() => store.parse(files(...Array(11).fill(1))), { code: 'too-many-files' });
  assert.throws(() => store.parse(files(...Array(3).fill(20 * 1024 * 1024))), { code: 'total-large' });
  assert.throws(() => store.parse(new FormData()), { code: 'empty' });
});

test('malformed, oversize and empty POSTs return a safe error and persist nothing', async () => {
  const { store, receive } = environment();
  const bad = await receive(new Request(`${origin}/share-target`, { method: 'POST', body: 'secret-text' }));
  assert.equal(new URL(bad.headers.get('Location')).searchParams.get('error'), 'invalid');
  const big = await receive(new Request(`${origin}/share-target`, { method: 'POST', body: 'x', headers: { 'Content-Type': 'multipart/form-data; boundary=x', 'Content-Length': String(52 * 1024 * 1024) } }));
  assert.equal(new URL(big.headers.get('Location')).searchParams.get('error'), 'total-large');
  const empty = await receive(post(new FormData()));
  assert.equal(new URL(empty.headers.get('Location')).searchParams.get('error'), 'empty');
  assert.equal((await store.list()).length, 0);
});

test('partial sending checkpoints preserve remaining files across page reload; cancel removes draft', async () => {
  const { store } = environment();
  const id = await store.create(form({ file: true }));
  let draft = await store.get(id); draft.text = ''; draft.sent = 1;
  await store.save(draft);
  draft = await store.get(id);
  assert.equal(draft.text, ''); assert.equal(draft.sent, 1);
  assert.equal(await draft.files[0].blob.text(), 'file content');
  await store.remove(id); assert.equal(await store.get(id), undefined);
});

test('local inbox caps simultaneous drafts and removes expired entries on access', async () => {
  const { store } = environment();
  const ids = await Promise.all([store.create(form()), store.create(form()), store.create(form())]);
  await assert.rejects(store.create(form()), { code: 'inbox-full' });
  const draft = await store.get(ids[0]); draft.expiresAt = Date.now() - 1;
  await store.save(draft);
  assert.equal(await store.get(ids[0]), undefined);
  assert.equal((await store.list()).length, 2);
  assert.ok(await store.create(form()));
});

test('only same-origin share-target navigation POSTs are intercepted; API requests bypass the worker', async () => {
  const { handlers } = environment();
  for (const [url, method, mode] of [
    [`${origin}/api/items`, 'POST', 'cors'], [`${origin}/api/items/id/content`, 'GET', 'navigate'],
    [`${origin}/share-target`, 'POST', 'cors'], ['https://other.test/share-target', 'POST', 'navigate']
  ]) {
    let intercepted = false;
    handlers.fetch({ request: { url, method, mode }, respondWith() { intercepted = true; } });
    assert.equal(intercepted, false, url);
  }
  const request = post(form()); let response;
  handlers.fetch({ request: { url: request.url, method: 'POST', mode: 'navigate', headers: request.headers, body: request.body }, respondWith(value) { response = value; } });
  assert.equal((await response).status, 303);
  handlers.fetch({ request: { url: `${origin}/share?id=local-id`, method: 'GET', mode: 'navigate' }, respondWith(value) { response = value; } });
  assert.equal(await (await response).text(), 'PUBLIC /share');
});

test('share-page text retry survives a reload with the same persisted request identifier', async () => {
  const { parseHTML } = await import('linkedom');
  const [html, clientCode, shareCode] = await Promise.all([
    readFile('public/share.html', 'utf8'), readFile('public/client.js', 'utf8'), readFile('public/share.js', 'utf8')
  ]);
  const { store } = environment(), id = await store.create(form());
  const requests = [];
  const tick = () => new Promise(resolve => setImmediate(resolve));
  async function page(lostResponse) {
    const { document, Event } = parseHTML(html), handlers = {};
    const shareForm = document.querySelector('#share-form');
    Object.defineProperty(shareForm, 'elements', { get: () => [...shareForm.querySelectorAll('input, select, button')] });
    // Capture and await the actual async submit handler so IndexedDB commits are included.
    const addEventListener = shareForm.addEventListener.bind(shareForm);
    shareForm.addEventListener = (type, fn) => { handlers[type] = fn; addEventListener(type, fn); };
    const context = vm.createContext({ document, ShareStore: store, URLSearchParams, TextEncoder, AbortSignal,
      crypto, Blob, TypeError, SyntaxError, location: { search: `?id=${id}` }, history: { replaceState() {} },
      navigator: { locks: { request: async (_name, _options, fn) => fn({}) } },
      localStorage: { getItem: () => null }, window: { addEventListener() {} },
      fetch: async (path, options) => {
        if (path === '/api/items') {
          requests.push(JSON.parse(options.body));
          const saved = await store.get(id);
          assert.equal(saved.textAttempt.request_id, requests.at(-1).request_id);
          if (lostResponse) throw new TypeError('lost');
          return Response.json({ id: 'sent' }, { status: 201 });
        }
        return Response.json({});
      }
    });
    vm.runInContext(clientCode, context); vm.runInContext(shareCode, context);
    for (let i = 0; i < 40 && shareForm.hidden; i++) await tick();
    assert.equal(shareForm.hidden, false);
    await handlers.submit(new Event('submit', { cancelable: true }));
    return document;
  }
  await page(true);
  assert.ok((await store.get(id)).text);
  const document = await page(false);
  assert.equal(requests.length, 2); assert.equal(requests[0].request_id, requests[1].request_id);
  assert.equal(await store.get(id), undefined);
  assert.equal(document.querySelector('#share-title').textContent, '已放进你的空间。');
});
