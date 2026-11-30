/* Service worker: makes repeat visits and flaky phone connections cheaper. It never changes what the page shows, only where the bytes come from.
 *  - data/*.bin?v=<run>   cache-first. The URL carries the run's timestamp, so a given URL never changes. Only the current run is kept.
 *  - data/manifest.json   network first (it is the thing that says a new run exists); the last copy is the fallback when offline.
 *  - everything else on this site (page, scripts, styles, basemap)  stale-while-revalidate for the page, cache-first for the content-hashed files (their URL changes when they do).
 * Map tiles from other sites are not touched. */
'use strict';
const STATIC = 'wxb-static-v1', DATA_PREFIX = 'wxb-data-';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('wxb-static-') && k !== STATIC) await caches.delete(k);
  await self.clients.claim();
})()));

async function dataFirst(req, run) {
  const name = DATA_PREFIX + run, cache = await caches.open(name);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) {
    cache.put(req, res.clone());
    for (const k of await caches.keys()) if (k.startsWith(DATA_PREFIX) && k !== name) caches.delete(k);          // an older run's files are dead weight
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
  if (rel.startsWith('data/') && rel.endsWith('.bin') && url.searchParams.get('v')) e.respondWith(dataFirst(req, url.searchParams.get('v')));
  else if (rel === 'data/manifest.json') e.respondWith(networkFirst(req));
  else if (rel === '' || rel === 'index.html') e.respondWith(staleWhileRevalidate(req));
  else if (/\.(js|css|json)$/.test(rel) && url.searchParams.get('v') && rel !== 'sw.js') e.respondWith(hashedFirst(req));
});
