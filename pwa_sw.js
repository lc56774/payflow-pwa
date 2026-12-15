'use strict';

/**
 * 薪流 PayFlow · PWA Service Worker
 *
 * 目标：**每次打开（有网）都拿到最新版**。
 *
 * 策略：
 * - 入口三件套（页面导航 / index.html、flutter_bootstrap.js、main.dart.js*、
 *   manifest.json、version.json）→ network-first，且 fetch 带 `cache: 'no-store'`，
 *   绕过浏览器 HTTP 缓存；网络成功就顺便写进 Cache Storage。这样重新部署后
 *   一打开就会拿到新的 index → 新的 flutter_bootstrap → 新的 main.dart.js。
 *   网络失败（离线）才回退到上一次成功的缓存。
 * - 其它同源静态资源（canvaskit / assets / 字体 / 图标…）→ stale-while-revalidate：
 *   先用缓存立刻返回，同时后台拉网络更新（下次打开即新）。
 * - 跨域请求（官方同步 FC、Emoji 字体 CDN 等）一律不拦截，交给浏览器。
 * - 导航失败时的兜底：缓存里的 scope 根 / index.html。
 *
 * 注意：
 * - 不使用 Flutter 默认生成的 flutter_service_worker.js（3.50 起它只是自注销桩）。
 * - 这个 SW 不做「离线优先」；离线只是“上次缓存能用的部分尽量还能用”。
 * - 更新 SW 本身（这份文件）时，浏览器会在下一次打开后台检查；
 *   因为页面/入口都是 network-first，即使旧 SW 还没换掉，也能拿到最新页面。
 * - 与子路径部署兼容：所有地址都相对 self.registration.scope 解析。
 */

const CACHE_NAME = 'payflow-pwa-shell-v1';
const CACHE_PREFIX = 'payflow-pwa-';

const SCOPE_URL = new URL('./', self.registration.scope);
const SHELL_FALLBACKS = [SCOPE_URL.href, new URL('index.html', SCOPE_URL).href];

function isShellEntry(pathname) {
  return (
    pathname.endsWith('/flutter_bootstrap.js') ||
    pathname.endsWith('/main.dart.js') ||
    /\/main\.dart\.[0-9a-f]+\.js$/.test(pathname) ||
    pathname.endsWith('/manifest.json') ||
    pathname.endsWith('/version.json')
  );
}

self.addEventListener('install', () => {
  // 新 SW 立即进入等待→激活，不让旧 SW 多挂一轮。
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const keys = await caches.keys();
        await Promise.all(
          keys
            .filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME)
            .map((k) => caches.delete(k)),
        );
      } catch (_) {
        // 缓存清理失败不影响接管页面。
      }
      // 立刻接管已打开的页面（首次访问也会被当前 SW 控制）。
      try {
        await self.clients.claim();
      } catch (_) {}
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return; // 同步用 PUT 等不拦截

  let url;
  try {
    url = new URL(req.url);
  } catch (_) {
    return;
  }
  if (url.origin !== self.location.origin) return; // FC 同步 / 字体 CDN 等跨域请求不拦截

  const path = url.pathname;
  if (path.endsWith('/pwa_sw.js') || path.endsWith('/flutter_service_worker.js')) return;

  if (req.mode === 'navigate' || isShellEntry(path)) {
    event.respondWith(networkFirst(req));
  } else {
    event.respondWith(staleWhileRevalidate(event, req));
  }
});

async function networkFirst(req) {
  const cache = await caches.open(CACHE_NAME);
  try {
    let fresh;
    try {
      fresh = await fetch(req, { cache: 'no-store' });
    } catch (_) {
      // 个别浏览器不允许带 navigate mode 的 Request 加 cache init：退化成纯 URL GET。
      fresh = await fetch(new Request(req.url, { cache: 'no-store', credentials: 'same-origin' }));
    }
    if (fresh && fresh.ok) {
      try {
        await cache.put(req, fresh.clone());
      } catch (_) {
        // 重定向响应 / 不合规的缓存键：忽略缓存，不影响返回。
      }
    }
    return fresh;
  } catch (err) {
    let cached = null;
    try {
      cached = await cache.match(req, { ignoreSearch: true });
      if (!cached && req.mode === 'navigate') {
        for (const u of SHELL_FALLBACKS) {
          cached = await cache.match(u);
          if (cached) break;
        }
      }
    } catch (_) {}
    if (cached) return cached;
    throw err;
  }
}

async function staleWhileRevalidate(event, req) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(req);
  const network = fetch(req).then(async (res) => {
    if (res && res.ok) {
      try {
        await cache.put(req, res.clone());
      } catch (_) {}
    }
    return res;
  });
  if (cached) {
    // 后台刷新（不阻塞本次返回）；失败静默。
    event.waitUntil(network.then(() => undefined, () => undefined));
    return cached;
  }
  return network;
}
