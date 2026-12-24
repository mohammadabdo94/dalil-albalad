const CACHE_NAME = "dalil-albalad-v133-fix";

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
  "./app.js",
  "./theme.css",
  "./data.json",
  "./manifest.json",
  "./icon-192.png",
  "./logo-restaurants.png",
  "./logo-butcher.png",
  "./logo-taxi.png",
  "./logo-services.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      for (const asset of ASSETS_TO_CACHE) {
        try {
          await cache.add(new Request(asset, { cache: "reload" }));
        } catch (err) {
          // تجاهل أي ملف غير موجود حتى لا يفشل التثبيت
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

function isNetworkFirstRequest(request, url) {
  return (
    request.mode === "navigate" ||
    url.pathname.endsWith(".html") ||
    url.pathname.endsWith(".css") ||
    url.pathname.endsWith(".js") ||
    url.pathname.endsWith("/data.json")
  );
}

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;

  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  if (isNetworkFirstRequest(event.request, url)) {
    event.respondWith(
      fetch(new Request(event.request.url, { cache: "no-store" }))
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
