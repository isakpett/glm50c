// Offline support for Lasermåler.
// Network first (new versions show up right away when there is signal),
// falling back to the saved copy when the network is missing or too slow.
const CACHE = 'lasermaler-v3';
const FILES = [
  './', './index.html', './styles.css', './app.js', './icon.svg', './icon-180.png',
  './fonts/BarlowCondensed-SemiBold.ttf', './fonts/BarlowCondensed-Bold.ttf', './fonts/Barlow-Regular.ttf',
];
const TIMEOUT_MS = 3000;

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;

  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    // The app is one page: any page request (with or without ?query) uses the saved index.html.
    const key = req.mode === 'navigate' ? './index.html' : req;
    const network = fetch(req).then(res => {
      if (res.ok) cache.put(key, res.clone());
      return res;
    });
    const timeout = new Promise(resolve => setTimeout(resolve, TIMEOUT_MS, null));
    try {
      const res = await Promise.race([network, timeout]);
      if (res) return res;
    } catch { /* offline */ }
    const saved = await cache.match(key, { ignoreSearch: true });
    return saved || network;     // nothing saved yet: let the network attempt finish (or fail)
  })());
});
