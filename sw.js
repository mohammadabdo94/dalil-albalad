const CACHE_NAME = "dalil-albalad-v127";

const ASSETS_TO_CACHE = [
  "./",
  "./index.html",
  "./restaurants.html",
  "./butcher.html",
  "./kurdi.html",
  "./taxi.html",
  "./section.html",
  "./al-arrab.html",
  "./panozzo.html",
  "./theme.css",
  "./app.js",
  "./data.json",
  "./manifest.json",
  "./icon-192.png",
  "./logo-restaurants.png",
  "./logo-butcher.png",
  "./logo-taxi.png",
  "./logo-services.png",
  "./kurdi-chicken.jpg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      for (const asset of ASSETS_TO_CACHE) {
        try {
          await cache.add(asset);
        } catch (err) {
          // تجاهل أي ملف غير موجود حتى لا يفشل تثبيت الكاش بالكامل
        }
      }
    })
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

function isHtmlOrDataRequest(request, url) {
  return (
    request.mode === "navigate" ||
    url.pathname.endsWith(".html") ||
    url.pathname.endsWith("/data.json")
  );
}

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;

  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  if (isHtmlOrDataRequest(event.request, url)) {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(() =>
          caches.match(event.request, { ignoreSearch: true }) ||
          caches.match("./index.html", { ignoreSearch: true })
        )
    );
    return;
  }

  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((response) => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return response;
      });
    })
  );
});
