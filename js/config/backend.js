// Backend API base URL.
//
// The owner deploys the Worker AFTER this build is installed, so the address cannot be
// baked into the code: it is stored in the device's `meta` store from the link screen
// and read from there at boot. config/backend.js stays as the fallback for a build that
// wants a default, and as the single place the static QA check allows a remote URL.
export const API_BASE = '';

// Ten-digit codes are redeemed only at this Nomo release's own Worker. Local
// browser tests serve the app and dev Worker from the same loopback origin.
// This address is only the fallback for a brand-new device that has no
// saved server address yet (it has nowhere else to redeem the code); a
// configured address (meta.apiBase, set on the sync/link screens) always
// wins over it at both call sites, so moving the Worker is a settings
// change on linked devices, not a code change.
export function pairingBase() {
  const here = globalThis.location;
  if (here && ['127.0.0.1', 'localhost'].includes(here.hostname)) return here.origin;
  return 'https://nomo-sync.alisalem010277.workers.dev';
}

// Protocol the app speaks on the wire. The server publishes minClientProtocol on
// /health, /me and every sync response; a client below that minimum pauses sync (reads
// and local work keep working) and shows 'يلزم تحديث التطبيق'. Bump this together with
// SYNC_LIMITS.protocolVersion in js/sync/rules.js.
export const PROTOCOL_VERSION = 5;

let cached = '';

export function normalizeBase(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

export function setApiBase(value) {
  cached = normalizeBase(value);
  return cached;
}

/** The address stored on this device, else the build's default. */
export function apiBase() {
  return cached || normalizeBase(API_BASE);
}

export function isBackendConfigured() {
  return apiBase().length > 0;
}

/** Reads meta.apiBase once at boot so apiBase() can stay synchronous. */
export async function loadApiBase(db) {
  if (!db) return apiBase();
  const row = await db.get('meta', 'apiBase');
  return setApiBase(row && row.value ? row.value : API_BASE);
}

/** A saved address must be an https origin (http is allowed only for local testing). */
export function validateBase(value) {
  const text = normalizeBase(value);
  if (!text) return { ok: false, reason: 'empty' };
  let url;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, reason: 'scheme' };
  // Plain http only on loopback (local dev): the CSP connect-src allows
  // 'self' and https: only, so a non-local http address would be saved
  // happily and then blocked silently on every sync.
  if (url.protocol === 'http:'
    && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    return { ok: false, reason: 'scheme' };
  }
  if (url.pathname !== '/' && url.pathname !== '') return { ok: false, reason: 'path' };
  if (url.search || url.hash) return { ok: false, reason: 'path' };
  return { ok: true, value: url.origin };
}
