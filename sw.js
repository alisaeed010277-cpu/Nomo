/* Service worker.
 * - versioned cache name: pt-cache-vN (bump on every release)
 * - precache the whole app shell at install
 * - cache-first for static assets, network-first with a 4s timeout for navigations
 * - never cache 404 or 5xx, never touch the backend API
 * - activate deletes only caches whose name starts with pt-cache- and is not current
 */

const CACHE_NAME = 'pt-cache-v4';
const CACHE_PREFIX = 'pt-cache-';
const NETWORK_TIMEOUT_MS = 4000;

const APP_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/tokens.css',
  './css/base.css',
  './css/layout.css',
  './css/components.css',
  './css/print.css',
  './fonts/Cairo-arabic.woff2',
  './fonts/Cairo-latin.woff2',
  './assets/logo.png',
  './assets/tiles/chicks.webp',
  './assets/tiles/feed.webp',
  './assets/tiles/meds.webp',
  './assets/tiles/consolidated.webp',
  './js/main.js',
  './js/router.js',
  './js/db.js',
  './js/store.js',
  './js/backup.js',
  './js/audit.js',
  './js/demo.js',
  './js/config/divisions.js',
  './js/config/backend.js',
  './js/i18n/ar.js',
  './js/domain/money.js',
  './js/domain/qty.js',
  './js/domain/stock.js',
  './js/domain/ledger.js',
  './js/domain/profit.js',
  './js/domain/allocation.js',
  './js/domain/reports.js',
  './js/domain/search.js',
  './js/sync/api.js',
  './js/sync/outbox.js',
  './js/sync/engine.js',
  './js/sync/status.js',
  './js/auth/session.js',
  './js/auth/permissions.js',
  './js/ui/components.js',
  './js/ui/sheet.js',
  './js/ui/toast.js',
  './js/ui/charts.js',
  './js/ui/format.js',
  './js/ui/views/login.js',
  './js/ui/views/launcher.js',
  './js/ui/views/dashboard.js',
  './js/ui/views/parties.js',
  './js/ui/views/items.js',
  './js/ui/views/documents.js',
  './js/ui/views/payments.js',
  './js/ui/views/accounts.js',
  './js/ui/views/expenses.js',
  './js/ui/views/reports.js',
  './js/ui/views/users.js',
  './js/ui/views/conflicts.js',
  './js/ui/views/settings.js',
  './js/ui/views/backup-view.js',
  './icons/icon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.map((name) => {
      if (name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME) return caches.delete(name);
      return Promise.resolve(false);
    }));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

function isApiRequest(url) {
  if (url.origin !== self.location.origin) return true;
  return /\/(sync|auth|admin|health|setup)(\/|$)/.test(url.pathname);
}

function isCacheable(response) {
  return response && response.status === 200 && response.type !== 'opaque' && response.type !== 'error';
}

async function networkFirstNavigation(request) {
  const cache = await caches.open(CACHE_NAME);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS);
  try {
    const response = await fetch(request, { signal: controller.signal });
    clearTimeout(timer);
    if (isCacheable(response)) cache.put(request, response.clone());
    return response;
  } catch (error) {
    clearTimeout(timer);
    const cached = await cache.match(request);
    if (cached) return cached;
    const shell = await cache.match('./index.html');
    if (shell) return shell;
    throw error;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (isCacheable(response)) cache.put(request, response.clone());
  return response;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (isApiRequest(url)) return;
  if (request.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(request));
    return;
  }
  event.respondWith(cacheFirst(request));
});
