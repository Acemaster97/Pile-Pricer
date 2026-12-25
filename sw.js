// Lets Chrome install the app and open it without internet once the card data has been downloaded.
// New versions you upload to GitHub are picked up the next time it opens online.
const SHELL = 'pp-shell';
self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(caches.open(SHELL).then(c => c.addAll(['./', 'app.js', 'scan-worker.js', 'manifest.webmanifest']))); });
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.includes('/data/')) return;
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok){ const copy = r.clone(); e.waitUntil(caches.open(SHELL).then(c => c.put(e.request, copy))); }
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch:true }).then(r => r || Response.error())));
});
