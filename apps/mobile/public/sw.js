// Service worker: makes the app installable and shows an offline page when a page can't load.
//
// Only the offline page and the logo it shows are cached. App pages, API responses, Zama's keys and everything else
// always come from the network, so the wallet never shows stale balances. Everything but page loads and the logo
// passes straight through: the worker doesn't touch it.
// Bump this whenever offline.html or the logo changes: phones refetch them only when this file changes.
const CACHE = "snap-offline-v1";
const OFFLINE_URL = "/offline.html";
const LOGO_URL = "/snap-logo.png";
const PRECACHE = [OFFLINE_URL, LOGO_URL];

// The page's own headers: the wallet needs cross-origin isolation (multi-threaded encryption), so the offline page
// is served the same way and the next online load is unaffected.
const OFFLINE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "credentialless",
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      // Straight from the server, not the browser's HTTP cache.
      .then((cache) => cache.addAll(PRECACHE.map((url) => new Request(url, { cache: "reload" }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.filter((name) => name !== CACHE).map((name) => caches.delete(name)));
      // Starts the page request while the worker wakes up, so routing page loads through it costs no time.
      if (self.registration.navigationPreload) await self.registration.navigationPreload.enable().catch(() => {});
      await self.clients.claim();
    })(),
  );
});

async function offlinePage() {
  const cached = await caches.match(OFFLINE_URL, { cacheName: CACHE });
  const body = cached ? await cached.text() : "<!doctype html><title>Offline</title><p>You're offline.</p>";
  return new Response(body, { status: 200, headers: OFFLINE_HEADERS });
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  // Page loads: always the network; the offline page only when the network can't be reached at all (a server error
  // is passed through as it is).
  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const preloaded = await event.preloadResponse;
          if (preloaded) return preloaded;
          return await fetch(request);
        } catch {
          return offlinePage();
        }
      })(),
    );
    return;
  }

  // The logo: the network first, the cached copy for the offline page.
  const url = new URL(request.url);
  if (url.origin === self.location.origin && url.pathname === LOGO_URL) {
    event.respondWith(
      fetch(request).catch(async () => (await caches.match(LOGO_URL, { cacheName: CACHE })) || Response.error()),
    );
  }
});
