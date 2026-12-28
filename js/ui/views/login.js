// Auth screens: the first-device setup, the login of an additional device, the local
// quick-unlock lock screen, the initial-pull progress and the blocking screens.
//
// Everything here is a full-screen overlay on purpose: while a device is linking, or
// while its token needs renewing, no business write may happen behind the dialog.

import { el, clear, field, textInput, button, progressBar, inlineError } from '../components.js';
import { t } from '../../i18n/ar.js';
import * as api from '../../sync/api.js';
import { validateBase, setApiBase, apiBase, pairingBase, PROTOCOL_VERSION } from '../../config/backend.js';
import {
  getSession, readQuickUnlock, verifyQuickUnlock, derivePinHash,
  readQuickUnlockAttempts, writeQuickUnlockAttempts, clearQuickUnlockAttempts,
  nextQuickUnlockLock,
  pendingSessionFromLogin, loginLanding, commitPendingLogin, commitSetupSession,
  rememberPendingLoginDevice, pendingLoginDeviceId, SESSION_KEY,
  isValidUsername, normalizePinDigits, savedLoginUsername, loginErrorMessage,
} from '../../auth/session.js';
import { toast } from '../toast.js';
import { openBackupDatabase, saveSnapshot, buildBackupFile, downloadText, backupFileName, validateBackupFile, checksumOf } from '../../backup.js';
import { SYNCED_STORES, SCHEMA_VERSION } from '../../db.js';
import { seedDevice } from '../../sync/seed.js';
import { pullOutcomeToast } from '../../sync/engine.js';
import { pendingCount, rejectedCount, listDiscardVerify } from '../../sync/outbox.js';
import { today, digits } from '../format.js';
import { navigate } from '../../router.js';

export const MILESTONE = 2;

/**
 * The seed tail: hasSyncedBefore is earned only while this device is
 * still linked to the workspace that was just seeded — the persisted
 * session is read and the flag written in ONE meta transaction, so an
 * unlink (or re-link to a new workspace) in another tab during the
 * upload/verify cannot have the flag resurrect over the unlinked book
 * or land in the new one. Returns whether it applied; a refusal means
 * the seed's link is gone and the flow stops silently.
 */
async function markSeedSyncedIfLinked(db, workspaceId) {
  if (!workspaceId) return false;
  const current = getSession();
  if (current && current.workspaceId !== workspaceId) return false;
  let applied = false;
  await db.tx(['meta'], 'readwrite', async (tx) => {
    const row = await tx.get('meta', SESSION_KEY);
    if (row && (!row.value || row.value.workspaceId !== workspaceId)) return;
    applied = true;
    await tx.put('meta', { key: 'hasSyncedBefore', value: true });
  });
  return applied;
}

export class LoginNotAvailableError extends Error {
  constructor(what) {
    super(`${what} is delivered in milestone 2`);
    this.name = 'LoginNotAvailableError';
  }
}

function createOverlay({ title, subtitle, dismissible = false }) {
  const body = el('div', { class: 'stack' });
  const footer = el('div', { class: 'row-actions' });
  const card = el('div', { class: 'sync-overlay__card' },
    el('h2', { class: 'sync-overlay__title' }, title),
    subtitle ? el('p', { class: 'muted' }, subtitle) : null,
    body,
    footer);
  const root = el('div', { class: 'sync-overlay', role: 'dialog', 'aria-modal': 'true' }, card);
  document.body.appendChild(root);
  return {
    root,
    body,
    footer,
    setFooter(children) {
      clear(footer);
      for (const child of children) if (child) footer.appendChild(child);
    },
    close() {
      root.remove();
    },
    get dismissible() {
      return dismissible;
    },
  };
}

function passwordInput({ value, onInput, id, onEnter }) {
  return textInput({ value, type: 'password', onInput, id, onEnter });
}

/** Exported for the settings view, which sets the same local PIN. */
export async function hashPin(pin, saltHex, iterations) {
  return derivePinHash(pin, saltHex, iterations);
}

/* ------------------------------------------------------------------ guard */

async function localBusinessEmpty(store) {
  return store.isEmpty();
}

/**
 * The backup that unlocks a wipe must be a backup that actually exists and
 * actually validates — not a download click the browser may have swallowed.
 * So: build the file, validate it back (checksum + every row), store an
 * internal snapshot in the separate backup database (which survives the
 * wipe), and only then download. Any failure throws and the wipe stays shut.
 */
async function exportBackupNow(db) {
  const whole = await db.readSnapshot([...SYNCED_STORES, 'outbox', 'recordSync']);
  const data = Object.fromEntries(SYNCED_STORES.map((name) => [name, whole[name] || []]));
  const file = buildBackupFile({ data, createdAt: new Date().toISOString(), schemaVersion: SCHEMA_VERSION });
  const validation = validateBackupFile(file);
  if (!validation.ok) throw new Error(`backup-invalid:${validation.errors.join(',')}`);
  const backupDatabase = await openBackupDatabase(globalThis.indexedDB);
  await saveSnapshot(backupDatabase, { kind: 'pre-risk', data, note: 'before wiping this device to link it' });
  const name = backupFileName(today(), 'manual');
  downloadText(name, JSON.stringify(file));
  // The wipe is authorised only for the exact book this backup captured
  // (synced rows plus the queue/recordSync the wipe also destroys): a
  // write landing after the backup must demand a fresh backup, not be
  // wiped on the strength of the old one.
  return { name, fingerprint: checksumOf(whole) };
}

async function assertBookFingerprintInTx(tx, fingerprint) {
  const whole = {};
  for (const name of [...SYNCED_STORES, 'outbox', 'recordSync']) {
    whole[name] = await tx.getAll(name);
  }
  if (checksumOf(whole) !== fingerprint) {
    const error = new Error('sync.loginBookChanged');
    error.code = 'sync.loginBookChanged';
    throw error;
  }
}

/* ------------------------------------------------------- server address */

function serverAddressCard(state) {
  const card = el('div', { class: 'stack' });
  const input = textInput({
    value: state.base || apiBase(),
    placeholder: 'https://nomo.example.workers.dev',
    dir: 'ltr',
    onInput: (value) => {
      state.base = value;
    },
  });
  const note = el('p', { class: 'muted' });
  const check = button({
    label: t('sync.check'),
    tone: 'ghost',
    onClick: async () => {
      clear(note);
      const valid = validateBase(state.base);
      if (!valid.ok) {
        note.appendChild(inlineError(t('sync.serverInvalid')));
        return;
      }
      note.appendChild(el('span', { class: 'muted' }, t('sync.checking')));
      try {
        setApiBase(valid.value);
        const result = await api.health();
        note.appendChild(el('span', { class: 'muted' }, t('sync.checkOk', { version: result.version || '' })));
      } catch (error) {
        note.appendChild(inlineError(t('sync.checkFailed')));
      }
    },
  });
  card.appendChild(field({ label: t('sync.serverLabel'), control: input, hint: t('sync.serverHint') }));
  card.appendChild(el('div', { class: 'row-actions' }, check));
  card.appendChild(note);
  return card;
}

async function persistBase(db, value) {
  const valid = validateBase(value);
  if (!valid.ok) return { ok: false, reason: valid.reason };
  setApiBase(valid.value);
  await db.put('meta', { key: 'apiBase', value: valid.value });
  return { ok: true, value: valid.value };
}

/* ------------------------------------------------------------ pull panel */

function openPullPanel({ title, subtitle }) {
  const overlay = createOverlay({ title, subtitle });
  const text = el('p', { class: 'muted' }, t('sync.pullStarting'));
  const bar = el('div', { class: 'sync-progress' });
  overlay.body.appendChild(bar);
  overlay.body.appendChild(text);
  return {
    overlay,
    update(progress) {
      clear(bar);
      const done = progress && progress.applied ? progress.applied : 0;
      bar.appendChild(progressBar(done, Math.max(done + 1, done + (progress && progress.hasMore ? 1 : 0) || 1)));
      clear(text);
      text.appendChild(el('span', {}, t('sync.pullProgress', { done: String(done) })));
    },
    setMessage(message) {
      clear(text);
      text.appendChild(el('span', {}, message));
    },
    close() {
      overlay.close();
    },
  };
}

/* ------------------------------------------------------------- setup flow */

export function openSetupFlow({ db, store, engine, session, onDone, onCancel }) {
  const state = { base: apiBase(), setupKey: '', username: '', displayName: '', pin: '', pin2: '', label: '' };
  const overlay = createOverlay({ title: t('sync.setupTitle'), subtitle: t('sync.setupSubtitle') });
  const errorNode = el('div', {});

  overlay.body.appendChild(serverAddressCard(state));
  const setupKeyInput = textInput({ value: '', dir: 'ltr', onInput: (value) => { state.setupKey = value; } });
  const usernameInput = textInput({ value: '', dir: 'ltr', onInput: (value) => { state.username = value; } });
  const displayInput = textInput({ value: '', onInput: (value) => { state.displayName = value; } });
  const pinInput = passwordInput({ value: '', onInput: (value) => { state.pin = value; } });
  const pinInput2 = passwordInput({ value: '', onInput: (value) => { state.pin2 = value; } });
  const labelInput = textInput({ value: '', onInput: (value) => { state.label = value; } });
  overlay.body.appendChild(field({ label: t('sync.setupKey'), control: setupKeyInput, hint: t('sync.setupKeyHint') }));
  overlay.body.appendChild(field({ label: t('sync.username'), control: usernameInput, hint: t('sync.usernameHint') }));
  overlay.body.appendChild(field({ label: t('sync.displayName'), control: displayInput }));
  overlay.body.appendChild(field({ label: t('sync.pin'), control: pinInput, hint: t('sync.pinHint') }));
  overlay.body.appendChild(field({ label: t('sync.pinConfirm'), control: pinInput2 }));
  overlay.body.appendChild(field({ label: t('sync.deviceLabel'), control: labelInput, hint: t('sync.deviceLabelHint') }));
  overlay.body.appendChild(el('p', { class: 'muted' }, t('sync.backupFirstHint')));
  overlay.body.appendChild(errorNode);

  const start = button({
    label: t('sync.start'),
    tone: 'primary',
    onClick: async () => {
      clear(errorNode);
      const fail = (message) => errorNode.appendChild(inlineError(message));
      if (!state.setupKey.trim()) return fail(t('sync.setupKeyRequired'));
      if (!state.username.trim()) return fail(t('sync.usernameRequired'));
      if (!isValidUsername(state.username)) return fail(t('sync.errorUsername'));
      if (normalizePinDigits(state.pin).length < 6) return fail(t('sync.pinTooShort'));
      if (normalizePinDigits(state.pin) !== normalizePinDigits(state.pin2)) return fail(t('sync.pinMismatch'));
      const persisted = await persistBase(db, state.base);
      if (!persisted.ok) return fail(t('sync.serverInvalid'));
      start.disabled = true;
      try {
        const health = await api.health();
        if (!health || !health.ok) throw new api.SyncHttpError(0, 'unhealthy');
        await snapshotBeforeSetup(db);
        // No automatic backup download here: on iOS Safari a programmatic
        // blob download opens the file preview over the app and the setup
        // fetch that follows dies as a network error. The internal snapshot
        // above is the safety copy; the manual export stays available.
        const response = await api.setup({
          protocolVersion: PROTOCOL_VERSION,
          setupKey: state.setupKey.trim(),
          username: state.username.trim(),
          displayName: state.displayName.trim() || state.username.trim(),
          pin: normalizePinDigits(state.pin),
          deviceId: (await store.getMeta('deviceId', null)) || session.deviceId,
          deviceLabel: state.label.trim() || t('sync.deviceLabelDefault'),
        });
        // One atomic commit: session, device code/id and hasSyncedBefore
        // land together, so a reload mid-setup cannot leave a session
        // whose meta names no device (the next login would mint another).
        await commitSetupSession(db, {
          userId: response.user.id,
          username: state.username.trim(),
          displayName: response.user.displayName,
          role: response.user.role || 'owner',
          deviceId: response.device.id,
          deviceCode: response.device.code || 'A',
          deviceLabel: response.device.label,
          workspaceId: response.workspaceId,
          token: response.token,
          expiresAt: response.expiresAt,
          linkedAt: new Date().toISOString(),
        });
        overlay.close();
        const panel = openPullPanel({ title: t('sync.uploadTitle'), subtitle: t('sync.uploadSubtitle') });
        try {
          const seedSession = getSession();
          const result = await seedDevice({
            db,
            store,
            engine,
            session: seedSession,
            onProgress: (progress) => {
              if (progress && progress.phase === 'push') {
                panel.setMessage(t('sync.uploading', { done: String(progress.sent || 0), total: String(progress.total || 0) }));
              } else if (progress && progress.phase === 'enqueue') {
                panel.setMessage(t('sync.uploadPreparing'));
              }
            },
          });
          panel.setMessage(t('sync.verifying'));
          if (!result.verification.ok || (await rejectedCount(db).catch(() => 0)) > 0) {
            panel.close();
            showSeedFailure({ db, store, engine, result, onDone, onCancel });
            return;
          }
          if (!(await markSeedSyncedIfLinked(db, seedSession && seedSession.workspaceId))) {
            panel.close();
            return;
          }
          panel.close();
          if (engine) {
            engine.start();
            await engine.publish();
          }
          toast(t('sync.seedDone'), { tone: 'success' });
          location.reload();
        } catch (error) {
          panel.close();
          showFlowError(error, () => openSetupFlow({ db, store, engine, session, onDone, onCancel }), onCancel);
        }
      } catch (error) {
        start.disabled = false;
        fail(describeError(error));
      }
    },
  });
  overlay.setFooter([button({ label: t('common.cancel'), tone: 'ghost', onClick: () => { overlay.close(); if (onCancel) onCancel(); } }), start]);
  return overlay;
}

function storeNameOf(storeName) {
  const key = `backup.stores.${storeName}`;
  const label = t(key);
  return label === key ? storeName : label;
}

async function snapshotBeforeSetup(db) {
  const database = await openBackupDatabase(globalThis.indexedDB).catch(() => null);
  if (!database) return null;
  const data = await db.readSnapshot(SYNCED_STORES);
  return saveSnapshot(database, { kind: 'pre-risk', data, note: 'before linking this device' });
}

function describeError(error) {
  if (!error) return t('sync.errorUnknown');
  if (error instanceof api.SyncHttpError) {
    const named = loginErrorMessage(error);
    if (named) return t(named.key, named.params);
    if (error.isNetwork) return t('sync.errorNetwork');
    return t('sync.errorServer', { code: error.code });
  }
  return String((error && error.message) || error);
}

function showFlowError(error, retry, onCancel) {
  const overlay = createOverlay({ title: t('sync.errorTitle') });
  overlay.body.appendChild(el('p', {}, describeError(error)));
  overlay.setFooter([
    button({ label: t('common.cancel'), tone: 'ghost', onClick: () => { overlay.close(); if (onCancel) onCancel(); } }),
    button({ label: t('sync.retry'), tone: 'primary', onClick: () => { overlay.close(); retry(); } }),
  ]);
}

function showSeedFailure({ db, store, engine, result, onDone, onCancel }) {
  const verification = result.verification || result;
  const overlay = createOverlay({ title: t('sync.verifyFailedTitle'), subtitle: t('sync.verifyFailedHint') });
  const list = el('ul', { class: 'error-list' });
  for (const row of (verification.missing || []).slice(0, 10)) {
    list.appendChild(el('li', {}, t('sync.verifyMissing', { store: storeNameOf(row.store), id: String(row.id).slice(0, 8) })));
  }
  for (const row of (verification.revMismatch || []).slice(0, 10)) {
    list.appendChild(el('li', {}, t('sync.verifyRevMismatch', { store: storeNameOf(row.store), id: String(row.id).slice(0, 8), local: String(row.local), server: String(row.server) })));
  }
  if (!list.childNodes.length) {
    const serverTotal = Object.values(verification.serverCounts || {}).reduce((sum, value) => sum + value, 0);
    list.appendChild(el('li', {}, t('sync.verifyCounts', { local: String(verification.total), server: String(serverTotal) })));
  }
  overlay.body.appendChild(list);
  // Name the rejected rows HERE, at linking time — the 23 Dec seed left 54
  // of them to be discovered days later after an update, which frightened
  // the client. The count and the one-press fix are on this screen.
  const rejectedLine = el('p', { class: 'inline-error' });
  overlay.body.appendChild(rejectedLine);
  rejectedCount(db).then((count) => {
    if (count > 0) rejectedLine.textContent = t('sync.seedRejected', { count: digits(count) });
  }).catch(() => {});
  overlay.body.appendChild(el('p', { class: 'muted' }, t('sync.verifyChecksum', { local: verification.localChecksum, server: verification.serverChecksum })));
  overlay.setFooter([
    button({ label: t('common.cancel'), tone: 'ghost', onClick: () => { overlay.close(); if (onCancel) onCancel(); } }),
    button({
      label: t('sync.retry'),
      tone: 'primary',
      onClick: async () => {
        overlay.close();
        const panel = openPullPanel({ title: t('sync.uploadTitle'), subtitle: t('sync.uploadSubtitle') });
        try {
          const seedSession = getSession();
          const again = await seedDevice({ db, store, engine, session: seedSession, retry: true });
          panel.close();
          if (again.verification.ok && (await rejectedCount(db).catch(() => 0)) === 0) {
            if (!(await markSeedSyncedIfLinked(db, seedSession && seedSession.workspaceId))) return;
            if (engine) {
              engine.start();
              await engine.publish();
            }
            toast(t('sync.seedDone'), { tone: 'success' });
            // Same as a first-time seed success: reload so boot rebuilds the
            // store and engine with the linked identity (user/device/role)
            // instead of the pre-setup one this page was opened with.
            location.reload();
          } else {
            showSeedFailure({ db, store, engine, result: again, onDone, onCancel });
          }
        } catch (error) {
          panel.close();
          showFlowError(error, () => showSeedFailure({ db, store, engine, result, onDone, onCancel }), onCancel);
        }
      },
    }),
  ]);
}

/* ------------------------------------------------------------ code pairing */

function pairError(error) {
  if (error?.code === 'pair-invalid') return t('sync.pairInvalid');
  if (error?.code === 'pair-throttled') return t('sync.pairThrottled', { seconds: error.payload?.retryAfterSeconds || 300 });
  if (error?.code === 'pair-pin-change-required') return t('sync.pairResetRequired');
  if ([401, 403].includes(error?.status)) return t('sync.pairSignIn');
  if (error?.status === 404) return t('sync.pairUnavailable');
  return t('sync.pairFailed');
}

export function openPairIssue(session) {
  const overlay = createOverlay({ title: t('sync.pairNew'), subtitle: t('sync.pairShowHint') });
  const hint = el('p', {}, t('sync.checking'));
  overlay.body.appendChild(hint);
  let closed = false;
  let timer;
  const close = () => { closed = true; clearTimeout(timer); overlay.close(); };
  const cancel = button({ label: t('common.close'), onClick: close });
  overlay.setFooter([cancel]);
  (async () => {
    try {
      const result = await api.issuePair(session.token, apiBase() || pairingBase());
      if (closed) return;
      if (!/^[0-9]{10}$/.test(result.code || '')) throw new Error('invalid-code');
      hint.replaceChildren(el('strong', { dir: 'ltr', class: 'sync-pair-code', 'aria-label': t('sync.pairCode') }, result.code));
      timer = setTimeout(() => { hint.textContent = t('sync.pairExpired'); }, 1000 * Math.min(300, result.expiresInSeconds || 300));
    } catch (error) {
      if (!closed) hint.textContent = pairError(error);
    }
  })();
  return overlay;
}

export function openPairRedeem(store) {
  const overlay = createOverlay({ title: t('sync.pairEnter'), subtitle: t('sync.pairEnterHint') });
  const note = el('div', { 'aria-live': 'polite' });
  let busy = false;
  const input = textInput({ id: 'pair-code', dir: 'ltr', onEnter: () => submit.click() });
  input.setAttribute('inputmode', 'numeric');
  input.setAttribute('autocomplete', 'one-time-code');
  const cancel = button({ label: t('common.cancel'), tone: 'ghost', onClick: () => { if (!busy) overlay.close(); } });
  const submit = button({ label: t('sync.pairLink'), tone: 'primary', onClick: async () => {
    if (busy) return;
    clear(note);
    const code = input.value.trim().replace(/[\u0660-\u0669\u06f0-\u06f9]/g, (digit) => String(digit.charCodeAt(0) & 15));
    if (!/^[0-9]{10}$/.test(code)) { note.appendChild(inlineError(t('sync.pairFormat'))); return; }
    busy = true;
    submit.disabled = cancel.disabled = input.disabled = true;
    let redeemed = false;
    try {
      if (!(await store.preparePairing())) { note.appendChild(inlineError(t('sync.pairHasData'))); return; }
      const base = apiBase() || pairingBase();
      const response = await api.redeemPair(code, base);
      redeemed = true;
      const session = {
        userId: response.user.id, username: response.user.username || '',
        displayName: response.user.displayName, role: response.user.role,
        deviceId: response.device.id, deviceCode: response.device.code, deviceLabel: response.device.label,
        token: response.token, expiresAt: response.expiresAt, workspaceId: response.workspaceId,
        linkedAt: new Date().toISOString(),
      };
      if (!(await store.preparePairing(session, base))) { note.appendChild(inlineError(t('sync.pairHasData'))); return; }
      // Boot uses the paired identity to build the store and performs first pull before push.
      location.reload();
    } catch (error) {
      note.appendChild(inlineError(redeemed ? t('sync.pairLocalFailed') : pairError(error)));
    } finally {
      busy = false;
      submit.disabled = cancel.disabled = input.disabled = false;
    }
  } });
  overlay.body.appendChild(field({ label: t('sync.pairCode'), control: input }));
  overlay.body.appendChild(note);
  overlay.setFooter([cancel, submit]);
  return overlay;
}

/* ------------------------------------------------------------- login flow */

export function openDeviceLogin({ db, store, engine, onDone, onCancel, reason }) {
  const overlay = createOverlay({
    title: t('sync.loginTitle'),
    subtitle: reason === 'expired' ? t('sync.loginExpiredHint') : t('sync.loginSubtitle'),
  });
  // Re-login after an expiry: this device already knows its username (and
  // device label) from the stored session, so the screen opens filled and
  // only the PIN is asked for. A fresh additional device has no saved
  // session and starts empty, with the format hint visible either way.
  const saved = getSession();
  const state = {
    username: savedLoginUsername(saved),
    pin: '',
    label: (saved && saved.deviceLabel) || '',
  };
  const errorNode = el('div', {});
  const usernameInput = textInput({ value: state.username, dir: 'ltr', onInput: (value) => { state.username = value; } });
  const pinInput = passwordInput({ value: '', onInput: (value) => { state.pin = value; } });
  const labelInput = textInput({ value: state.label, onInput: (value) => { state.label = value; } });
  overlay.body.appendChild(field({ label: t('sync.username'), control: usernameInput, hint: t('sync.usernameFormatHint') }));
  overlay.body.appendChild(field({ label: t('sync.pin'), control: pinInput }));
  overlay.body.appendChild(field({ label: t('sync.deviceLabel'), control: labelInput, hint: t('sync.deviceLabelHint') }));
  overlay.body.appendChild(errorNode);
  const serverLine = el('p', { class: 'muted' }, t('sync.serverCurrent', { base: apiBase() || t('sync.serverMissing') }));
  overlay.body.appendChild(serverLine);

  const submit = button({
    label: t('sync.login'),
    tone: 'primary',
    onClick: async () => {
      clear(errorNode);
      if (!state.username.trim() || !state.pin) {
        errorNode.appendChild(inlineError(t('sync.loginMissing')));
        return;
      }
      // Format is refused here, on the screen: sent to the server it would
      // count as a failed attempt and feed the lockout throttle.
      if (!isValidUsername(state.username)) {
        errorNode.appendChild(inlineError(t('sync.errorUsername')));
        return;
      }
      submit.disabled = true;
      // This device may already be the linked owner of this workspace: signing in again
      // after an expiry is a continuation, not a new device.
      const previous = getSession();
      try {
        // A device id minted for this user by an earlier login whose
        // decision was cancelled is presented again, so the server reuses
        // that one device row instead of minting a ghost every attempt.
        const presentedDeviceId = await pendingLoginDeviceId(db, {
          username: state.username.trim(), base: apiBase(),
        }) || await store.getMeta('deviceId', null);
        const response = await api.login({
          protocolVersion: PROTOCOL_VERSION,
          username: state.username.trim(),
          pin: normalizePinDigits(state.pin),
          deviceId: presentedDeviceId || undefined,
          deviceLabel: state.label.trim() || t('sync.deviceLabelDefault'),
        });
        if (response.device && response.device.id
          && response.device.id !== presentedDeviceId) {
          // Only the minted id is remembered (no token, no link): see
          // rememberPendingLoginDevice. The session itself still waits
          // for the decision below.
          await rememberPendingLoginDevice(db, {
            username: state.username.trim(), base: apiBase(), deviceId: response.device.id,
          });
        }
        // The accepted login stays in memory until the landing is decided.
        // Persisting it here would link whatever book this device already
        // holds to the workspace behind the decision screen: cancelling the
        // wipe, reloading, or the sync interval firing would merge the two
        // books silently. afterLogin commits it only once it is safe.
        const pending = pendingSessionFromLogin(response);
        // A PIN the owner reset must be replaced before anything else happens.
        // A forced PIN change on the device that already holds this workspace is still a
        // continuation: after the new PIN is saved it must not be treated as a new device.
        const continuation = Boolean(previous && previous.workspaceId && previous.deviceId
          && previous.workspaceId === response.workspaceId && previous.deviceId === response.device.id);
        if (response.user && response.user.mustChangePin) {
          overlay.close();
          openChangePin({
            db,
            store,
            token: response.token,
            currentPin: normalizePinDigits(state.pin),
            onChanged: async (changed) => {
              // The fresh token belongs to the pending login, never written
              // over the previous session still stored on this device.
              if (changed && changed.token) {
                pending.token = changed.token;
                pending.expiresAt = changed.expiresAt;
              }
              await afterLogin({ db, store, engine, onDone, onCancel, continuation, pending });
            },
          });
          return;
        }
        await afterLogin({
          db, store, engine, onDone, onCancel, overlay, continuation, pending,
          onNotReady: () => { submit.disabled = false; },
        });
      } catch (error) {
        submit.disabled = false;
        errorNode.appendChild(inlineError(describeError(error)));
      }
    },
  });
  overlay.setFooter([button({ label: t('common.cancel'), tone: 'ghost', onClick: () => { overlay.close(); if (onCancel) onCancel(); } }), submit]);
  return overlay;
}

/**
 * What happens once a device holds a valid session: either it is a new device and pulls, or
 * it holds real data and the owner is warned before anything is cleared.
 */
async function afterLogin({ db, store, engine, onDone, onCancel, overlay, continuation, pending, onNotReady }) {
  // Settings edited before linking are data too: an otherwise-empty device
  // carrying them must go through the backup/wipe decision, never pull over
  // them and then push them over the workspace settings.
  const editedSettings = continuation ? false : await store.hasEditedSettings();
  const empty = continuation ? false : (await store.isEmpty()) && !editedSettings;
  const pristine = continuation || empty ? false : await store.isPristineDefaults();
  const landing = loginLanding({ continuation, empty, pristine });
  if (landing === 'not-empty') {
    // Nothing is committed: the pending login lives only in this screen.
    // Cancelling (or reloading) leaves the device exactly as it was —
    // unlinked, or still on its previous link — with its book unmerged.
    if (onNotReady) onNotReady();
    showNotEmptyDevice({ db, store, engine, onDone, onCancel, overlay, pending });
    return 'not-empty';
  }
  // Pristine-default clearing and the session commit are one transaction:
  // a reload between them cannot strand a cleared-but-unlinked device.
  // The landing itself is re-proved inside that transaction: a book
  // another tab wrote after the reading above turns this into the
  // not-empty decision, never a pull over (or clearing of) its data.
  try {
    await commitPendingLogin(db, pending, {
      guardInTx: continuation ? undefined : (tx) => store.assertLoginLandingInTx(tx, pristine ? 'pristine' : 'empty'),
      insideTx: pristine ? (tx) => store.clearPristineDefaultsInTx(tx) : undefined,
    });
  } catch (error) {
    if (error && error.code === 'sync.loginBookChanged') {
      if (onNotReady) onNotReady();
      showNotEmptyDevice({ db, store, engine, onDone, onCancel, overlay, pending });
      return 'not-empty';
    }
    throw error;
  }
  if (pristine) store.invalidate();
  if (landing === 'continued') {
    // The server has already confirmed this device, workspace and user. Keep the book and
    // the queue exactly where they are and go straight back to syncing.
    if (overlay) overlay.close();
    if (engine) {
      engine.start();
      await engine.syncNow({ reason: 'login' });
      await engine.publish();
    }
    location.reload();
    return 'continued';
  }
  if (overlay) overlay.close();
  await runInitialPull({ db, store, engine, onDone, onCancel });
  return 'pulled';
}

/**
 * The owner reset this PIN, so the device must set a new one before it can work. There is no
 * cancel: the old PIN is already dead as far as the owner is concerned, and the server clears
 * the flag in the same write that stores the new hash.
 */
export function openChangePin({ db, store, token, currentPin, onChanged }) {
  const overlay = createOverlay({ title: t('sync.changePinTitle'), subtitle: t('sync.changePinHint') });
  const state = { next: '', confirm: '' };
  const errorNode = el('div', {});
  overlay.body.appendChild(field({
    label: t('sync.newPin'),
    control: passwordInput({ value: '', onInput: (value) => { state.next = value; } }),
    hint: t('sync.pinHint'),
  }));
  overlay.body.appendChild(field({
    label: t('sync.confirmPin'),
    control: passwordInput({ value: '', onInput: (value) => { state.confirm = value; } }),
  }));
  overlay.body.appendChild(errorNode);
  const submit = button({
    label: t('sync.changePinSave'),
    tone: 'primary',
    onClick: async () => {
      clear(errorNode);
      if (!state.next) {
        errorNode.appendChild(inlineError(t('sync.pinMissing')));
        return;
      }
      if (normalizePinDigits(state.next) !== normalizePinDigits(state.confirm)) {
        errorNode.appendChild(inlineError(t('sync.pinMismatch')));
        return;
      }
      submit.disabled = true;
      try {
        const changed = await api.changePin({ currentPin: normalizePinDigits(currentPin || ''), newPin: normalizePinDigits(state.next) }, token);
        // The server returns a fresh access token for the new PIN. It goes to
        // the caller (the pending login), not into the stored session: this
        // device may still be holding a previous link and a book that has
        // not been decided on yet.
        overlay.close();
        toast(t('sync.changePinDone'), { tone: 'success' });
        if (onChanged) await onChanged(changed);
      } catch (error) {
        submit.disabled = false;
        errorNode.appendChild(inlineError(describeError(error)));
      }
    },
  });
  overlay.setFooter([submit]);
  return overlay;
}

function showNotEmptyDevice({ db, store, engine, onDone, onCancel, overlay, pending }) {
  // The forced-PIN-change path arrives here with the login overlay already
  // closed (the change-PIN screen replaced it): no overlay is not a crash.
  if (overlay) overlay.close();
  const panel = createOverlay({ title: t('sync.notEmptyTitle'), subtitle: t('sync.notEmptyHint') });
  panel.body.appendChild(el('p', { class: 'muted' }, t('sync.notEmptyBackup')));
  // The wipe destroys whatever never reached the server too, so the
  // pending/rejected counts are named on the screen itself, and the
  // clear button stays locked until a backup file was actually
  // exported from this panel — a backup is mandatory, not advice.
  const queueLine = el('p', { class: 'inline-error' });
  panel.body.appendChild(queueLine);
  let backupDone = false;
  let backupFingerprint = null;
  let clearButton = null;
  const refreshClear = () => { if (clearButton) clearButton.disabled = !backupDone; };
  (async () => {
    try {
      const [pending, rejected, verify] = await Promise.all([
        pendingCount(db), rejectedCount(db), listDiscardVerify(db),
      ]);
      queueLine.textContent = t('sync.notEmptyPending', {
        pending: digits(pending), rejected: digits(rejected), verify: digits(verify.length),
      });
    } catch {
      queueLine.textContent = t('sync.notEmptyQueueUnknown');
    }
  })();
  const confirmInput = textInput({ value: '', placeholder: t('sync.notEmptyWord') });
  panel.body.appendChild(field({ label: t('sync.typeToConfirm'), control: confirmInput }));
  panel.setFooter([
    button({
      label: t('common.cancel'),
      tone: 'ghost',
      // Cancelling discards the pending login with the screen: no session
      // was ever persisted, so this device stays unlinked (or on its
      // previous link) and its book is never merged into the workspace.
      onClick: () => {
        panel.close();
        toast(t('sync.notEmptyCancelled'), { tone: 'warning' });
        if (onCancel) onCancel();
      },
    }),
    button({
      label: t('sync.notEmptyBackupButton'),
      tone: 'ghost',
      onClick: async () => {
        const exported = await exportBackupNow(db).catch(() => null);
        if (exported) {
          backupDone = true;
          backupFingerprint = exported.fingerprint;
          refreshClear();
          toast(t('sync.backupDone', { file: exported.name }), { tone: 'success' });
        } else {
          toast(t('sync.notEmptyBackupFailed'), { tone: 'error' });
        }
      },
    }),
    (clearButton = button({
      label: t('sync.notEmptyClearButton'),
      tone: 'danger',
      onClick: async () => {
        if (!backupDone) {
          toast(t('sync.notEmptyBackupFirst'), { tone: 'error' });
          return;
        }
        if (String(confirmInput.value || '').trim() !== t('sync.notEmptyWord')) {
          toast(t('sync.typeMismatch'), { tone: 'error' });
          return;
        }
        // The wipe and the session commit are ONE transaction: only with
        // the device wiped does the pending login become the session, and
        // a reload can never find one half without the other — then the
        // workspace book pulls onto the empty device.
        try {
          await commitPendingLogin(db, pending, {
            wipeLocalBook: true,
            guardInTx: (tx) => assertBookFingerprintInTx(tx, backupFingerprint),
          });
        } catch (error) {
          if (error && error.code === 'sync.loginBookChanged') {
            backupDone = false;
            backupFingerprint = null;
            refreshClear();
            toast(t('sync.loginBookChanged'), { tone: 'error', duration: 8000 });
            return;
          }
          throw error;
        }
        store.invalidate();
        panel.close();
        await runInitialPull({ db, store, engine, onDone, onCancel });
      },
    })),
  ]);
  refreshClear();
}

export async function runInitialPull({ db, store, engine, onDone, onCancel }) {
  const panel = openPullPanel({ title: t('sync.pullTitle'), subtitle: t('sync.pullSubtitle') });
  try {
    const outcome = await engine.initialPull({
      reset: true,
      onProgress: (progress) => panel.update(progress),
    });
    panel.close();
    if (engine) {
      engine.start();
      await engine.publish();
    }
    // Success only for a completed pull (3.3.27): a blocked/incomplete
    // initial pull warns; the rejected row stays visible after reload.
    // Rejected rows are named at linking time, never left to surface days
    // later as a surprise count.
    const rejected = await rejectedCount(db).catch(() => 0);
    if (rejected > 0) {
      toast(t('sync.pullRejected', { count: digits(rejected) }), { tone: 'warning', duration: 10000 });
    } else {
      const notice = pullOutcomeToast(outcome);
      toast(t(notice.key), { tone: notice.tone });
    }
    location.reload();
  } catch (error) {
    panel.close();
    showFlowError(error, () => runInitialPull({ db, store, engine, onDone, onCancel }), onCancel);
  }
}

/* --------------------------------------------------------------- lock */

export async function needsQuickUnlock(db) {
  const stored = await readQuickUnlock(db);
  return Boolean(stored && stored.enabled);
}

/** The local lock screen. Unlocking is local only: it never needs the network. */
export function openLockScreen({ db, onUnlock }) {
  const overlay = createOverlay({ title: t('sync.lockTitle'), subtitle: t('sync.lockHint') });
  const state = { pin: '', attempts: 0, lockedUntil: 0, loaded: false };
  const errorNode = el('div', {});
  let countdown = null;
  const showError = (message) => {
    clear(errorNode);
    if (message) errorNode.appendChild(inlineError(message));
  };
  const waitSeconds = () => Math.max(0, Math.ceil((state.lockedUntil - Date.now()) / 1000));
  const paintWait = () => {
    if (waitSeconds() > 0) {
      showError(t('sync.lockWait', { seconds: digits(waitSeconds()) }));
      if (!countdown) {
        countdown = setInterval(() => {
          if (waitSeconds() > 0) showError(t('sync.lockWait', { seconds: digits(waitSeconds()) }));
          else {
            clearInterval(countdown);
            countdown = null;
            showError('');
          }
        }, 500);
      }
      return true;
    }
    return false;
  };
  const submit = async () => {
    if (!state.loaded) return;
    if (paintWait()) return;
    const ok = await verifyQuickUnlock(db, state.pin);
    if (!ok) {
      const next = nextQuickUnlockLock(state.attempts + 1);
      state.attempts = next.attempts;
      state.lockedUntil = next.lockedUntil;
      // Persist BEFORE showing the error: a reload from here keeps the count.
      await writeQuickUnlockAttempts(db, next).catch(() => {});
      if (!paintWait()) showError(t('sync.wrongPin'));
      return;
    }
    if (countdown) clearInterval(countdown);
    await clearQuickUnlockAttempts(db).catch(() => {});
    overlay.close();
    if (onUnlock) onUnlock();
  };
  const input = passwordInput({
    value: '',
    onInput: (value) => { state.pin = value; },
    onEnter: () => { submit(); },
  });
  overlay.body.appendChild(field({ label: t('sync.lockPin'), control: input }));
  overlay.body.appendChild(errorNode);
  const submitButton = button({
    label: t('sync.unlock'),
    tone: 'primary',
    onClick: submit,
  });
  submitButton.disabled = true;
  overlay.setFooter([submitButton]);
  // Restore the persisted throttle: reload does not reset it (F-23).
  readQuickUnlockAttempts(db).then((saved) => {
    state.attempts = saved.attempts;
    state.lockedUntil = saved.lockedUntil;
    state.loaded = true;
    submitButton.disabled = false;
    paintWait();
  }).catch(() => {
    state.loaded = true;
    submitButton.disabled = false;
  });
  setTimeout(() => input.focus(), 60);
  return overlay;
}

/* ------------------------------------------------------------ blocked */

export function showBlockedScreen({ kind, details, onRestoreSource, onSignIn, onClose }) {
  // Each block kind gets its own words and its own way out. Only a genuine
  // workspace mismatch may offer the restore-source action: a protocol block
  // needs an app update and a logo block needs a smaller logo, and neither is
  // fixed by re-uploading this device over the server.
  const titles = {
    revoked: 'sync.blockedRevokedTitle',
    protocol: 'sync.blockedProtocolTitle',
    logo: 'sync.blockedLogoTitle',
    'workspace-mismatch': 'sync.blockedMismatchTitle',
  };
  const hints = {
    revoked: 'sync.blockedRevokedHint',
    protocol: 'sync.blockedProtocolHint',
    logo: 'sync.blockedLogoHint',
    'workspace-mismatch': 'sync.blockedMismatchHint',
  };
  const overlay = createOverlay({
    title: t(titles[kind] || titles['workspace-mismatch']),
    subtitle: t(hints[kind] || hints['workspace-mismatch']),
  });
  if (kind === 'protocol' || kind === 'logo') {
    overlay.body.appendChild(el('p', { class: 'muted' }, t('sync.blockedDataSafe')));
    overlay.setFooter([
      button({ label: t('sync.blockedStay'), tone: 'ghost', onClick: () => { overlay.close(); if (onClose) onClose(); } }),
      kind === 'protocol'
        ? button({
          label: t('sync.blockedProtocolAction'),
          tone: 'primary',
          onClick: () => location.reload(),
        })
        : button({
          label: t('sync.blockedLogoAction'),
          tone: 'primary',
          onClick: () => {
            overlay.close();
            if (onClose) onClose();
            navigate('consolidated', 'settings');
          },
        }),
    ]);
    return overlay;
  }
  if (kind === 'workspace-mismatch') {
    overlay.body.appendChild(el('p', { class: 'muted' }, t('sync.blockedMismatchServer', { id: String((details && details.serverWorkspaceId) || '') })));
    const confirmInput = textInput({ value: '', placeholder: t('sync.restoreWord') });
    overlay.body.appendChild(field({ label: t('sync.typeToConfirm'), control: confirmInput }));
    overlay.setFooter([
      button({ label: t('sync.blockedStay'), tone: 'ghost', onClick: () => { overlay.close(); if (onClose) onClose(); } }),
      button({
        label: t('sync.restoreSource'),
        tone: 'danger',
        onClick: async () => {
          if (String(confirmInput.value || '').trim() !== t('sync.restoreWord')) {
            toast(t('sync.typeMismatch'), { tone: 'error' });
            return;
          }
          overlay.close();
          if (onRestoreSource) await onRestoreSource();
        },
      }),
    ]);
    return overlay;
  }
  overlay.body.appendChild(el('p', { class: 'muted' }, t('sync.blockedRevokedData')));
  overlay.setFooter([
    button({ label: t('sync.blockedStay'), tone: 'ghost', onClick: () => { overlay.close(); if (onClose) onClose(); } }),
    button({
      label: t('status.openSync'),
      tone: 'ghost',
      onClick: () => {
        overlay.close();
        if (onClose) onClose();
        navigate('consolidated', 'sync');
      },
    }),
    button({
      label: t('sync.login'),
      tone: 'primary',
      onClick: () => {
        overlay.close();
        if (onSignIn) onSignIn();
      },
    }),
  ]);
  return overlay;
}

export function needsLogin() {
  const session = getSession();
  return Boolean(session && session.workspaceId && (!session.token || (session.expiresAt && Date.parse(session.expiresAt) <= Date.now())));
}

export function buildLoginPlaceholder() {
  return el('div', { class: 'stack' });
}

export { hashPin as derivePin };
