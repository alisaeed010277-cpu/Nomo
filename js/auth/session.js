// Session.
// M1: a single local owner session on this device (no login screen, no server).
// M2 replaces this with username + PIN against the backend, a local quick-unlock PIN
// and the device registration that assigns a device code.

import { newId } from '../store.js';

export const OWNER_USER_ID = 'local-owner';

let session = null;

/** M1 session: the owner, working fully offline. */
export function startLocalSession() {
  session = {
    userId: OWNER_USER_ID,
    displayName: 'المالك',
    role: 'owner',
    deviceCode: 'A',
    online: false,
    milestone: 1,
  };
  return session;
}

export function getSession() {
  return session;
}

export function isSignedIn() {
  return Boolean(session && session.userId);
}

export function deviceIdFor(store) {
  return newId();
}

/* ---- Filled in by milestone 2 (login, tokens, quick unlock) ---- */
export function notAvailableInMilestone1(name) {
  throw new Error(`${name} is delivered in milestone 2`);
}
