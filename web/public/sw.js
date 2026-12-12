// Lets the app open without a network. It stores pages and static files only; data is kept in
// IndexedDB by the page (src/offline), and calls to the server are never answered from here.
const CACHE = "er-shell-v1";
const LAST = "/__last-page";

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(["/manifest.webmanifest", "/icon.svg"])).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

async function store(request, response) {
  // A redirect (for example to the sign-in page) must not be kept under the page's address.
  if (response.ok && !response.redirected) await (await caches.open(CACHE)).put(request, response.clone());
}

self.addEventListener("message", (event) => {
  if (event.data?.type !== "cache") return;
  event.waitUntil(Promise.all(event.data.urls.map((url) => fetch(url).then((res) => store(url, res)).catch(() => {}))));
});

async function page(request) {
  const url = new URL(request.url);
  try {
    const response = await fetch(request);
    await store(request, response);
    if (response.ok && !response.redirected && !["/login", "/signup", "/forgot-password"].includes(url.pathname)) {
      await (await caches.open(CACHE)).put(LAST, new Response(url.pathname));
    }
    return response;
  } catch {
    const cached = await caches.match(request, { ignoreSearch: true });
    if (cached) return cached;
    const last = await caches.match(LAST);
    const path = last && (await last.text());
    if (path && path !== url.pathname) return Response.redirect(path);
    return new Response("You are offline and this page has not been saved on this device yet.", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
}

async function asset(request) {
  const cached = await caches.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  await store(request, response);
  return response;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  if (request.mode === "navigate") event.respondWith(page(request));
  else if (url.pathname.startsWith("/assets/") || url.pathname === "/icon.svg" || url.pathname === "/manifest.webmanifest") {
    event.respondWith(asset(request));
  }
});
