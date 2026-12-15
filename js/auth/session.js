// Session: who is using this device, and whether it is linked to a workspace.
//
// Unlinked (the M1 behaviour): one local owner, no server, no login.
// Linked: the session holds the workspace id, the user, the device code the server
// assigned, and a 24 hour token. The token lives in `meta` (never in a backup, never in
// a synced record). When it expires the app keeps working offline and only asks for the
// PIN again before the next sync.
//
// The quick-unlock PIN is a LOCAL secret: it is hashed into `meta` on this device and
// never leaves it.

export const OWNER_USER_ID = 'local-owner';
export const SESSION_KEY = 'syncSession';
export const RENEWAL_KEY = 'syncRenewal';
export const QUICK_UNLOCK_KEY = 'quickUnlock';

let session = null;

let signals = null;
function sessionSignals() {
  if (!signals && typeof window !== 'undefined' && typeof window.BroadcastChannel === 'function') {
    signals = new BroadcastChannel('nomo:device-session');
  }
  return signals;
}

// Local same-origin notification only. Never broadcast a PIN, access token or renewal key.
export function signalSessionChange(kind, deviceId = null) {
  sessionSignals()?.postMessage({ kind, deviceId });
}

export function watchSessionChanges(callback) {
  sessionSignals()?.addEventListener('message', (event) => callback(event.data));
}

/** The unlinked session: the owner, working fully offline. */
export function startLocalSession() {
  session = {
    userId: OWNER_USER_ID,
    displayName: 'المالك',
    role: 'owner',
    deviceCode: 'A',
    workspaceId: null,
    token: null,
    expiresAt: null,
    linked: false,
  };
  return session;
}

/** Reads the linked session from meta, or falls back to the local owner. */
export async function loadSession(db) {
  const row = db ? await db.get('meta', SESSION_KEY) : null;
  const stored = row && row.value ? row.value : null;
  if (stored && stored.workspaceId && stored.userId) {
    session = {
      userId: stored.userId,
      username: stored.username || '',
      displayName: stored.displayName || 'المالك',
      role: stored.role || 'owner',
      deviceCode: stored.deviceCode || 'A',
      deviceId: stored.deviceId || null,
      deviceLabel: stored.deviceLabel || '',
      workspaceId: stored.workspaceId,
      token: stored.token || null,
      expiresAt: stored.expiresAt || null,
      linkedAt: stored.linkedAt || null,
      linked: true,
    };
    return session;
  }
  return startLocalSession();
}

export function getSession() {
  return session;
}

export function isLinked() {
  return Boolean(session && session.workspaceId);
}

export function isSignedIn() {
  return Boolean(session && session.token && !tokenExpired());
}

export function tokenExpired(at = Date.now()) {
  if (!session || !session.expiresAt) return true;
  const expiry = Date.parse(session.expiresAt);
  return !Number.isFinite(expiry) || expiry <= at;
}

/** True when the app must ask for the PIN before the next sync. */
export function needsLogin() {
  return isLinked() && tokenExpired();
}

export function deviceCode() {
  return (session && session.deviceCode) || 'A';
}

export function deviceIdOf() {
  return (session && session.deviceId) || null;
}

export async function saveSession(db, patch) {
  session = { ...(session || {}), ...patch, linked: Boolean((patch.workspaceId || (session && session.workspaceId))) };
  if (!db) return session;
  const stored = {
    userId: session.userId,
    username: session.username || '',
    displayName: session.displayName,
    role: session.role,
    deviceCode: session.deviceCode,
    deviceId: session.deviceId,
    deviceLabel: session.deviceLabel,
    workspaceId: session.workspaceId,
    token: session.token,
    expiresAt: session.expiresAt,
    linkedAt: session.linkedAt,
  };
  await db.tx(['meta'], 'readwrite', async (tx) => {
    // The renewal credential belongs to the device, not to one access token. Saving the
    // session again for the same device (a re-login after an expiry, a forced PIN change)
    // must not throw it away, or the next restart would ask for the PIN again.
    const key = (await tx.get('meta', RENEWAL_KEY))?.value;
    const keep = Boolean(key && stored.deviceId && key.deviceId === stored.deviceId
      && key.workspaceId === stored.workspaceId && key.userId === stored.userId);
    if (!keep) await tx.remove('meta', RENEWAL_KEY);
    await tx.put('meta', { key: SESSION_KEY, value: stored });
  });
  return session;
}

/** Forgets the link on this device. Local data is never touched by this. */
export async function clearSession(db) {
  session = null;
  if (db) await db.tx(['meta'], 'readwrite', async (tx) => {
    await tx.remove('meta', RENEWAL_KEY);
    await tx.put('meta', { key: SESSION_KEY, value: null });
  });
  signalSessionChange('unlinked');
  return startLocalSession();
}

/* ------------------------------------------------------------ quick unlock */

export async function derivePinHash(pin, saltHex, iterations) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const salt = new Uint8Array(String(saltHex).match(/.{2}/g).map((byte) => parseInt(byte, 16)));
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256);
  return [...new Uint8Array(bits)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function readQuickUnlock(db) {
  const row = db ? await db.get('meta', QUICK_UNLOCK_KEY) : null;
  return (row && row.value) || { enabled: false, salt: '', hash: '', iterations: 0 };
}

export async function verifyQuickUnlock(db, pin) {
  const stored = await readQuickUnlock(db);
  if (!stored.enabled || !stored.hash) return true;
  const hash = await derivePinHash(pin, stored.salt, stored.iterations || 100000);
  return hash === stored.hash;
}
