// sw_v2.0.0.js - offline support. The app shell and demo font are cached on install;
// the large FluidR3 parts are cached by the app itself (see download_v2.0.0.js).
const CACHE = 'web-emu-sf2-midi:shell-v2.0.0';
const PREFIX = 'web-emu-sf2-midi:shell-';
const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/style_v2.0.0.css',
  'js/app_v2.0.0.js',
  'js/arp_v2.0.0.js',
  'js/backing_v2.0.0.js',
  'js/chips_v2.0.0.js',
  'js/chord_v2.0.0.js',
  'js/fx_v2.0.0.js',
  'js/scale_v2.0.0.js',
  'js/gm_v2.0.0.js',
  'js/download_v2.0.0.js',
  'js/edit_v2.0.0.js',
  'js/editor_v2.0.0.js',
  'js/keyboard_v2.0.0.js',
  'js/midi_v2.0.0.js',
  'js/parts_v2.0.0.js',
  'js/render-worker_v2.0.0.js',
  'js/render_v2.0.0.js',
  'js/sf2_v2.0.0.js',
  'js/song_v2.0.0.js',
  'js/store_v2.0.0.js',
  'js/synth_v2.0.0.js',
  'js/views_v2.0.0.js',
  'js/worklet_v2.0.0.js',
  'fonts/chakra-petch-latin-400-normal.woff2',
  'fonts/chakra-petch-latin-600-normal.woff2',
  'fonts/chakra-petch-latin-700-normal.woff2',
  'fonts/share-tech-mono-latin-400-normal.woff2',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'soundfonts/index.json',
  'soundfonts/emu_demo_v2.0.0.sf2',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE)
    .then((cache) => cache.addAll(SHELL.map((url) => new Request(url, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith(PREFIX) && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

/** The page and font list: newest if the network answers in time, else the cached copy. */
async function networkFirst(request, key) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request, { signal: AbortSignal.timeout(4000) });
    if (response.ok) await cache.put(key, response.clone()).catch(() => {});
    return response;
  } catch (err) {
    const hit = await cache.match(key);
    if (hit) return hit;
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin || url.pathname.includes('.part')) return;
  // Only the app page is stored as "./"; other pages under this path are left alone.
  const scope = new URL(self.registration.scope).pathname;
  if (request.mode === 'navigate') {
    if (url.pathname === scope || url.pathname === `${scope}index.html`) event.respondWith(networkFirst(request, './'));
  }
  else if (url.pathname.endsWith('/soundfonts/index.json')) event.respondWith(networkFirst(request, request));
  // Everything else is versioned by file name. Other requests are not added to the cache.
  else event.respondWith(caches.open(CACHE).then((c) => c.match(request)).then((hit) => hit ?? fetch(request)));
});
