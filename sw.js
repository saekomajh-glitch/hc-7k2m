/* 건강 관리 — 서비스 워커
 * 네트워크 우선: 인터넷이 있으면 항상 최신 파일, 없을 때만 캐시 (노트북 오프라인 조회 가능)
 * 수영 앱 교훈: 캐시 우선이면 새 버전이 안 보여 "사이트 데이터 지우기"가 필요했음 → 쓰지 않음 */
var VERSION = "1.11.0";
var CACHE = "hc-shell-" + VERSION;
var SHELL = ["./", "./index.html", "./style.css", "./app.js", "./sync.js", "./initial-data.js", "./product-dictionary.js", "./nutrition-data.js", "./manifest.json", "./icons/icon-192.png", "./icons/icon-512.png", "./lib/xlsx.mini.min.js", "./lib/jszip.min.js"];
self.addEventListener("install", function (e) { e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(SHELL); }).catch(function () {})); self.skipWaiting(); });
self.addEventListener("activate", function (e) { e.waitUntil(caches.keys().then(function (ks) { return Promise.all(ks.filter(function (k) { return k.indexOf("hc-shell-") === 0 && k !== CACHE; }).map(function (k) { return caches.delete(k); })); })); self.clients.claim(); });
self.addEventListener("fetch", function (e) {
  if (e.request.method !== "GET") return;
  var u = new URL(e.request.url); if (u.origin !== self.location.origin) return;
  e.respondWith(fetch(e.request, { cache: "no-cache" }).then(function (r) { try { var c = r.clone(); caches.open(CACHE).then(function (x) { x.put(e.request, c); }); } catch (er) {} return r; })
    .catch(function () { return caches.match(e.request).then(function (r) { return r || caches.match("./index.html"); }); }));
});
