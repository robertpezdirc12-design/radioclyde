// Radio Markec service worker -- PWA installability + instant app shell.
//
// Strategy, stated plainly so the next reader doesn't have to reverse it:
//  - the app shell (page, css, js, logo, icons, manifest) is cached
//    PRECACHE-first and refreshed in the background on every fetch
//    (stale-while-revalidate): the page opens instantly and heals itself,
//    while app.js's own polling re-renders live data when the network
//    returns
//  - EVERYTHING else -- /stream plus its optional sibling mounts
//    /stream.opus and /stream.flac (an infinite audio connection must
//    never be cached), /api/* (live data; app.js already renders explicit
//    offline states), /studio (owner's authenticated views) -- passes
//    straight through untouched, no caching, no auth interference
//
// The cache name carries a version; bumping it is the whole update story.
// v2: push + notificationclick handlers (P5 #4) -- existing installs pick
// up the new SW on their next visit (stale-while-revalidate shell + claim).
// v3: listener-site copy for the between-shows state + a larger fallback
// cover. Bump the version whenever app.js/style.css/index.html change in a
// way that listeners should see immediately -- installs otherwise keep
// serving the precached copy until the background refresh completes.
// v5: listener shell gains the external-player (M3U/PLS) card and the
// keyboard-shortcuts help in the footer; index.html + style.css changed.
// v6: stream-format picker, HTTP transport note and embed builder; all three
// shell assets (index.html, app.js, style.css) changed.
// v7: local track ratings and custom embed colours; shell assets changed again.
const VERSION = 'rc-pwa-v7';
const PRECACHE = [
  '/',
  '/app.js',
  '/style.css',
  '/logo.png',
  '/favicon.svg',
  '/manifest.webmanifest',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // Live data and audio never touch the cache; the page's own error
  // rendering is the offline story for these, as it already is today.
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/studio') ||
      url.pathname === '/stream' || url.pathname.startsWith('/stream.')) return;

  // Stale-while-revalidate for the precached shell: serve the cached copy
  // immediately, refresh it in the background so the NEXT load is current.
  if (PRECACHE.includes(url.pathname)) {
    event.respondWith(
      caches.open(VERSION).then(async (cache) => {
        const cached = await cache.match(url.pathname);
        const refresh = fetch(event.request)
          .then((res) => {
            if (res && res.ok) cache.put(url.pathname, res.clone());
            return res;
          })
          .catch(() => cached); // offline: the cached copy is the answer
        return cached || refresh;
      })
    );
  }
  // Non-shell same-origin GETs (dj-photos and other non-shell files) pass
  // through -- small, often uncacheable, not worth pinning.
});

// ---------- P5 #4: push obvestila ob zaciku terminirane oddaje ----------
//
// Streznik poslje sifriran JSON { title, body, tag, url } (push/dispatch.js).
// tag zamenja starejse obvestilo istega termina, zato ponovno poslano
// sporocilo ne kupi kupice zastarelih obvestil v triku. Neuspel JSON pars
// NI tih propad: pokazemo splosno obvestilo z besedilom, ki je prislo.
self.addEventListener('push', (event) => {
  let data = {};
  let text = '';
  try {
    text = event.data ? event.data.text() : '';
    data = text ? JSON.parse(text) : {};
  } catch {
    data = {}; // spodaj pade na surovi text
  }
  const title = typeof data.title === 'string' && data.title ? data.title : 'Radio Markec';
  const body = typeof data.body === 'string' && data.body ? data.body : text || '';
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag: typeof data.tag === 'string' && data.tag ? data.tag : 'markec-push',
      icon: '/logo.png',
      badge: '/favicon.svg',
      data: { url: typeof data.url === 'string' && data.url ? data.url : '/' },
    })
  );
});

// Klik na obvestilo: osredinoci obstojeci zavihek V OBSEGU te service workerke
// in ga po potrebi usmeri na url iz sporocila; sele ko takega ni, odpri
// novega. Prva verzija je osredinocila PRVI okenski klient ne glede na URL --
// klik z odprtim /studio v drugem zavihku je osredinocil napacen zavihek in
// url obvestila ignoriral.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data?.url ?? '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
      const target = new URL(url, self.location.origin).href;
      const inScope = clientList.filter((client) => client.url.startsWith(self.registration.scope));
      for (const client of inScope) {
        if (client.url === target) return client.focus(); // already looking at the right page
      }
      const client = inScope[0];
      if (client) {
        // In scope but on the wrong path: focus it and navigate to the
        // notification's url when the browser offers navigate() -- it may be
        // missing or reject (e.g. a cross-origin redirect); either failure
        // still leaves the right tab focused, just on its current page.
        await client.focus();
        if (typeof client.navigate === 'function') {
          try { await client.navigate(target); } catch { /* focus stands */ }
        }
        return;
      }
      return self.clients.openWindow(url);
    })
  );
});
