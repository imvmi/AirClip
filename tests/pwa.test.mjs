import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const origin = 'https://clipboard.test';
const source = await readFile('public/sw.js', 'utf8');
function serviceWorker({ offline = false } = {}) {
  const handlers = {};
  const stores = new Map();
  const network = [];
  const writes = [];
  const caches = {
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      const data = stores.get(name);
      return {
        async addAll(paths) {
          for (const path of paths) {
            writes.push(path);
            data.set(path, new Response(path === '/offline' ? 'OFFLINE PAGE' : 'PUBLIC ASSET'));
          }
        },
        async match(path) { return data.get(path)?.clone(); }
      };
    },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); }
  };
  vm.runInNewContext(source, {
    self: { location: { origin }, clients: { claim: async () => {} }, addEventListener: (name, handler) => { handlers[name] = handler; } },
    caches, URL, Response,
    importScripts() {},
    fetch: async request => {
      network.push(request.url);
      if (offline) throw new TypeError('Network unavailable');
      return new Response('LIVE RESPONSE');
    }
  });
  return {
    stores, writes, network,
    async lifecycle(name) { let work; handlers[name]({ waitUntil: promise => { work = promise; } }); await work; },
    fetch(path, { method = 'GET', mode = 'cors' } = {}) {
      let result;
      handlers.fetch({ request: { url: new URL(path, origin).href, method, mode }, respondWith: promise => { result = promise; } });
      return result;
    }
  };
}

test('manifest provides standalone launch and valid PNG icons, including Apple and maskable icons', async () => {
  const manifest = JSON.parse(await readFile('public/manifest.webmanifest', 'utf8'));
  assert.equal(manifest.id, '/');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.name && manifest.short_name);
  assert.ok(manifest.icons.some(icon => icon.sizes === '192x192' && icon.purpose === 'any'));
  assert.ok(manifest.icons.some(icon => icon.sizes === '512x512' && icon.purpose === 'any'));
  assert.ok(manifest.icons.some(icon => icon.purpose === 'maskable'));
  for (const icon of [...manifest.icons, { src: '/icons/apple-touch-icon.png', sizes: '180x180' }]) {
    const png = await readFile(`public${icon.src}`);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, icon.sizes);
  }
});

test('offline home launch uses a public fallback; all private and unknown requests bypass the service worker', async () => {
  const worker = serviceWorker({ offline: true });
  await worker.lifecycle('install');
  assert.equal(await (await worker.fetch('/', { mode: 'navigate' })).text(), 'OFFLINE PAGE');
  assert.equal(await (await worker.fetch('/?from=desktop', { mode: 'navigate' })).text(), 'OFFLINE PAGE');
  assert.equal(await (await worker.fetch('/style.css')).text(), 'PUBLIC ASSET');
  for (const path of ['/api/state', '/api/items', '/api/items/id/content', '/api/items/id/content?preview=1', '/unknown', 'https://external.test/']) {
    for (const mode of ['cors', 'navigate']) assert.equal(worker.fetch(path, { mode }), undefined, path);
  }
  assert.equal(worker.fetch('/', { method: 'POST', mode: 'navigate' }), undefined);
  assert.equal(worker.fetch('/style.css?private=1'), undefined);
  assert.ok(worker.writes.every(path => !path.startsWith('/api/') && path !== '/'));
});

test('online pages always come from the network and are never written into offline storage', async () => {
  const worker = serviceWorker();
  await worker.lifecycle('install');
  const writesBefore = [...worker.writes];
  assert.equal(await (await worker.fetch('/', { mode: 'navigate' })).text(), 'LIVE RESPONSE');
  assert.equal(await (await worker.fetch('/style.css')).text(), 'LIVE RESPONSE');
  assert.deepEqual(worker.writes, writesBefore);
  assert.deepEqual(worker.network, [`${origin}/`, `${origin}/style.css`]);
});

test('activation removes only previous app offline caches, preserving unrelated storage', async () => {
  const worker = serviceWorker();
  worker.stores.set('shijian-offline-obsolete', new Map());
  worker.stores.set('unrelated-cache', new Map());
  await worker.lifecycle('install');
  await worker.lifecycle('activate');
  assert.equal(worker.stores.has('shijian-offline-obsolete'), false);
  assert.equal(worker.stores.has('unrelated-cache'), true);
  assert.equal([...worker.stores.keys()].filter(key => key.startsWith('shijian-offline-')).length, 1);
});

test('missing offline cache returns an explicit unavailable response', async () => {
  const worker = serviceWorker({ offline: true });
  assert.equal((await worker.fetch('/', { mode: 'navigate' })).status, 503);
});

const installSource = await readFile('public/pwa.js', 'utf8');
function installUI({ ios = false, standalone = false } = {}) {
  const listeners = {};
  function element() {
    return { hidden: false, disabled: false, textContent: '', dataset: {}, handlers: {},
      addEventListener(name, fn) { this.handlers[name] = fn; },
      showModal() { this.open = true; }, close() { this.open = false; }, append() {} };
  }
  const nodes = Object.fromEntries(['#install-dialog', '#install-hint', '#install-now', '#install-status', '#close-install', '.settings-content'].map(id => [id, element()]));
  const entries = [element()];
  vm.runInNewContext(installSource, {
    document: {
      querySelector: selector => nodes[selector],
      querySelectorAll: () => entries,
      createElement: () => { const node = element(); entries.push(node); return node; }
    },
    window: { matchMedia: () => ({ matches: standalone, addEventListener() {} }), addEventListener: (name, fn) => { listeners[name] = fn; } },
    navigator: { userAgent: ios ? 'iPhone' : 'Chrome', platform: '', maxTouchPoints: 0 }
  });
  return { nodes, entries, listeners };
}

test('native install prompt runs only on user click and installed mode hides both entries', async () => {
  const ui = installUI();
  let prompts = 0, prevented = false;
  ui.listeners.beforeinstallprompt({ preventDefault() { prevented = true; }, async prompt() { prompts++; }, userChoice: Promise.resolve({ outcome: 'accepted' }) });
  assert.equal(prevented, true);
  assert.equal(prompts, 0);
  assert.equal(ui.nodes['#install-now'].hidden, false);
  ui.entries[0].handlers.click();
  assert.equal(ui.nodes['#install-dialog'].open, true);
  await ui.nodes['#install-now'].handlers.click();
  assert.equal(prompts, 1);
  assert.equal(ui.nodes['#install-dialog'].open, false);
  ui.listeners.appinstalled();
  assert.ok(ui.entries.every(entry => entry.hidden));
  assert.ok(installUI({ standalone: true }).entries.every(entry => entry.hidden));
});

test('iOS gets manual installation instructions and dismissed native prompts can be retried later', async () => {
  const ios = installUI({ ios: true });
  assert.match(ios.nodes['#install-hint'].textContent, /Safari.*添加到主屏幕/);
  assert.equal(ios.nodes['#install-now'].hidden, true);
  const ui = installUI();
  ui.entries[0].handlers.click();
  const prompt = { preventDefault() {}, async prompt() {}, userChoice: Promise.resolve({ outcome: 'dismissed' }) };
  ui.listeners.beforeinstallprompt(prompt);
  await ui.nodes['#install-now'].handlers.click();
  assert.equal(ui.nodes['#install-dialog'].open, true);
  assert.equal(ui.nodes['#install-now'].hidden, true);
  ui.listeners.beforeinstallprompt(prompt);
  assert.equal(ui.nodes['#install-now'].hidden, false);
});
