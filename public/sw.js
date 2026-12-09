// Makes the app installable and gives it a fallback when the network drops. This is a LIVE dispatch app, so the
// rule is: the network always wins when it's reachable (a deployed update shows up on the next load, never a stale
// cached script talking to a newer server), and the cache is only a fallback for the app's own static files.
// Never touched: the API, the live WebSocket, the admin console (sign-in gated), and anything cross-origin (map tiles).
'use strict';
const CACHE = 'taxi-ardi-shell-v2'; // bumped with the green redesign so installed apps drop the old cached look

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.add('/')).catch(() => { }).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

// Web Push (server/lib/push.js): a trip request or a message for the driver while the app isn't in front of them.
// If the app is already open, visible and focused it shows the offer itself, so a banner on top would only be noise —
// except on iPhone/iPad, where Safari expects every push to produce a visible notification and may stop delivering
// pushes to a site that keeps silently swallowing them.
self.addEventListener('push', e => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch (err) { data = { body: e.data ? e.data.text() : '' }; }
  const ios = /iphone|ipad|ipod/i.test(self.navigator.userAgent);
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (!ios && wins.some(w => w.visibilityState === 'visible' && w.focused)) return;
    const offer = data.kind === 'offer';
    await self.registration.showNotification(data.title || 'Taxi Ardi', {
      body: data.body || '', tag: data.tag || 'taxi-ardi', renotify: true, requireInteraction: offer,
      vibrate: offer ? [300, 120, 300, 120, 300] : [150], icon: '/icons/icon-192.png', badge: '/icons/icon-192.png'
    });
  })());
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const mine = wins.find(w => new URL(w.url).origin === self.location.origin);
    if (mine) await mine.focus(); else await self.clients.openWindow('/');
  })());
});

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || req.headers.has('range')) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws') || url.pathname === '/admin.html') return;
  // every page navigation is the same single-page app, whatever the query string
  const key = req.mode === 'navigate' ? '/' : req;
  e.respondWith(
    fetch(req).then(res => {
      if (res.ok && res.type === 'basic') { const copy = res.clone(); caches.open(CACHE).then(c => c.put(key, copy)); }
      return res;
    }).catch(() => caches.match(key).then(hit => hit || Response.error()))
  );
});
