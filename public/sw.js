/* SafeTransit Service Worker — offline caching + subway dead-zone queue (cache-first, v12: collapsible queue + expandable details/remove + local-time display + mobile drawer/backdrop/scroll-lock + <=420px header fix + live camera capture + on-device OCR/quick-phrase chips + standalone safe-area nav + anti-abuse corroboration/throttle + OCR confidence gate + opt-in server scene description + live-only confirmed feed, no demo data) */
const CACHE = 'safetransit-v12';
const CORE = [
  './',
  './index.html',
  './manifest.json',
  './icon.svg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(CORE)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Cache-first for same-scope GETs; network fallback keeps subway dead zones usable.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith('/apps/safetransit/')) return;
  event.respondWith(
    caches.match(req, { ignoreSearch: false }).then(
      (hit) =>
        hit ||
        fetch(req).then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
          return res;
        }).catch(() => caches.match('./index.html'))
    )
  );
});
