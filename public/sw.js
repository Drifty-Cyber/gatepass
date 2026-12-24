/*
 * Gatepass scanner service worker. Scope: /scan/ only.
 *
 * - Scanner pages: network first, cached copy when offline, so a phone that
 *   loses signal mid-event can still reopen the scanner.
 * - Next.js static files (hashed, immutable): cache first.
 * - Everything else, including the scan, sync and manifest calls, always goes
 *   to the network. Scan results are never served from a cache.
 */
const CACHE = "gatepass-scanner-v1";

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
      await self.clients.claim();
    })(),
  );
});

// The page tells us which files it loaded, so they are cached on the first visit.
self.addEventListener("message", (event) => {
  if (event.origin && event.origin !== self.location.origin) return;
  if (event.data?.type !== "cache-urls" || !Array.isArray(event.data.urls)) return;

  const urls = event.data.urls
    .filter((u) => typeof u === "string")
    .map((u) => new URL(u, self.location.origin))
    .filter((u) => u.origin === self.location.origin && (u.pathname.startsWith("/_next/static/") || isScannerPage(u)))
    .slice(0, 200);

  event.waitUntil(caches.open(CACHE).then((cache) => Promise.all(urls.map((u) => cache.add(u.href).catch(() => undefined)))));
});

function isScannerPage(url) {
  return /^\/scan\/\d+\/?$/.test(url.pathname);
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname.startsWith("/_next/static/")) {
    event.respondWith(
      caches.match(request).then(
        (cached) =>
          cached ||
          fetch(request).then((response) => {
            if (response.ok) {
              const copy = response.clone();
              caches.open(CACHE).then((cache) => cache.put(request, copy));
            }
            return response;
          }),
      ),
    );
    return;
  }

  if (request.mode === "navigate" && isScannerPage(url)) {
    event.respondWith(
      fetch(request)
        .then(async (response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(url.pathname, copy));
            return response;
          }
          // A server error at the venue should not take the scanner down.
          if (response.status >= 500) {
            return (await caches.match(url.pathname)) || response;
          }
          return response;
        })
        .catch(async () => (await caches.match(url.pathname)) || Response.error()),
    );
  }
});
