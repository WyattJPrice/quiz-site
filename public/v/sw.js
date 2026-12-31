/*
 * Minimal service worker for the cached game archives.
 *
 * Only the virtual prefixes below are handled. Both archives resolve to a 404
 * while the device is online, so their cached files stay invisible. Nothing
 * else on the site is intercepted.
 */
const ARCHIVES = {
  '/v/d/': { cache: 'study-offline-v1', stealth: true },
  '/v/c/': { cache: 'study-offline-cstimer-v1', stealth: true },
};

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// The overlay page reports what it sees, because worker navigator.onLine can
// lag or misreport (virtual adapters, localhost).
let offlineHint = false;

self.addEventListener('message', (event) => {
  const type = event.data && event.data.type;
  if (type !== 'archive:offline' && type !== 'archive:online') return;
  offlineHint = type === 'archive:offline';
  const port = event.ports && event.ports[0];
  if (port) port.postMessage('ok');
});

self.addEventListener('fetch', (event) => {
  let url;
  try {
    url = new URL(event.request.url);
  } catch {
    return;
  }

  if (url.origin !== self.location.origin) return;

  let archive = null;
  for (const prefix of Object.keys(ARCHIVES)) {
    if (url.pathname === prefix.slice(0, -1) || url.pathname.startsWith(prefix)) {
      archive = ARCHIVES[prefix];
      break;
    }
  }
  if (!archive) return;

  event.respondWith(serve(event.request, archive));
});

async function serve(request, archive) {
  // Stealth rule: neither archive has files while online.
  if (archive.stealth && !offlineHint && self.navigator.onLine !== false) {
    return notFound();
  }

  try {
    const cache = await caches.open(archive.cache);
    const cached = await cache.match(request, { ignoreSearch: true });
    if (cached) return cached;
  } catch {
    // Fall through to 404.
  }
  return notFound();
}

function notFound() {
  return new Response('', { status: 404, statusText: 'Not Found' });
}
