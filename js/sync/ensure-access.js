// Renew-before-request for screens that talk to the server outside the sync
// engine (devices, conflicts, server export, pair-code issue). Those screens
// used to send session.token as-is: past its 24h life the server answered
// 401 and the owner saw a false «انتهت الجلسة» even though this trusted
// device renews silently for 180 days. Every such request now goes through
// ensureFreshAccess(db) first and uses the returned session's token.
//
// One renewal instance per database, shared by every screen. The engine
// holds its own instance; that is safe because the renewal network step
// runs under the cross-tab lock in auth/renewal.js and re-reads the stored
// session inside it — whichever instance renews first, the other finds a
// fresh token and does nothing.
import { createSessionRenewal } from '../auth/renewal.js';
import { getSession } from '../auth/session.js';

const renewals = new WeakMap();

export function ensureFreshAccess(db) {
  if (!db) return Promise.resolve(getSession());
  let ensureAccess = renewals.get(db);
  if (!ensureAccess) {
    ensureAccess = createSessionRenewal(db);
    renewals.set(db, ensureAccess);
  }
  return ensureAccess();
}
