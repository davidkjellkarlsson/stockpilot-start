// Sparar startsidans egna filer, så att sidan öppnas utan nät. Rör aldrig anropen till GitHub:
// appens kod och datan sparas av loader.js, inte här.
const CACHE = 'sp-loader-1';
const FILES = ['./', 'index.html', 'loader.js', 'loader.css', 'manifest.webmanifest',
  'icon-180.png', 'icon-192.png', 'icon-512.png'];
const OWN = new Set(FILES.map((file) => new URL(file, self.registration.scope).pathname));

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((names) => Promise.all(names
      .filter((name) => name.startsWith('sp-loader-') && name !== CACHE)
      .map((name) => caches.delete(name))))
    .then(() => self.clients.claim()));
});

// Sparad kopia först, och en ny hämtas i bakgrunden till nästa gång.
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || !OWN.has(url.pathname)) return;
  const fresh = fetch(event.request).then(async (response) => {
    if (response.ok) await (await caches.open(CACHE)).put(url.pathname, response.clone());
    return response;
  });
  event.waitUntil(fresh.catch(() => undefined));
  event.respondWith(caches.open(CACHE)
    .then((cache) => cache.match(url.pathname))
    .then((saved) => saved || fresh));
});
