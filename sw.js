const CACHE_NAME = "dalil-albalad-v126";

const BASE_PATH = "/dalil-albalad/";

const CORE_ASSETS = [
  BASE_PATH,
  BASE_PATH + "index.html",
  BASE_PATH + "section.html",
  BASE_PATH + "services.html",
  BASE_PATH + "data.json",
  BASE_PATH + "theme.css",
  BASE_PATH + "manifest.json",
  BASE_PATH + "logo-services.png",
  BASE_PATH + "ammar-service.jpg",
  BASE_PATH + "restaurants.html",
  BASE_PATH + "butcher.html",
  BASE_PATH + "taxi.html"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS).catch(() => {}))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // لا نخزّن data.json في الكاش الدائم حتى تظهر الإضافات فوراً
  if (url.pathname.endsWith("/data.json")) {
    event.respondWith(
      fetch(new Request(request, { cache: "no-store" })).catch(() => caches.match(request))
    );
    return;
  }

  event.respondWith(
    fetch(request)
      .then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200) {
          const clone = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
        }
        return networkResponse;
      })
      .catch(() =>
        caches.match(request).then((cached) => {
          if (cached) return cached;
          if (request.mode === "navigate") return caches.match(BASE_PATH + "index.html");
          return Response.error();
        })
      )
  );
});
