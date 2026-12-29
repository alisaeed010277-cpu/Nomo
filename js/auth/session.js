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

import { SYNCED_STORES } from '../db.js';
import {
  serverNow, clockOffsetMs, restoreClockOffset, resetClock, CLOCK_OFFSET_META_KEY,
} from '../sync/clock.js';

export const OWNER_USER_ID = 'local-owner';
export const SESSION_KEY = 'syncSession';
export const RENEWAL_KEY = 'syncRenewal';
export const QUICK_UNLOCK_KEY = 'quickUnlock';
export const PENDING_LOGIN_DEVICE_KEY = 'pendingLoginDevice';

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
  // The persisted server-clock offset comes back before anything judges
  // token expiry, so an offline reload on a skewed phone clock keeps the
  // correction the last login/renew measured.
  if (db) {
    try {
      const offsetRow = await db.get('meta', CLOCK_OFFSET_META_KEY);
      if (offsetRow && Number.isFinite(Number(offsetRow.value))) {
        restoreClockOffset(Number(offsetRow.value));
      }
    } catch { /* an unreadable offset is no offset, never a boot failure */ }
  }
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

/* ---------------------------------------------------------- login input */

/**
 * The server's username rule, mirrored on the screen: English letters,
 * digits and . _ @ - only, 3 to 40 characters. Checking here means an
 * Arabic or spaced username is refused with a clear message BEFORE it
 * reaches the server, where it would count as a failed login attempt and
 * feed the lockout throttle (the 28 Dec client lockout: 6 of 7 failures
 * were username format, never the PIN).
 */
export function isValidUsername(value) {
  const text = String(value || '').trim();
  return text.length >= 3 && text.length <= 40 && /^[A-Za-z0-9._@-]+$/.test(text);
}

/** Arabic-Indic and Eastern Arabic digits typed in a PIN become Western. */
export function normalizePinDigits(value) {
  return String(value || '')
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0));
}

/**
 * The username this device already knows from its stored (possibly
 * expired) session, so the re-login screen opens filled instead of asking
 * the owner to recall an English username created days earlier on another
 * device. The display name is never a substitute: it is Arabic free text
 * and the server refuses it as a username.
 */
export function savedLoginUsername(stored) {
  const username = stored && typeof stored.username === 'string' ? stored.username.trim() : '';
  return isValidUsername(username) ? username : '';
}

/**
 * Every refusal the login/setup/change-PIN screens can receive, named in
 * Arabic with its reason. login-failed deliberately does not say which of
 * username or PIN was wrong (the server does not either), but it says
 * exactly that instead of the old generic «رفض الخادم الطلب (login-failed)».
 * Returns null for codes with no login meaning; the caller falls back.
 */
export function loginErrorMessage(error) {
  if (!error || !error.code) return null;
  switch (error.code) {
    case 'login-failed': return { key: 'sync.errorLoginFailed' };
    case 'invalid-username': return { key: 'sync.errorUsername' };
    case 'too-many-attempts': {
      const seconds = error.payload && Number(error.payload.retryAfterSeconds);
      return Number.isFinite(seconds) && seconds > 0
        ? { key: 'sync.loginWait', params: { seconds: String(Math.ceil(seconds)) } }
        : { key: 'sync.errorTooMany' };
    }
    case 'too-many-devices': return { key: 'sync.errorTooManyDevices' };
    case 'device-revoked': return { key: 'sync.errorRevoked' };
    case 'wrong-pin': return { key: 'sync.wrongPinCurrent' };
    case 'pin-too-short': return { key: 'sync.pinTooShort' };
    case 'pin-unchanged': return { key: 'sync.pinUnchanged' };
    case 'bad-setup-key': return { key: 'sync.errorSetupKey' };
    case 'already-set-up': return { key: 'sync.errorAlreadySetUp' };
    case 'username-taken': return { key: 'sync.errorUsernameTaken' };
    case 'client-too-old': return { key: 'sync.errorClientTooOld' };
    case 'timeout': return { key: 'sync.errorTimeout' };
    case 'network':
    case 'no-server':
    case 'unhealthy': return { key: 'sync.errorNetwork' };
    default: return null;
  }
}

export function isLinked() {
  return Boolean(session && session.workspaceId);
}

export function isSignedIn() {
  return Boolean(session && session.token && !tokenExpired());
}

export function tokenExpired(at = serverNow()) {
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

function storedSessionOf(next) {
  return {
    userId: next.userId,
    username: next.username || '',
    displayName: next.displayName,
    role: next.role,
    deviceCode: next.deviceCode,
    deviceId: next.deviceId,
    deviceLabel: next.deviceLabel,
    workspaceId: next.workspaceId,
    token: next.token || null,
    expiresAt: next.expiresAt,
    linkedAt: next.linkedAt,
  };
}

async function writeSessionInTx(tx, stored) {
  // A successful login/setup (the only writers through here) always clears
  // the renewal credential: after sign-out-all, a PIN change or the idle
  // limit the stored secret is dead, and keeping it made renewal reuse it
  // and fail every 24h forever. Clearing is safe — the first sync with the
  // fresh PIN-derived token enrols a new credential (renewal.js).
  await tx.remove('meta', RENEWAL_KEY);
  await tx.put('meta', { key: SESSION_KEY, value: stored });
  // Persist the clock offset the login response just measured, in the same
  // transaction, so token expiry survives an offline reload.
  await tx.put('meta', { key: CLOCK_OFFSET_META_KEY, value: clockOffsetMs() });
}

export async function saveSession(db, patch) {
  const next = { ...(session || {}), ...patch, linked: Boolean(patch.workspaceId || (session && session.workspaceId)) };
  if (db) {
    await db.tx(['meta'], 'readwrite', (tx) => writeSessionInTx(tx, storedSessionOf(next)));
  }
  // Memory follows the committed write, never precedes it: a failed
  // transaction must not leave this page believing in a session the
  // device never stored.
  session = next;
  return session;
}

/**
 * A login the server accepted, held in memory only. It is NOT the session
 * yet: on a device that already holds a book, persisting it before the
 * owner decides (wipe this device, or cancel) would link the local book to
 * the workspace behind the decision screen — cancelling, reloading, or the
 * sync interval firing would then merge two books silently. Only
 * `commitPendingLogin` makes it real, after the decision.
 */
export function pendingSessionFromLogin(response) {
  return {
    userId: response.user.id,
    username: response.user.username || '',
    displayName: response.user.displayName,
    role: response.user.role || 'owner',
    deviceId: response.device.id,
    deviceCode: response.device.code,
    deviceLabel: response.device.label,
    workspaceId: response.workspaceId,
    token: response.token,
    expiresAt: response.expiresAt,
    linkedAt: new Date().toISOString(),
  };
}

/**
 * The one thing an accepted-but-undecided login may persist: the device id
 * the server minted for this user. Login presents meta's deviceId, which on
 * a shared device still names the previous user's device, so the server
 * mints a fresh device row for this user at login time — before the
 * wipe/cancel decision. Remembering only that id (no token, no workspace,
 * no link; the book stays unmerged) means cancelling the decision and
 * signing in again presents the same id and reuses that one row, instead
 * of minting a new ghost device on every cancelled attempt.
 *
 * One note PER username + server, all under the one meta key: a shared
 * device where two users alternate cancelled logins must keep both ids,
 * or each user's cancel erases the other's note and the next attempt
 * mints another ghost. A note is dropped inside the commit transaction
 * once that login is decided; other users' notes survive the commit, and
 * unlinking keeps the notes (device identity only, like meta's deviceId)
 * so a later login still reuses its row instead of minting a new one.
 * The pre-3.3.33 single-note shape ({username, base, deviceId}) is still
 * read, and is folded into the map on the next remember.
 */
const PENDING_LOGIN_DEVICE_LIMIT = 20;

function pendingNoteKey(username, base) {
  return JSON.stringify([
    String(base || ''),
    String(username || '').trim().toLowerCase(),
  ]);
}

function pendingNotesOf(value) {
  const notes = {};
  if (!value || typeof value !== 'object') return notes;
  if (value.entries && typeof value.entries === 'object') {
    for (const entry of Object.values(value.entries)) {
      if (entry && entry.deviceId) {
        notes[pendingNoteKey(entry.username, entry.base)] = {
          username: String(entry.username || '').trim().toLowerCase(),
          base: String(entry.base || ''),
          deviceId: entry.deviceId,
          updatedAt: entry.updatedAt || '',
        };
      }
    }
  } else if (value.deviceId) {
    // Legacy single note written before the per-user map.
    notes[pendingNoteKey(value.username, value.base)] = {
      username: String(value.username || '').trim().toLowerCase(),
      base: String(value.base || ''),
      deviceId: value.deviceId,
      updatedAt: value.updatedAt || '',
    };
  }
  return notes;
}

export async function rememberPendingLoginDevice(db, { username, base, deviceId }) {
  if (!db || !deviceId) return;
  // Read-modify-write in one transaction so two tabs remembering two
  // different users cannot overwrite each other's note.
  await db.tx(['meta'], 'readwrite', async (tx) => {
    const notes = pendingNotesOf((await tx.get('meta', PENDING_LOGIN_DEVICE_KEY))?.value);
    notes[pendingNoteKey(username, base)] = {
      username: String(username || '').trim().toLowerCase(),
      base: String(base || ''),
      deviceId,
      updatedAt: new Date().toISOString(),
    };
    const kept = Object.entries(notes)
      .sort((a, b) => String(b[1].updatedAt).localeCompare(String(a[1].updatedAt)))
      .slice(0, PENDING_LOGIN_DEVICE_LIMIT);
    await tx.put('meta', {
      key: PENDING_LOGIN_DEVICE_KEY,
      value: { entries: Object.fromEntries(kept) },
    });
  });
}

export async function pendingLoginDeviceId(db, { username, base }) {
  if (!db) return null;
  const row = await db.get('meta', PENDING_LOGIN_DEVICE_KEY);
  const note = pendingNotesOf(row && row.value)[pendingNoteKey(username, base)];
  return note ? note.deviceId : null;
}

/**
 * Drops the decided login's note inside the commit transaction: the entry
 * whose device id just became this device's session (and, when known, the
 * same username). Every other user/server note stays.
 */
async function dropPendingLoginDeviceInTx(tx, { username, deviceId }) {
  if (!deviceId) return;
  const notes = pendingNotesOf((await tx.get('meta', PENDING_LOGIN_DEVICE_KEY))?.value);
  const name = String(username || '').trim().toLowerCase();
  let changed = false;
  for (const [key, note] of Object.entries(notes)) {
    if (note.deviceId === deviceId && (!name || !note.username || note.username === name)) {
      delete notes[key];
      changed = true;
    }
  }
  if (!changed) return;
  if (Object.keys(notes).length === 0) {
    await tx.remove('meta', PENDING_LOGIN_DEVICE_KEY);
  } else {
    await tx.put('meta', { key: PENDING_LOGIN_DEVICE_KEY, value: { entries: notes } });
  }
}

/**
 * Where an accepted login lands: a continuation of this device's own link
 * goes straight back to syncing; a device holding a real book waits for the
 * owner's wipe/cancel decision with nothing persisted; an empty (or
 * pristine-defaults) device pulls.
 */
export function loginLanding({ continuation, empty, pristine }) {
  if (continuation) return 'continued';
  if (!empty && !pristine) return 'not-empty';
  return 'pulled';
}

/**
 * Makes a pending login the session of this device, atomically. Call only
 * after the decision. ONE transaction carries everything the decision
 * means — wiping the local book (when the owner chose that), clearing the
 * pristine defaults (via `insideTx`), the session itself, the device
 * code/id in meta (login and setup present meta's deviceId, so a minted id
 * that lived only in the session made every re-login mint another device),
 * the hasSyncedBefore flag, and dropping this login's pending-device note
 * (other users' notes on a shared device survive) — so a
 * crash or reload between steps can never leave a wiped-but-unlinked
 * device, a session whose meta names another user's device, or a
 * half-committed setup. The in-memory session changes only after the
 * transaction commits.
 */
export async function commitPendingLogin(db, pending, options = {}) {
  const next = { ...pending, linked: Boolean(pending.workspaceId) };
  if (db) {
    const stores = options.wipeLocalBook || options.insideTx || options.guardInTx
      ? [...SYNCED_STORES, 'outbox', 'recordSync', 'meta']
      : ['meta'];
    await db.tx(stores, 'readwrite', async (tx) => {
      // The landing decision is re-proved inside this transaction before
      // anything is wiped, cleared or committed (see assertLoginLandingInTx
      // and the wipe fingerprint in the login view).
      if (options.guardInTx) await options.guardInTx(tx);
      if (options.wipeLocalBook) {
        for (const storeName of SYNCED_STORES) await tx.clear(storeName);
        await tx.clear('outbox');
        await tx.clear('recordSync');
        await tx.put('meta', { key: 'syncCursor', value: 0 });
        await tx.put('meta', { key: 'hasSyncedBefore', value: false });
      }
      if (options.insideTx) await options.insideTx(tx);
      await writeSessionInTx(tx, storedSessionOf(next));
      if (pending.deviceCode) await tx.put('meta', { key: 'deviceCode', value: pending.deviceCode });
      if (pending.deviceId) await tx.put('meta', { key: 'deviceId', value: pending.deviceId });
      if (options.hasSyncedBefore !== undefined) {
        await tx.put('meta', { key: 'hasSyncedBefore', value: Boolean(options.hasSyncedBefore) });
      }
      await dropPendingLoginDeviceInTx(tx, pending);
    });
  }
  session = next;
  return getSession();
}

/**
 * Commits a first-device setup exactly as atomically as a login decision:
 * session, device code/id and hasSyncedBefore land in one transaction, so
 * a reload mid-setup cannot leave a session pointing at a device meta
 * never recorded (the next login would mint a second device).
 */
export async function commitSetupSession(db, fields) {
  return commitPendingLogin(db, fields, { hasSyncedBefore: false });
}

/**
 * Forgets the link on this device. Local data is never touched by this.
 * The pending-login device notes stay: they are device identity only (no
 * token, no link), like meta's deviceId which also stays, and dropping
 * them would make the next login on this shared device mint a ghost row.
 */
export async function clearSession(db) {
  session = null;
  // Unlinking forgets EVERYTHING the link brought with it, in one
  // transaction: the session and renewal secret, the licence lock (a
  // read-only device must become a writable local book again the moment
  // it is unlinked), and the sync position (cursor, has-synced flag and
  // per-record base seqs), so a later re-link pulls from zero instead of
  // trusting the old workspace's bases. Business records are untouched.
  resetClock();
  if (db) await db.tx(['meta', 'recordSync'], 'readwrite', async (tx) => {
    await tx.remove('meta', RENEWAL_KEY);
    await tx.remove('meta', CLOCK_OFFSET_META_KEY);
    await tx.put('meta', { key: SESSION_KEY, value: null });
    await tx.put('meta', { key: 'licenseLocked', value: false });
    await tx.put('meta', { key: 'syncCursor', value: 0 });
    await tx.put('meta', { key: 'hasSyncedBefore', value: false });
    await tx.clear('recordSync');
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

/* Wrong-PIN throttling that survives a reload (F-23): attempts and the
 * lock-until instant live in meta (IndexedDB), not in the lock screen's
 * memory, so refreshing the page no longer resets the pause. */
export const QUICK_UNLOCK_ATTEMPTS_KEY = 'quickUnlockAttempts';

export function nextQuickUnlockLock(attempts, now = Date.now()) {
  const count = Math.max(0, Math.trunc(attempts || 0));
  return {
    attempts: count,
    lockedUntil: count > 0 && count % 3 === 0
      ? now + Math.min(60000, 5000 * (count / 3))
      : 0,
  };
}

export async function readQuickUnlockAttempts(db) {
  const row = db ? await db.get('meta', QUICK_UNLOCK_ATTEMPTS_KEY).catch(() => null) : null;
  const value = (row && row.value) || {};
  return {
    attempts: Math.max(0, Math.trunc(value.attempts || 0)),
    lockedUntil: Math.max(0, Math.trunc(value.lockedUntil || 0)),
  };
}

export async function writeQuickUnlockAttempts(db, state) {
  if (!db) return;
  await db.put('meta', { key: QUICK_UNLOCK_ATTEMPTS_KEY, value: state });
}

export async function clearQuickUnlockAttempts(db) {
  await writeQuickUnlockAttempts(db, { attempts: 0, lockedUntil: 0 });
}
