// Service worker: versioned cache, precache app shell, cache-first static,
// network-first navigations (4s timeout), never cache API/404/5xx.
const CACHE = 'pt-cache-v2';
const SHELL = [
  './', './index.html', './manifest.webmanifest',
  './css/tokens.css', './css/base.css', './css/layout.css', './css/components.css', './css/print.css',
  './js/main.js', './js/router.js', './js/db.js', './js/store.js', './js/backup.js', './js/audit.js',
  './js/i18n/ar.js', './js/config/divisions.js', './js/config/backend.js',
  './js/domain/money.js', './js/domain/qty.js', './js/domain/stock.js', './js/domain/ledger.js',
  './js/domain/profit.js', './js/domain/allocation.js', './js/domain/reports.js', './js/domain/search.js',
  './js/sync/api.js', './js/sync/outbox.js', './js/sync/engine.js', './js/sync/status.js',
  './js/auth/session.js', './js/auth/permissions.js',
  './js/ui/components.js', './js/ui/sheet.js', './js/ui/toast.js', './js/ui/charts.js', './js/ui/format.js',
  './js/ui/views/login.js', './js/ui/views/dashboard.js', './js/ui/views/parties.js',
  './js/ui/views/items.js', './js/ui/views/documents.js', './js/ui/views/payments.js',
  './js/ui/views/accounts.js', './js/ui/views/expenses.js', './js/ui/views/reports.js',
  './js/ui/views/users.js', './js/ui/views/conflicts.js', './js/ui/views/settings.js',
  './js/ui/views/backup-view.js',
  './icons/icon.svg', './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png',
  './fonts/Cairo.ttf',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => Promise.allSettled(
      SHELL.map((url) => cache.add(url)),
    )),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((k) => k.startsWith('pt-cache-') && k !== CACHE).map((k) => caches.delete(k)),
    )).then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET') return;
  // Never intercept backend API calls (different origin, or /sync /auth /admin paths).
  if (url.origin !== self.location.origin) return;
  if (/\/(sync|auth|admin|setup|health)(\/|$)/.test(url.pathname)) return;

  if (event.request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4000);
        const response = await fetch(event.request, { signal: controller.signal });
        clearTimeout(timer);
        if (response.ok) {
          const cache = await caches.open(CACHE);
          cache.put('./index.html', response.clone());
        }
        return response;
      } catch {
        const cache = await caches.open(CACHE);
        return (await cache.match('./index.html')) || Response.error();
      }
    })());
    return;
  }

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(event.request, { ignoreSearch: true });
    if (cached) return cached;
    const response = await fetch(event.request);
    if (response.ok && response.status < 400) cache.put(event.request, response.clone());
    return response;
  })());
});
