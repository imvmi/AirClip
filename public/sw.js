// Cache only this explicit public fallback. API responses, files and the app's
// authenticated screen never enter Cache Storage. Bump the version when changing it.
const CACHE_PREFIX = 'shijian-offline-';
importScripts('/share-store.js', '/share-target.js');
const CACHE_NAME = `${CACHE_PREFIX}v4`;
const OFFLINE_URL = '/offline';
const PUBLIC_FILES = [OFFLINE_URL, '/style.css', '/theme.js', '/offline.js', '/favicon.svg', '/share', '/share.js', '/client.js', '/share-store.js'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(PUBLIC_FILES)));
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin === self.location.origin && url.pathname === '/share-target' && request.method === 'POST' && request.mode === 'navigate') {
    event.respondWith(receiveShare(request));
    return;
  }
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  // Downloads can be navigations too. Only the home page gets an offline fallback.
  const home = request.mode === 'navigate' && url.pathname === '/';
  const share = request.mode === 'navigate' && url.pathname === '/share';
  const publicFile = !url.search && PUBLIC_FILES.includes(url.pathname);
  if (!home && !share && !publicFile) return;
  event.respondWith((async () => {
    try {
      return await fetch(request);
    } catch {
      const cache = await caches.open(CACHE_NAME);
      const fallback = await cache.match(home ? OFFLINE_URL : url.pathname);
      return fallback || new Response('当前无法连接，请联网后重试。', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
  })());
});
