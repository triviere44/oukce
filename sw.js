/* Oukcé's service worker: keeps the game on the phone so that it opens without network.
   The game's own files are kept per version (e06a1f8eed): a new version is fetched in the background, and the page
   takes it the next time it is left. The map tiles are kept apart and stay from one version to the next. */
const V = 'e06a1f8eed';
const CORE = ["./", "index.html", "confidentialite.html", "kc.js", "kc.css", "bags3d.js", "bags/argent-o.webp", "bags/argent.webp", "bags/bois-o.webp", "bags/bois.webp", "bags/legendaire-o.webp", "bags/legendaire.webp", "bags/or-o.webp", "bags/or.webp", "kc-config.js", "zone.js", "tuiles.js", "manifest.webmanifest", "fr/demo1.json", "fr/reperes.json", "fr/voisins.json", "fr/france.webp", "fr/ile.webp", "fonts/fonts.css", "fonts/fredoka-latin-700-normal.woff2", "fonts/fredoka-latin-ext-700-normal.woff2", "fonts/lilita-one-latin-400-normal.woff2", "fonts/lilita-one-latin-ext-400-normal.woff2", "fonts/nunito-latin-600-normal.woff2", "fonts/nunito-latin-700-normal.woff2", "fonts/nunito-latin-800-normal.woff2", "fonts/nunito-latin-ext-600-normal.woff2", "fonts/nunito-latin-ext-700-normal.woff2", "fonts/nunito-latin-ext-800-normal.woff2", "icons/icon.svg", "icons/favicon-32.png", "icons/icon-192.png", "icons/icon-512.png", "icons/maskable-192.png", "icons/maskable-512.png", "icons/apple-touch-icon.png"];
const WARM = [];
const C_CORE = 'kc-core-' + V, C_FR = 'kc-fr-5c9ebe9c', C_TILES = 'kc-tiles-1', C_IGN = 'kc-ign-1', IGN_MAX = 6000;
let puts = 0;
// the IGN pictures are kept up to IGN_MAX (about 150 MB); beyond, the oldest go first
async function trim(c) { const k = await c.keys(); for (const r of k.slice(0, Math.max(0, k.length - IGN_MAX))) await c.delete(r); }

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(C_CORE);
    await c.addAll(CORE.map(u => new Request(u, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if ((k.startsWith('kc-core-') && k !== C_CORE) || (k.startsWith('kc-fr-') && k !== C_FR)) await caches.delete(k);   // C_FR: named after what is in fr/, so changed data never stay behind
    await self.clients.claim();
  })());
});

// the map of the whole territory at the first zoom levels, fetched quietly when the page asks (not while activating:
// that would hold the page's own requests)
self.addEventListener('message', e => {
  if (e.data !== 'warm') return;
  e.waitUntil((async () => {
    const t = await caches.open(C_TILES);
    for (const u of WARM) {
      try { if (!(await t.match(u))) { const r = await fetch(u); if (r.ok) await t.put(u, r); } } catch (x) {}
    }
  })());
});

self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET') return;
  const url = new URL(r.url);
  if (url.host === 'data.geopf.fr' && url.pathname === '/wmts') {   // the IGN map of a zone: kept, so it shows without network
    e.respondWith((async () => {
      const c = await caches.open(C_IGN), hit = await c.match(r);
      if (hit) return hit;
      const res = await fetch(r);
      if (res.ok && r.cache !== 'force-cache') { await c.put(r, res.clone()); if (++puts % 200 === 0) trim(c); }
      return res;
    })());
    return;
  }
  if (url.origin !== location.origin) return;                // the server of accounts is never kept
  const scope = new URL(self.registration.scope);
  const rel = url.pathname.startsWith(scope.pathname) ? url.pathname.slice(scope.pathname.length) : url.pathname;
  if (/^t\/r\d+_\d+_\d+\.webp$/.test(rel)) {
    e.respondWith((async () => {
      const t = await caches.open(C_TILES), hit = await t.match(r);
      if (hit) return hit;
      const res = await fetch(r);
      if (res.ok) t.put(r, res.clone());
      return res;
    })());
    return;
  }
  if (/^fr\/((routes|lab\d+)\/)?[A-Za-z0-9_]+\.json$/.test(rel)) {
    e.respondWith((async () => {
      const own = await caches.match(r, { cacheName: C_CORE }); if (own) return own;   // the example zone comes with the version of the game
      const c = await caches.open(C_FR), hit = await c.match(r);
      if (hit) return hit;
      const res = await fetch(r);
      if (res.ok) c.put(r, res.clone());
      return res;
    })());
    return;
  }
  if (r.mode === 'navigate') {   // two pages: the game, and the one on privacy
    const p = rel === 'confidentialite.html' ? rel : 'index.html';
    e.respondWith((async () => (await caches.match(p, { cacheName: C_CORE })) || fetch(r))());
    return;
  }
  e.respondWith((async () => (await caches.match(r, { cacheName: C_CORE, ignoreSearch: true })) || fetch(r))());
});
