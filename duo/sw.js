// Offline shell for the phone-to-phone camera page. Own scope (/duo/) and own cache name, so it never touches the main app's cache.
importScripts('../version.js');

const CACHE = `duo-${self.APP_VERSION}-${self.APP_BUILD}`;
const SHELL = [
  './', './index.html', './duo.css', './pairing.js', './relay.js', './app.js', './manifest.webmanifest',
  './vendor/fflate.js', './vendor/qrcode.js', './vendor/jsQR.js',
  '../version.js', '../icons/icon-192.png', '../icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.all(SHELL.map(async (u) => {
      const res = await fetch(new Request(u, { cache: 'reload' }));      // bypass the HTTP cache: never store stale files
      if (!res.ok) throw new Error(`precache ${u}: ${res.status}`);
      await cache.put(u, res);
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('duo-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try { return await fetch(req); }
    catch (_) { return req.mode === 'navigate' ? ((await cache.match('./index.html')) || Response.error()) : Response.error(); }
  })());
});
