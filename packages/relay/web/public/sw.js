// Minimal PWA Service Worker for Herdr Remote.
//
// Navigation HTML is never cached so relay upgrades take effect immediately;
// only content-hashed assets, bundled fonts and icons are cached on demand.

const STATIC_CACHE = 'herdr-remote-static-v1';
const CACHEABLE_PREFIXES = ['/assets/', '/fonts/', '/icons/'];

function isCacheableAsset(pathname) {
  return CACHEABLE_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('herdr-remote-static-') && key !== STATIC_CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  // Network-first / pass-through for navigations so upgrades never serve stale HTML.
  if (request.mode === 'navigate') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (!isCacheableAsset(url.pathname)) return;

  event.respondWith(
    caches.open(STATIC_CACHE).then((cache) =>
      cache.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (response.ok && response.type === 'basic') {
            void cache.put(request, response.clone());
          }
          return response;
        });
      }),
    ),
  );
});

self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      // Fallback for plain-text push test messages.
      payload = { body: event.data.text() };
    }
  }
  const title =
    typeof payload.title === 'string' && payload.title.trim() ? payload.title : 'Herdr Remote';
  const body = typeof payload.body === 'string' ? payload.body : '';
  const tag = typeof payload.tag === 'string' && payload.tag.trim() ? payload.tag : 'herdr-agents';
  const url = typeof payload.url === 'string' && payload.url.startsWith('/') ? payload.url : '/';
  const hostId = typeof payload.hostId === 'string' ? payload.hostId : '';

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: { url, hostId },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawUrl = event.notification.data?.url;
  const targetUrl =
    typeof rawUrl === 'string' && rawUrl.startsWith('/')
      ? new URL(rawUrl, self.location.origin).href
      : new URL('/', self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});
