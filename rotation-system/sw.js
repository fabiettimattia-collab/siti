const CACHE_PREFIX = "rotation-system-shell-";
const CACHE_NAME = `${CACHE_PREFIX}v5`;
// The folder this worker serves: "/" when the app has its own domain, "/rotation-system/" when it is
// published in a subfolder (siti.mattiafabietti.com). Every path below is relative to it.
const BASE = new URL("./", self.location.href).pathname;
// Cached files are found by address only: a `Vary` header from the server (for example `Vary: Origin`
// on module scripts) must not hide them when the phone is offline.
const MATCH_OPTIONS = { ignoreVary: true };
const STATIC_ASSETS = [
  "manifest.webmanifest",
  "rotation-mark.png",
  "favicon.ico",
  "favicon-32.png",
  "apple-touch-icon.png",
  "icon-v2-192.png",
  "icon-v2-512.png",
  "icon-v2-maskable-192.png",
  "icon-v2-maskable-512.png",
].map((path) => `${BASE}${path}`);

function isApiPath(pathname) {
  return pathname.startsWith(`${BASE}api/`);
}

function isOwnPath(url) {
  return url.origin === self.location.origin && url.pathname.startsWith(BASE) && !isApiPath(url.pathname);
}

function shellAssetUrl(value) {
  try {
    const url = new URL(value, self.location.href);
    if (!isOwnPath(url)) return null;
    if (
      !url.pathname.startsWith(`${BASE}assets/`) &&
      !/\.(?:css|js|woff2?|png|svg|webp|ico)(?:$|\?)/i.test(`${url.pathname}${url.search}`)
    ) {
      return null;
    }
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

function shellAssetsFromHtml(html) {
  const urls = new Set();
  const attributes = /(?:src|href)=["']([^"'#]+)["']/gi;
  for (const match of html.matchAll(attributes)) {
    const url = shellAssetUrl(match[1]);
    if (url) urls.add(url);
  }
  return [...urls];
}

async function cacheUrls(values) {
  const urls = [...new Set(values.map(shellAssetUrl).filter(Boolean))];
  const cache = await caches.open(CACHE_NAME);
  await Promise.all(
    urls.map(async (url) => {
      const response = await fetch(url, { cache: "reload" });
      if (!response.ok) throw new Error(`Shell asset unavailable: ${url}`);
      await cache.put(url, response);
    }),
  );
}

async function cacheDocumentAndAssets(response) {
  if (!response.ok) return;
  const cache = await caches.open(CACHE_NAME);
  const html = await response.clone().text();
  await cacheUrls(shellAssetsFromHtml(html));
  // Publish the new document only after every referenced chunk is safe. A
  // flaky refresh can therefore never replace a working offline shell with
  // HTML that points at missing assets.
  await cache.put(BASE, response.clone());
}

async function precacheShell() {
  const cache = await caches.open(CACHE_NAME);
  await cache.addAll(STATIC_ASSETS);

  // The worker is registered after the first page's scripts have loaded, so
  // runtime caching alone cannot protect that first offline restart. Discover
  // the hashed JS/CSS references directly from the document during install.
  const documentResponse = await fetch(BASE, { cache: "reload" });
  if (!documentResponse.ok) throw new Error("App shell unavailable");
  await cacheDocumentAndAssets(documentResponse);
}

self.addEventListener("install", (event) => {
  event.waitUntil(precacheShell().then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  // Other sites may share this domain and its caches: remove only this app's old caches.
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  if (event.data?.type !== "CACHE_URLS" || !Array.isArray(event.data.urls)) return;
  event.waitUntil(cacheUrls(event.data.urls));
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (!isOwnPath(url)) return;

  if (request.mode === "navigate") {
    const network = fetch(request).then((response) => ({
      response,
      cacheResponse: response.clone(),
    }));
    event.respondWith(
      network
        .then(({ response }) => response)
        .catch(async () => (await (await caches.open(CACHE_NAME)).match(BASE, MATCH_OPTIONS)) ?? Response.error()),
    );
    event.waitUntil(
      network
        .then(({ cacheResponse }) => cacheDocumentAndAssets(cacheResponse))
        .catch(() => undefined),
    );
    return;
  }

  event.respondWith(
    caches.open(CACHE_NAME).then((cache) => cache.match(request, MATCH_OPTIONS)).then((cached) => {
      const refresh = fetch(request).then((response) => {
        if (response.ok) {
          const copy = response.clone();
          void caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      }).catch(() => cached ?? Response.error());
      return cached ?? refresh;
    }),
  );
});
