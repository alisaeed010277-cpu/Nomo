// A separate device credential, never put in a backup or ordinary sync request.
// All local updates re-check the persisted session to avoid reviving an unlinked or
// newly authenticated session after another tab signs out while this request is in flight.
//
// Cross-tab: the enrol/renew network step runs under ONE lock shared by every
// tab of this origin — navigator.locks where present, else a short lease row
// in meta — because two tabs rotating the secret at once strand one of them
// with a dead credential. The lock is taken only when a network step is
// actually due, and the state is re-read inside it: the tab that waited
// usually finds the other tab already renewed and does nothing.
import { apiBase } from '../config/backend.js';
import * as api from '../sync/api.js';
import { serverNow, clockOffsetMs, CLOCK_OFFSET_META_KEY } from '../sync/clock.js';
import { getSession, loadSession, SESSION_KEY, RENEWAL_KEY } from './session.js';

const RENEW_EARLY_MS = 5 * 60 * 1000;
const RENEWAL_LOCK_NAME = 'nomo:session-renewal';
const RENEWAL_LEASE_KEY = 'syncRenewalLock';
const RENEWAL_LEASE_MS = 30000;
const linkedTo = (a, b) => Boolean(a && b && a.workspaceId && a.workspaceId === b.workspaceId
  && a.deviceId && a.deviceId === b.deviceId && a.userId === b.userId);
// Token expiry answers to the server-corrected clock, never the raw device
// clock: a phone a day ahead must not judge a fresh token already dead.
const accessAlive = (session) => Boolean(session?.token && Date.parse(session.expiresAt) > serverNow());
const randomSecret = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');
const unavailable = () => new api.SyncHttpError(401, 'renewal-reauth-required');

export function createSessionRenewal(db, onRenewed) {
  let inflight;
  let unsupported = false;

  /**
   * Runs `fn` under the cross-tab renewal lock. Web Locks first; the meta
   * lease is the fallback for browsers without them (older Safari): a lease
   * row with an expiry, taken in one transaction, waited on while another
   * tab holds it, released by its owner. A crashed holder's lease expires
   * and the waiter takes over — the wait is bounded by the lease, never
   * endless, and the network step it guards has its own 20s timeout.
   */
  async function withCrossTabLock(fn) {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
    if (locks && typeof locks.request === 'function') {
      return locks.request(RENEWAL_LOCK_NAME, fn);
    }
    const owner = randomSecret();
    for (;;) {
      let acquired = false;
      let waitMs = 100;
      await db.tx(['meta'], 'readwrite', async (tx) => {
        const lease = (await tx.get('meta', RENEWAL_LEASE_KEY))?.value;
        const now = Date.now();
        if (!lease || lease.owner === owner || !(Number(lease.expiresAt) > now)) {
          await tx.put('meta', {
            key: RENEWAL_LEASE_KEY,
            value: { owner, expiresAt: now + RENEWAL_LEASE_MS },
          });
          acquired = true;
        } else {
          waitMs = Math.min(250, Math.max(25, Number(lease.expiresAt) - now));
        }
      });
      if (acquired) break;
      await new Promise((resolve) => { setTimeout(resolve, waitMs); });
    }
    try {
      return await fn();
    } finally {
      try {
        await db.tx(['meta'], 'readwrite', async (tx) => {
          const lease = (await tx.get('meta', RENEWAL_LEASE_KEY))?.value;
          if (lease && lease.owner === owner) await tx.remove('meta', RENEWAL_LEASE_KEY);
        });
      } catch { /* the lease expires on its own */ }
    }
  }

  /** Drops the stored credential only while it is still the one judged dead. */
  async function clearRenewalKey(secret) {
    await db.tx(['meta'], 'readwrite', async (tx) => {
      const current = (await tx.get('meta', RENEWAL_KEY))?.value;
      if (current && current.secret === secret) await tx.remove('meta', RENEWAL_KEY);
    });
  }

  async function resolve(allowLock = true, depth = 0) {
    const memory = getSession();
    const base = apiBase();
    if (!memory?.workspaceId || !base || !memory.deviceId) return memory;
    const context = await db.tx(['meta'], 'readwrite', async (tx) => {
      const occupied = (await tx.get('meta', SESSION_KEY))?.value;
      const savedBase = (await tx.get('meta', 'apiBase'))?.value || base;
      if (!linkedTo(memory, occupied) || savedBase !== base) return null;
      let key = (await tx.get('meta', RENEWAL_KEY))?.value;
      if (!linkedTo(key, occupied) || key.base !== base) key = null;
      if (!key && accessAlive(occupied) && !unsupported) {
        key = { workspaceId: occupied.workspaceId, deviceId: occupied.deviceId, userId: occupied.userId,
          base, secret: randomSecret(), expiresAt: null };
        await tx.put('meta', { key: RENEWAL_KEY, value: key });
      }
      return { occupied, key };
    });
    if (!context) {
      await loadSession(db);
      throw unavailable();
    }
    const { occupied, key } = context;
    const synced = async () => {
      const current = await loadSession(db);
      if (!linkedTo(memory, current)) throw unavailable();
      return current;
    };
    if (!key || unsupported) return synced();
    const expiry = Date.parse(occupied.expiresAt);
    // A credential that is already enrolled is only used near access expiry. A candidate
    // that was never enrolled is registered on the first sync instead of waiting for the
    // last five minutes: a phone closed overnight past the access token's own lifetime
    // must come back without a PIN, and an expired token can no longer enroll.
    if (key.expiresAt && expiry > serverNow() + RENEW_EARLY_MS) return synced();
    if (!key.expiresAt && !accessAlive(occupied)) return synced();
    if (key.expiresAt && Date.parse(key.expiresAt) <= serverNow()) {
      if (!accessAlive(occupied)) throw unavailable();
      // Dead credential, live access token: drop it and re-enrol in this
      // same call instead of stranding the next expiry on it.
      await clearRenewalKey(key.secret);
      return depth < 2 ? resolve(allowLock, depth + 1) : synced();
    }
    // A network step (enrol or renew) is due: exactly one tab may run it.
    if (allowLock) return withCrossTabLock(() => resolve(false, depth));
    try {
      const response = key.expiresAt
        ? await api.renewSession(occupied.deviceId, key.secret, base)
        : await api.enrollRenewal(key.secret, occupied.token, base);
      if (!linkedTo(occupied, response) || !accessAlive(response)
        || !(Date.parse(response.renewalExpiresAt) > serverNow())) throw unavailable();
      const saved = await db.tx(['meta'], 'readwrite', async (tx) => {
        const current = (await tx.get('meta', SESSION_KEY))?.value;
        const nextKey = (await tx.get('meta', RENEWAL_KEY))?.value;
        if (!linkedTo(occupied, current) || nextKey?.secret !== key.secret
          || ((await tx.get('meta', 'apiBase'))?.value || base) !== base) return false;
        if (current.token !== occupied.token && Date.parse(current.expiresAt) >= Date.parse(response.expiresAt)) return true;
        await tx.put('meta', { key: SESSION_KEY, value: { ...current,
          username: response.username || current.username, token: response.token, expiresAt: response.expiresAt } });
        // The server rotates the credential on every renewal. A lost response is covered
        // by the previous secret staying valid for ten minutes on the server side.
        await tx.put('meta', { key: RENEWAL_KEY, value: { ...key,
          secret: response.secret || key.secret, expiresAt: response.renewalExpiresAt } });
        // The offset this response measured (serverTime/Date) persists with
        // the session it just extended.
        await tx.put('meta', { key: CLOCK_OFFSET_META_KEY, value: clockOffsetMs() });
        return true;
      });
      if (!saved) {
        await loadSession(db);
        throw unavailable();
      }
      const next = await synced();
      if (onRenewed && next.token !== memory.token) onRenewed(next);
      return next;
    } catch (error) {
      if (error instanceof api.SyncHttpError && error.status === 404) {
        // Old Worker after rollback: existing access sessions still sync normally.
        // The refresh endpoint can be retried on the next app launch after an upgrade.
        unsupported = true;
        return synced();
      }
      if (error instanceof api.SyncHttpError && error.status === 401
        && error.code === 'renewal-reauth-required' && accessAlive(occupied)) {
        // The credential is dead (sign-out-all, PIN change, idle limit) but
        // the access token still lives: clear the dead key so the next sync
        // enrols a fresh one, instead of failing renewal every 24h forever.
        await clearRenewalKey(key.secret);
        return synced();
      }
      if (error instanceof api.SyncHttpError && (error.isNetwork || error.status >= 500) && accessAlive(occupied)) return synced();
      if (error instanceof api.SyncHttpError && error.status === 403 && !key.expiresAt
        && error.code === 'renewal-reauth-required' && accessAlive(occupied)) return synced();
      throw error;
    }
  }

  return function ensureAccess() {
    if (!inflight) inflight = resolve().finally(() => { inflight = null; });
    return inflight;
  };
}
