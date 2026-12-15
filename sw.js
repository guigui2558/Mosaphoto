/*
 * Service worker de Mosaphoto : rend l'application installable et utilisable
 * hors ligne. Stratégie "réseau d'abord" : en ligne, on a toujours la dernière
 * version (le cache HTTP du navigateur évite de tout retélécharger) ; hors ligne,
 * on sert la copie gardée en cache. Les photos ne passent jamais par ici.
 */
const VERSION = 'mosaphoto-v7';
const SHELL = [
  './', 'index.html', 'denoise.html', 'manifest.webmanifest',
  'css/style.css',
  'js/app.js', 'js/layout.js', 'js/layout-worker.js', 'js/pwa.js',
  'js/denoise-app.js', 'js/denoise-engine.js', 'js/dng-writer.js',
  'vendor/libraw-wasm/index.js', 'vendor/libraw-wasm/worker.js', 'vendor/libraw-wasm/libraw.wasm',
  'icons/favicon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    try {
      // no-cache : revalide auprès du serveur (ETag), pour avoir les mises à jour tout de suite.
      const res = await fetch(req.mode === 'navigate' ? req.url : req, { cache: 'no-cache' });
      if (res.ok && res.type === 'basic') cache.put(req, res.clone());
      return res;
    } catch (err) {
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return hit;
      if (req.mode === 'navigate') return (await cache.match('index.html')) || Response.error();
      throw err;
    }
  })());
});
