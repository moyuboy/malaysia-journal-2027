/* Mobile shell service worker — network first so a home-screen web app never sticks on an old release.
 * Every static asset URL is versioned from index.html (?v=...); bump VERSION together with APP_BUILD and index.html.
 * API calls are cross-origin and intentionally pass straight through the browser (never cached here).
 */
const VERSION = "20261225d";
const PREFIX = "tripjournal-shell-";
const CACHE = `${PREFIX}${VERSION}`;
const ASSETS = [
  "./index.html",
  `./styles.css?v=${VERSION}`,
  `./config.js?v=${VERSION}`,
  `./app.js?v=${VERSION}`,
  `./js/finance.js?v=${VERSION}`,
  `./js/ui.js?v=${VERSION}`,
  `./js/api.js?v=${VERSION}`,
  `./js/v2-model.js?v=${VERSION}`,
  `./js/conflict.js?v=${VERSION}`,
  `./js/schedule-identity.js?v=${VERSION}`,
  `./manifest.webmanifest?v=${VERSION}`,
  "./assets/favicon.svg",
  `./assets/icon-192.png?v=${VERSION}`,
  `./assets/icon-512.png?v=${VERSION}`,
  `./assets/apple-touch-icon-180.png?v=${VERSION}`,
];
const abs = (path) => new URL(path, self.location.href).href;
const SHELL = abs("./index.html");

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // 预缓存尽力而为：单个资源失败不会阻止 SW 安装，网络正常时 fetch handler 仍会即时更新缓存。
    await Promise.all(ASSETS.map(async (path) => {
      try {
        const url = abs(path);
        const response = await fetch(new Request(url, { cache: "reload" }));
        if (response && response.ok) await cache.put(url, response);
      } catch (_) {}
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key.startsWith(PREFIX) && key !== CACHE).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (!request || request.method !== "GET") return;
  let url;
  try { url = new URL(request.url); } catch (_) { return; }
  // 只处理本站静态壳；跨域 API / 图片签名请求完全交给浏览器默认处理，不缓存。
  if (url.origin !== self.location.origin) return;
  if (url.pathname === new URL(abs("./sw.js")).pathname) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      // 强制向服务器/HTTP 缓存重新验证：GitHub Pages 返回 ETag，内容一更新就拿新版。
      const fresh = await fetch(request, { cache: "no-cache" });
      if (fresh && fresh.ok) cache.put(request, fresh.clone()).catch(() => {});
      return fresh;
    } catch (err) {
      const cached = await cache.match(request);
      if (cached) return cached;
      if (request.mode === "navigate") {
        const shell = await cache.match(SHELL);
        if (shell) return shell;
      }
      throw err;
    }
  })());
});
