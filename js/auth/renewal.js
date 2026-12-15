// A separate device credential, never put in a backup or ordinary sync request.
// All local updates re-check the persisted session to avoid reviving an unlinked or
// newly authenticated session after another tab signs out while this request is in flight.
import { apiBase } from '../config/backend.js';
import * as api from '../sync/api.js';
import { getSession, loadSession, SESSION_KEY, RENEWAL_KEY } from './session.js';

const RENEW_EARLY_MS = 5 * 60 * 1000;
const linkedTo = (a, b) => Boolean(a && b && a.workspaceId && a.workspaceId === b.workspaceId
  && a.deviceId && a.deviceId === b.deviceId && a.userId === b.userId);
const accessAlive = (session) => Boolean(session?.token && Date.parse(session.expiresAt) > Date.now());
const randomSecret = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');
const unavailable = () => new api.SyncHttpError(401, 'renewal-reauth-required');

export function createSessionRenewal(db, onRenewed) {
  let inflight;
  let unsupported = false;

  async function resolve() {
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
    if (key.expiresAt && expiry > Date.now() + RENEW_EARLY_MS) return synced();
    if (!key.expiresAt && !accessAlive(occupied)) return synced();
    try {
      if (key.expiresAt && Date.parse(key.expiresAt) <= Date.now()) {
        if (accessAlive(occupied)) return synced();
        throw unavailable();
      }
      const response = key.expiresAt
        ? await api.renewSession(occupied.deviceId, key.secret, base)
        : await api.enrollRenewal(key.secret, occupied.token, base);
      if (!linkedTo(occupied, response) || !accessAlive(response)
        || !(Date.parse(response.renewalExpiresAt) > Date.now())) throw unavailable();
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
