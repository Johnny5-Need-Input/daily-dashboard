/* Daily Driver service worker.
 * Network first for everything (so new uploads and fresh data always win),
 * falling back to the last saved copy when offline. Music is never cached
 * here (too big); it streams as normal. */
const CACHE = "daily-driver-v2";
const CORE = ["./", "index.html", "styles.css", "app.js", "music.js", "config.json", "data/config.js", "data/feed.js",
  "data/feed.json", "manifest.webmanifest", "assets/icons/icon-192.png", "assets/icons/apple-touch-icon.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.pathname.includes("/assets/music/")) return;     // stream music normally
  const sameOrigin = url.origin === self.location.origin;
  e.respondWith((async () => {
    try {
      // same-site files: always ask the server for the newest copy (skip the browser's 10-minute cache)
      const res = await fetch(sameOrigin && req.mode !== "navigate" ? new Request(req, { cache: "no-cache" }) : (sameOrigin ? new Request(req.url, { cache: "no-cache" }) : req));
      if (res.ok && (sameOrigin || url.hostname.endsWith("open-meteo.com") || url.hostname === "api.weather.gov")) {
        const copy = res.clone();
        const key = sameOrigin ? new Request(url.origin + url.pathname) : req; // ignore ?t= cache-busters
        caches.open(CACHE).then((c) => c.put(key, copy)).catch(() => {});
      }
      return res;
    } catch (err) {
      const hit = await caches.match(sameOrigin ? url.origin + url.pathname : req);
      if (hit) return hit;
      if (req.mode === "navigate") return caches.match("index.html");
      throw err;
    }
  })());
});
