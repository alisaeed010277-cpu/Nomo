/* Service worker.
 * - versioned cache name: pt-cache-vN (bump on every release)
 * - precache the whole app shell at install, all of it or nothing
 * - cache-first for everything, navigations included: one release is always served
 *   whole. Fetching the page from the network while the modules came from the cache
 *   is what mixed two releases and left a phone stuck on the loading screen.
 * - a new release is installed whole, then waits: it takes over only when the app
 *   offers the update and the user accepts it, and that reload lands on the new cache
 * - never cache 404 or 5xx, never touch the backend API
 * - activate deletes only caches whose name starts with pt-cache- and is not current
 */

const CACHE_NAME = 'pt-cache-v59r';
const CACHE_PREFIX = 'pt-cache-';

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
  './assets/logo-almustaqbal.png',
  './assets/tiles/chicks.webp',
  './assets/tiles/feed.webp',
  './assets/tiles/meds.webp',
  './assets/tiles/consolidated.webp',
  './js/boot-guard.js',
  './js/domain/integrity.js',
  './js/ui/views/integrity.js',
  './js/main.js',
  './js/router.js',
  './js/db.js',
  './js/store.js',
  './js/backup.js',
  './js/audit.js',
  './js/demo.js',
  './js/config/divisions.js',
  './js/config/backend.js',
  './js/config/version.js',
  './js/i18n/ar.js',
  './js/domain/money.js',
  './js/domain/qty.js',
  './js/domain/stock.js',
  './js/domain/ledger.js',
  './js/domain/bulk-apply.js',
  './js/domain/profit.js',
  './js/domain/allocation.js',
  './js/domain/cheques.js',
  './js/domain/credit.js',
  './js/domain/treasury.js',
  './js/docs/amount-words.js',
  './js/docs/pdf.js',
  './js/docs/renderer.js',
  './js/docs/documents.js',
  './js/docs/canvas.js',
  './js/docs/preview.js',
  './js/docs/xlsx.js',
  './js/docs/exports.js',
  './js/docs/csv.js',
  './js/docs/files.js',
  './js/docs/logo.js',
  './js/domain/reports.js',
  './js/domain/search.js',
  './js/sync/api.js',
  './js/sync/rules.js',
  './js/sync/clock.js',
  './js/sync/seed.js',
  './js/sync/outbox.js',
  './js/sync/engine.js',
  './js/sync/status.js',
  './js/sync/ensure-access.js',
  './js/auth/session.js',
  './js/auth/renewal.js',
  './js/auth/permissions.js',
  './js/ui/components.js',
  './js/ui/sheet.js',
  './js/ui/toast.js',
  './js/ui/treasury-warning.js',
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
  './js/ui/views/cheques.js',
  './js/ui/views/expenses.js',
  './js/ui/views/reports.js',
  './js/ui/views/users.js',
  './js/ui/views/conflicts.js',
  './js/ui/views/sync.js',
  './js/ui/views/devices.js',
  './js/ui/views/settings.js',
  './js/ui/views/backup-view.js',
  './js/ui/views/bulk-allocation.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
];

self.addEventListener('install', (event) => {
  // No skipWaiting here: a new release must not take over underneath a running page.
  // The app shows its update banner and the user's tap posts SKIP_WAITING.
  //
  // cache: 'reload' on every entry is load-bearing. GitHub Pages serves max-age=600, so a
  // plain addAll can copy a still-fresh HTTP-cached module from the PREVIOUS release into
  // this new versioned cache — and the worker is cache-first, so the old module would stick
  // for the life of that cache. One tap on «تحديث الآن» right after using the app is
  // exactly that case.
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(
    APP_SHELL.map((url) => new Request(url, { cache: 'reload' })),
  )));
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
  // API routes live at the root (/sync/push, /auth/login) — match the
  // START of the path only. Searching every segment also caught the
  // app's own modules (/Nomo/js/sync/engine.js) and any hosting path
  // that merely contains one of these words, bypassing the cache and
  // breaking offline boot once the HTTP cache expired.
  return /^\/(sync|auth|admin|health|setup)(\/|$)/.test(url.pathname);
}

function isCacheable(response) {
  return response && response.status === 200 && response.type !== 'opaque' && response.type !== 'error';
}

// Caching is best-effort: a full storage quota must never turn a good
// network response into an unhandled rejection.
function putQuietly(cache, request, response) {
  try {
    const put = cache.put(request, response.clone());
    if (put && typeof put.catch === 'function') put.catch(() => {});
  } catch { /* quota or a dead cache: the response still stands */ }
}

function offlineResponse(navigation) {
  return new Response(
    navigation
      ? '<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><title>نمو</title><p>لا يوجد اتصال بالإنترنت الآن. أعد المحاولة عند عودة الاتصال.</p>'
      : '',
    { status: 503, headers: { 'content-type': navigation ? 'text/html; charset=utf-8' : 'text/plain' } },
  );
}

async function cacheFirstNavigation(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = (await cache.match(request))
    || (await cache.match('./index.html'))
    || (await cache.match('./'));
  if (cached) return cached;
  let response;
  try {
    response = await fetch(request);
  } catch {
    return offlineResponse(true);
  }
  if (isCacheable(response)) putQuietly(cache, request, response);
  return response;
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;
  let response;
  try {
    response = await fetch(request);
  } catch {
    return offlineResponse(false);
  }
  if (isCacheable(response)) putQuietly(cache, request, response);
  return response;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (isApiRequest(url)) return;
  if (request.mode === 'navigate') {
    event.respondWith(cacheFirstNavigation(request));
    return;
  }
  event.respondWith(cacheFirst(request));
});
