/* Caches the page's own files so it opens without a connection. Registered as sw.js?v=<release>. */
var VER = new URL(self.location.href).searchParams.get("v") || "0";
var CACHE = "scan-station-" + VER;
var FILES = [
  "./", "index.html", "app.js?v=" + VER, "decoder-worker.js?v=" + VER,
  "vendor/zxing-reader.js?v=3.1.6", "vendor/zxing-reader.js", "vendor/zxing_reader.wasm",
  "vendor/fonts/ibm-plex-sans-latin-400-normal.woff2", "vendor/fonts/ibm-plex-sans-latin-500-normal.woff2",
  "vendor/fonts/ibm-plex-sans-latin-600-normal.woff2", "vendor/fonts/ibm-plex-sans-latin-700-normal.woff2",
  "vendor/fonts/jetbrains-mono-latin-500-normal.woff2", "vendor/fonts/jetbrains-mono-latin-700-normal.woff2",
  "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png", "icons/icon-180.png", "layouts/index.json"
];
self.addEventListener("install", function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) {
    return Promise.all(FILES.map(function (f) { return c.add(f).catch(function () {}); }));
  }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener("activate", function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf("scan-station-") === 0 && k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});
self.addEventListener("fetch", function (e) {
  var req = e.request, url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin) return;
  var isPage = req.mode === "navigate" || /\/(index\.html)?$/.test(url.pathname);
  var isAsset = /\.(js|wasm|woff2|png|webmanifest|json)$/.test(url.pathname);
  if (!isPage && !isAsset) return;                       /* helper endpoints (/events, /status, /live) go straight through */
  if (isPage || /\.json$/.test(url.pathname)) {          /* newest when online, cached copy when not */
    e.respondWith(fetch(req).then(function (res) {
      if (res.ok) { var copy = res.clone(); caches.open(CACHE).then(function (c) { c.put(req, copy); }); }
      return res;
    }).catch(function () { return caches.match(req).then(function (m) { return m || caches.match("index.html"); }); }));
    return;
  }
  /* Exact URL match only: app.js?v=OLD must never answer for app.js?v=NEW. */
  e.respondWith(caches.open(CACHE).then(function (c) {
    return c.match(req).then(function (hit) {
      return hit || fetch(req).then(function (res) { if (res.ok) c.put(req, res.clone()); return res; });
    });
  }));
});
