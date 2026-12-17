const CACHE_NAME = 'quant-verdict-v8';
const ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/quant.css',
  './js/app.js',
  './js/data.js',
  './js/indicators.js',
  './js/verdict.js',
  './js/charts.js',
  './js/mock-trade.js',
  './js/firebase-config.js',
  './js/firebase.js',
  './js/vault.js',
  './js/me.js'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      // Cache each asset independently instead of cache.addAll(), which
      // fails the ENTIRE install if even one URL 404s — across repeated
      // redeploys that's an easy way to silently end up with no active
      // service worker at all, which fails Chrome's installability check
      // and demotes the site to a bare "Add to Home Screen" shortcut
      // instead of the full app install prompt.
      Promise.allSettled(
        ASSETS.map((url) =>
          fetch(url)
            .then((res) => (res.ok ? cache.put(url, res) : null))
            .catch(() => null)
        )
      )
    )
  );
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// Requests the service worker must NOT touch. Firebase talks to Google over
// POSTs and long-lived streaming responses; routing those through
// respondWith() buffers them (and cache.put() on a never-ending stream grows
// without bound) and can break sign-in and live sync. The Apps Script JSONP
// calls are unique per request, so caching them only fills storage with
// responses that can never be reused.
const BYPASS_HOSTS = [
  'firestore.googleapis.com',
  'identitytoolkit.googleapis.com',
  'securetoken.googleapis.com',
  'firebaseinstallations.googleapis.com',
  'firebase.googleapis.com',
  'www.googleapis.com',
  'apis.google.com',
  'accounts.google.com',
  'script.google.com',
  'script.googleusercontent.com'
];
function shouldBypass(request) {
  if (request.method !== 'GET') return true;
  const host = new URL(request.url).hostname;
  return BYPASS_HOSTS.indexOf(host) !== -1 || /\.(firebaseapp\.com|firebaseio\.com)$/.test(host);
}

self.addEventListener('fetch', (e) => {
  if (shouldBypass(e.request)) return; // let the browser handle it natively
  e.respondWith(
    // cache: 'reload' forces this fetch to bypass the browser's own HTTP
    // cache and always hit the network, not just prefer it. Without this,
    // a "network-first" strategy can still silently serve a stale asset —
    // fetch() otherwise honors normal HTTP cache-control/expiry headers on
    // its own, before this handler's fallback logic ever gets a say, which
    // is exactly how an updated CSS file could keep failing to show up.
    fetch(e.request, { cache: 'reload' })
      .then((res) => {
        // Keep the cache fresh with whatever we just successfully fetched,
        // so offline fallback (below) stays reasonably up to date too.
        const copy = res.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(e.request, copy)).catch(() => {});
        return res;
      })
      .catch(() => caches.match(e.request))
  );
});
