/* Service worker: makes repeat visits and flaky phone connections cheaper. It never changes what the page shows, only where the bytes come from.
 *  - data/*.bin?v=<token> cache-first. The URL carries the file's own version, so a given URL never changes; a chunk that grows while a run is being built gets a new
 *                         token, while the finished ones keep theirs and stay cached. One cache, the newest DATA_MAX files kept.
 *  - data/manifest.json   network first (it is the thing that says a new run exists); the last copy is the fallback when offline.
 *  - everything else on this site (page, scripts, styles, basemap)  stale-while-revalidate for the page, cache-first for the content-hashed files (their URL changes when they do).
 * Map tiles from other sites are not touched. */
'use strict';
const STATIC = 'wxb-static-v1', DATA_PREFIX = 'wxb-data-', DATA_CACHE = DATA_PREFIX + 'files', DATA_MAX = 700;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if ((k.startsWith('wxb-static-') && k !== STATIC) || (k.startsWith(DATA_PREFIX) && k !== DATA_CACHE)) await caches.delete(k);          // caches of the one-per-run scheme
  await self.clients.claim();
})()));

async function dataFirst(req) {
  const cache = await caches.open(DATA_CACHE);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) {
    await cache.put(req, res.clone());
    const keys = await cache.keys();
    for (const k of keys.slice(0, Math.max(0, keys.length - DATA_MAX))) cache.delete(k);          // oldest first: files of runs the page no longer uses
  }
  return res;
}
async function networkFirst(req) {
  const cache = await caches.open(STATIC);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(req.url.split('?')[0], res.clone());
    return res;
  } catch (e) {
    const hit = await cache.match(req.url.split('?')[0]);
    if (hit) return hit;
    throw e;
  }
}
async function staleWhileRevalidate(req) {
  const cache = await caches.open(STATIC), hit = await cache.match(req), fresh = fetch(req).then((res) => { if (res.ok) cache.put(req, res.clone()); return res; });
  if (hit) { fresh.catch(() => {}); return hit; }
  return fresh;
}
async function hashedFirst(req) {
  const cache = await caches.open(STATIC), hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone());
  return res;
}

self.addEventListener('fetch', (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  const dir = location.pathname.replace(/[^/]*$/, ''), rel = url.pathname.slice(dir.length);
  if (rel.startsWith('data/') && rel.endsWith('.bin') && url.searchParams.get('v')) e.respondWith(dataFirst(req));
  else if (rel === 'data/manifest.json') e.respondWith(networkFirst(req));
  else if (rel === '' || rel === 'index.html') e.respondWith(staleWhileRevalidate(req));
  else if (/\.(js|css|json)$/.test(rel) && url.searchParams.get('v') && rel !== 'sw.js') e.respondWith(hashedFirst(req));
});
