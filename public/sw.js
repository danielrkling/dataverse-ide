const CACHE_NAME = "dataverse-ide-runtime-v5";

const scopeUrl = new URL(self.registration.scope);
const indexUrl = new URL("./index.html", scopeUrl).href;

function isAppResource(url) {
  return url.origin === self.location.origin && url.href.startsWith(self.registration.scope);
}

function isCacheableResponse(response) {
  return response != null && response.ok;
}

function withIsolationHeaders(response) {
  const headers = new Headers(response.headers);

  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  /*
   * Embedded Dataverse iframes may not inherit cross-origin isolation from
   * their ancestor. Chromium honors Document-Isolation-Policy for the iframe
   * document (and its workers) so the Node fs broker's SharedArrayBuffer is
   * available there too; browsers that do not know the header ignore it.
   */
  headers.set("Document-Isolation-Policy", "isolate-and-credentialless");

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/*
 * Cross-origin isolation (COEP: require-corp) is synthesized on navigations
 * by this worker. Subresources loaded by an isolated document - notably
 * module workers such as mirror-sync, git, npm, terminal and node - must
 * carry a Cross-Origin-Resource-Policy header so Chromium does not reject
 * them with ERR_BLOCKED_BY_RESPONSE. Dataverse does not send this header, so
 * add it while serving same-origin app resources.
 */
function withResourceHeaders(response) {
  const headers = new Headers(response.headers);

  if (!headers.has("Cross-Origin-Resource-Policy")) {
    headers.set("Cross-Origin-Resource-Policy", "same-origin");
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function putInCache(request, response) {
  if (!isCacheableResponse(response)) {
    return;
  }

  const cache = await caches.open(CACHE_NAME);
  await cache.put(request, response.clone());
}

async function precacheIfAvailable(cache, url) {
  try {
    const response = await fetch(url, {
      credentials: "same-origin",
      cache: "reload",
    });

    if (!response.ok) {
      console.warn("[Dataverse IDE] Skipping failed precache request:", url, response.status);
      return;
    }

    await cache.put(url, response);
  } catch (error) {
    console.warn("[Dataverse IDE] Skipping unavailable precache request:", url, error);
  }
}

async function networkFirstResource(request) {
  const cache = await caches.open(CACHE_NAME);

  try {
    const response = await fetch(request, {
      cache: "no-store",
    });

    if (isCacheableResponse(response)) {
      await cache.put(request, response.clone());
    }

    return withResourceHeaders(response);
  } catch {
    const cachedResponse = await cache.match(request);

    return cachedResponse != null ? withResourceHeaders(cachedResponse) : Response.error();
  }
}

async function networkFirstNavigation(request) {
  try {
    /*
     * Dataverse HTML web resources only accept a limited set of query-string
     * parameters and redirect/refuse requests with other parameters. The
     * webview shell and fake frame carry VS Code host parameters in the URL
     * (the shell script and service worker still read them from
     * `location.search`), so fetch the underlying static HTML without them.
     *
     * Bypass the browser HTTP cache. Dataverse web resources can be served
     * with long-lived cache headers, and a cached index.html would keep
     * pointing at the previous hashed assets after a solution import.
     */
    const fetchUrl = new URL(request.url);
    fetchUrl.search = "";
    fetchUrl.hash = "";

    const response = await fetch(fetchUrl.href, {
      cache: "no-store",
      credentials: "same-origin",
    });

    if (isCacheableResponse(response)) {
      await putInCache(request, response.clone());
    }

    return withIsolationHeaders(response);
  } catch (error) {
    const cache = await caches.open(CACHE_NAME);

    const cachedResponse = (await cache.match(request)) ?? (await cache.match(indexUrl));

    if (cachedResponse != null) {
      return withIsolationHeaders(cachedResponse);
    }

    throw error;
  }
}

async function staleWhileRevalidate(request, event) {
  const cache = await caches.open(CACHE_NAME);
  const cachedResponse = await cache.match(request);

  const networkUpdate = fetch(request)
    .then(async (response) => {
      if (isCacheableResponse(response)) {
        await cache.put(request, response.clone());
      }

      return response;
    })
    .catch(() => undefined);

  event.waitUntil(networkUpdate);

  if (cachedResponse != null) {
    return withResourceHeaders(cachedResponse);
  }

  const networkResponse = await networkUpdate;

  if (networkResponse != null) {
    return withResourceHeaders(networkResponse);
  }

  return new Response("Resource unavailable.", {
    status: 503,
    statusText: "Service Unavailable",
  });
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);

      /*
       * Do not use cache.addAll().
       *
       * cache.addAll() rejects the entire installation when even one resource
       * fails. Dataverse redirects unsupported resource types to authentication,
       * which caused the prior service-worker installation failure.
       */
      await precacheIfAvailable(cache, indexUrl);

      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const cacheNames = await caches.keys();

      await Promise.all(
        cacheNames
          .filter(
            (cacheName) =>
              cacheName.startsWith("dataverse-ide-runtime-") && cacheName !== CACHE_NAME,
          )
          .map((cacheName) => caches.delete(cacheName)),
      );

      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);

  /*
   * Do not cache Dataverse API operations, auth requests, external resources,
   * form submissions, or unrelated Dataverse web resources.
   */
  if (request.method !== "GET" || !isAppResource(url)) {
    return;
  }

  /*
   * Network-first ensures an updated index.html is used after deployment.
   * Cached index.html is retained as the offline/failure fallback.
   */
  if (request.mode === "navigate") {
    event.respondWith(networkFirstNavigation(request));
    return;
  }

  /*
   * pwa.js is not content-hashed, so a cached copy can keep registering an
   * old worker after a deployment. Fetch it from the network first.
   */
  if (url.pathname.endsWith("/pwa.js")) {
    event.respondWith(networkFirstResource(request));
    return;
  }

  /*
   * Vite chunks, Monaco workers, extension-host files, icons, CSS, and other
   * static same-origin application resources load from cache when available,
   * while a background request refreshes the cache.
   */
  event.respondWith(staleWhileRevalidate(request, event));
});
