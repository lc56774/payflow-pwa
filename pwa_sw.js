'use strict';

/**
 * 薪流 PayFlow · PWA Service Worker
 *
 * 目标：**每次打开（有网）都拿到最新版**，同时不在慢网络上重复下载大文件。
 *
 * 做法（基于 pwa_build.json 构建戳）：
 * - 每次打开（导航）强制拉一个同源的小文件 `pwa_build.json`（由 tool/build_pwa.mjs 生成，
 *   内容哈希；约 150B，`cache: 'no-store'`）。
 *   - 同一版 → 打开同一个**按戳命名**的缓存 `payflow-pwa-shell-<stamp>`，命中直接返回（秒开）。
 *   - 新版本 → 戳变了 → 缓存名不同 → 自然未命中 → 走网络拉新入口并写进新缓存
 *     （不依赖 caches.delete 的时序；旧戳缓存会被清理）。
 *   - 拿不到戳（离线 / 旧构建没有该文件）→ 退回「网络优先 + 缓存兜底」。
 * - 入口（导航 / index.html、flutter_bootstrap.js、main.dart.js*、manifest.json、version.json）
 *   需要联网时用 network-first + `cache: 'no-store'`（绕过浏览器 HTTP 缓存；GitHub Pages
 *   不支持 304 条件请求，所以同版时才靠戳走缓存）。
 * - 其它同源静态资源（canvaskit / assets / 字体 / 图标…）→ 独立 assets 缓存 +
 *   stale-while-revalidate（先用缓存、后台刷新；跨版本保留，避免每次发版重下字体/引擎）。
 * - 跨域请求（官方同步 FC、Emoji 字体 CDN 等）不拦截。
 *
 * 注意：
 * - 不使用 Flutter 默认生成的 flutter_service_worker.js（3.50 起它只是自注销桩）。
 * - 这个 SW 不做「离线优先」；离线只是“上次缓存能用的部分尽量还能用”。
 * - 首次访问（SW 安装前）页面资源没经过 SW：装好后的**第一次刷新**仍会走网络填充缓存，
 *   之后同版打开才秒开。
 * - 与子路径部署兼容：所有地址都相对 self.registration.scope 解析。
 */

const CACHE_PREFIX = 'payflow-pwa-';
const SHELL_PREFIX = 'payflow-pwa-shell-';
const ASSETS_CACHE = 'payflow-pwa-assets-v2';

const SCOPE_URL = new URL('./', self.registration.scope);
const SHELL_FALLBACKS = [SCOPE_URL.href, new URL('index.html', SCOPE_URL).href];
const STAMP_URL_OBJ = new URL('pwa_build.json', SCOPE_URL);
const STAMP_URL = STAMP_URL_OBJ.href;

/** 同一个 SW 生命周期内共享一次 stamp 读取（避免同一次打开的 index/bootstrap/main 各拉一次）。 */
let stampMemo = null; // { at: number, text: string|null }

/** 调试环：页面可以 postMessage('pwa-debug') 取最近 40 条调度记录（排障用；不上传）。 */
const debugRing = [];
function dbg(entry) {
  try {
    debugRing.push(Object.assign({ t: Date.now() }, entry));
    if (debugRing.length > 40) debugRing.shift();
  } catch (_) {}
}

self.addEventListener('message', (event) => {
  try {
    if (event.data === 'pwa-debug' && event.source && event.source.postMessage) {
      event.source.postMessage({ type: 'pwa-debug', log: debugRing.slice() });
    }
  } catch (_) {}
});

async function fetchStamp(force) {
  const now = Date.now();
  if (!force && stampMemo && now - stampMemo.at < 4000) return stampMemo.text;
  try {
    const res = await fetch(STAMP_URL_OBJ.href + '?t=' + now, { cache: 'no-store' });
    if (res && res.ok) {
      const text = await res.text();
      stampMemo = { at: now, text };
      return text;
    }
  } catch (_) {}
  stampMemo = { at: now, text: null };
  return null;
}

function shellCacheName(stampText) {
  let stamp = '';
  try {
    stamp = JSON.parse(stampText).stamp || '';
  } catch (_) {
    stamp = stampText;
  }
  const safe = String(stamp).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'unknown';
  return SHELL_PREFIX + safe;
}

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
            .filter((k) => k.startsWith(CACHE_PREFIX) && k !== ASSETS_CACHE && !k.startsWith(SHELL_PREFIX))
            .map((k) => caches.delete(k)),
        );
      } catch (_) {}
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
  if (path.endsWith('/pwa_sw.js') || path.endsWith('/flutter_service_worker.js') || path.endsWith('/pwa_build.json')) return;

  if (req.mode === 'navigate' || isShellEntry(path)) {
    event.respondWith(smartShell(req));
  } else {
    event.respondWith(staleWhileRevalidate(event, req));
  }
});

async function deleteOtherShellCaches(currentName) {
  try {
    const keys = await caches.keys();
    await Promise.all(
      keys.filter((k) => k.startsWith(SHELL_PREFIX) && k !== currentName).map((k) => caches.delete(k)),
    );
  } catch (_) {}
}

/**
 * 入口请求：先看构建戳 → 选对应版本的 shell 缓存。
 * - 同戳：缓存命中直接返回（快）
 * - 换戳：换了缓存名 → 未命中 → 网络拉新 → 写进新缓存
 * - 没戳：退回 networkFirst（旧行为）
 */
async function smartShell(req) {
  const stampText = await fetchStamp(req.mode === 'navigate');
  let stampShort = null;
  try {
    stampShort = stampText ? JSON.parse(stampText).stamp.slice(0, 12) : null;
  } catch (_) {}
  const reqPath = new URL(req.url).pathname;
  if (!stampText) {
    dbg({ fn: 'smart', path: reqPath, nav: req.mode === 'navigate', stamp: null, cache: null });
    return networkFirst(req);
  }

  const name = shellCacheName(stampText);
  const cache = await caches.open(name);
  dbg({ fn: 'smart', path: reqPath, nav: req.mode === 'navigate', stamp: stampShort, cache: name });

  try {
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) {
      dbg({ fn: 'hit', path: reqPath, cache: name });
      return hit;
    }
  } catch (_) {}

  try {
    const fresh = await fetch(req, { cache: 'no-store' });
    dbg({ fn: 'fresh', path: reqPath, status: fresh && fresh.status, own: fresh && fresh.headers ? fresh.headers.get('x-own') : null });
    if (fresh && fresh.ok) {
      try {
        await cache.put(req, fresh.clone());
        await cache.put(STAMP_URL, new Response(stampText, { headers: { 'content-type': 'application/json' } }));
      } catch (_) {}
    }
    deleteOtherShellCaches(name);
    return fresh;
  } catch (err) {
    dbg({ fn: 'fresh-error', path: reqPath, err: String(err).slice(0, 120) });
    try {
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return hit;
      for (const u of SHELL_FALLBACKS) {
        const fb = await cache.match(u);
        if (fb) return fb;
      }
    } catch (_) {}
    throw err;
  }
}

async function networkFirst(req) {
  const cache = await caches.open(SHELL_PREFIX + 'fallback');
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
      } catch (_) {}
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
  const cache = await caches.open(ASSETS_CACHE);
  const cached = await cache.match(req);
  dbg({ fn: 'swr', path: new URL(req.url).pathname, hit: !!cached });
  const network = fetch(req).then(async (res) => {
    if (res && res.ok) {
      try {
        await cache.put(req, res.clone());
      } catch (_) {}
    }
    return res;
  });
  if (cached) {
    event.waitUntil(network.then(() => undefined, () => undefined));
    return cached;
  }
  return network;
}
