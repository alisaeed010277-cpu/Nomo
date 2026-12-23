// Auth screens: the first-device setup, the login of an additional device, the local
// quick-unlock lock screen, the initial-pull progress and the blocking screens.
//
// Everything here is a full-screen overlay on purpose: while a device is linking, or
// while its token needs renewing, no business write may happen behind the dialog.

import { el, clear, field, textInput, button, progressBar, inlineError } from '../components.js';
import { t } from '../../i18n/ar.js';
import * as api from '../../sync/api.js';
import { validateBase, setApiBase, apiBase, pairingBase, PROTOCOL_VERSION } from '../../config/backend.js';
import { saveSession, getSession, readQuickUnlock, verifyQuickUnlock, derivePinHash } from '../../auth/session.js';
import { toast } from '../toast.js';
import { openBackupDatabase, saveSnapshot, buildBackupFile, downloadText, backupFileName } from '../../backup.js';
import { SYNCED_STORES, SCHEMA_VERSION } from '../../db.js';
import { seedDevice } from '../../sync/seed.js';
import { today } from '../format.js';
import { navigate } from '../../router.js';

export const MILESTONE = 2;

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

function passwordInput({ value, onInput, id }) {
  return textInput({ value, type: 'password', onInput, id });
}

/** Exported for the settings view, which sets the same local PIN. */
export async function hashPin(pin, saltHex, iterations) {
  return derivePinHash(pin, saltHex, iterations);
}

/* ------------------------------------------------------------------ guard */

async function localBusinessEmpty(store) {
  return store.isEmpty();
}

async function clearLocalBusinessData(db) {
  await db.tx([...SYNCED_STORES, 'outbox', 'recordSync', 'meta'], 'readwrite', async (tx) => {
    for (const storeName of SYNCED_STORES) await tx.clear(storeName);
    await tx.clear('outbox');
    await tx.clear('recordSync');
    await tx.put('meta', { key: 'syncCursor', value: 0 });
    await tx.put('meta', { key: 'hasSyncedBefore', value: false });
  });
}

async function exportBackupNow(db) {
  const data = await db.readSnapshot(SYNCED_STORES);
  const file = buildBackupFile({ data, createdAt: new Date().toISOString(), schemaVersion: SCHEMA_VERSION });
  const name = backupFileName(today(), 'manual');
  downloadText(name, JSON.stringify(file));
  return name;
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

export function openSetupFlow({ db, store, engine, session, onDone }) {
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
      if (state.pin.length < 6) return fail(t('sync.pinTooShort'));
      if (state.pin !== state.pin2) return fail(t('sync.pinMismatch'));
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
          pin: state.pin,
          deviceId: (await store.getMeta('deviceId', null)) || session.deviceId,
          deviceLabel: state.label.trim() || t('sync.deviceLabelDefault'),
        });
        await saveSession(db, {
          userId: response.user.id,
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
        await store.setMeta('deviceCode', response.device.code || 'A');
        await store.setMeta('hasSyncedBefore', false);
        overlay.close();
        const panel = openPullPanel({ title: t('sync.uploadTitle'), subtitle: t('sync.uploadSubtitle') });
        try {
          const result = await seedDevice({
            db,
            store,
            engine,
            session: getSession(),
            onProgress: (progress) => {
              if (progress && progress.phase === 'push') {
                panel.setMessage(t('sync.uploading', { done: String(progress.sent || 0), total: String(progress.total || 0) }));
              } else if (progress && progress.phase === 'enqueue') {
                panel.setMessage(t('sync.uploadPreparing'));
              }
            },
          });
          panel.setMessage(t('sync.verifying'));
          if (!result.verification.ok) {
            panel.close();
            showSeedFailure({ db, store, engine, result, onDone });
            return;
          }
          await store.setMeta('hasSyncedBefore', true);
          panel.close();
          if (engine) {
            engine.start();
            await engine.publish();
          }
          toast(t('sync.seedDone'), { tone: 'success' });
          if (onDone) await onDone();
        } catch (error) {
          panel.close();
          showFlowError(error, () => openSetupFlow({ db, store, engine, session, onDone }));
        }
      } catch (error) {
        start.disabled = false;
        fail(describeError(error));
      }
    },
  });
  overlay.setFooter([button({ label: t('common.cancel'), tone: 'ghost', onClick: () => overlay.close() }), start]);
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
    if (error.code === 'bad-setup-key') return t('sync.errorSetupKey');
    if (error.code === 'already-set-up') return t('sync.errorAlreadySetUp');
    if (error.code === 'invalid-username') return t('sync.errorUsername');
    if (error.code === 'pin-too-short') return t('sync.pinTooShort');
    if (error.code === 'too-many-attempts') return t('sync.errorTooMany');
    if (error.code === 'device-revoked') return t('sync.errorRevoked');
    if (error.code === 'wrong-pin') return t('sync.wrongPin');
    if (error.code === 'pin-unchanged') return t('sync.pinUnchanged');
    if (error.code === 'timeout') return t('sync.errorTimeout');
    if (error.isNetwork) return t('sync.errorNetwork');
    return t('sync.errorServer', { code: error.code });
  }
  return String((error && error.message) || error);
}

function showFlowError(error, retry) {
  const overlay = createOverlay({ title: t('sync.errorTitle') });
  overlay.body.appendChild(el('p', {}, describeError(error)));
  overlay.setFooter([
    button({ label: t('common.cancel'), tone: 'ghost', onClick: () => overlay.close() }),
    button({ label: t('sync.retry'), tone: 'primary', onClick: () => { overlay.close(); retry(); } }),
  ]);
}

function showSeedFailure({ db, store, engine, result, onDone }) {
  const overlay = createOverlay({ title: t('sync.verifyFailedTitle'), subtitle: t('sync.verifyFailedHint') });
  const list = el('ul', { class: 'error-list' });
  for (const row of (result.missing || []).slice(0, 10)) {
    list.appendChild(el('li', {}, t('sync.verifyMissing', { store: storeNameOf(row.store), id: String(row.id).slice(0, 8) })));
  }
  for (const row of (result.revMismatch || []).slice(0, 10)) {
    list.appendChild(el('li', {}, t('sync.verifyRevMismatch', { store: storeNameOf(row.store), id: String(row.id).slice(0, 8), local: String(row.local), server: String(row.server) })));
  }
  if (!list.childNodes.length) {
    const serverTotal = Object.values(result.serverCounts || {}).reduce((sum, value) => sum + value, 0);
    list.appendChild(el('li', {}, t('sync.verifyCounts', { local: String(result.total), server: String(serverTotal) })));
  }
  overlay.body.appendChild(list);
  overlay.body.appendChild(el('p', { class: 'muted' }, t('sync.verifyChecksum', { local: result.localChecksum, server: result.serverChecksum })));
  overlay.setFooter([
    button({ label: t('common.cancel'), tone: 'ghost', onClick: () => overlay.close() }),
    button({
      label: t('sync.retry'),
      tone: 'primary',
      onClick: async () => {
        overlay.close();
        const panel = openPullPanel({ title: t('sync.uploadTitle'), subtitle: t('sync.uploadSubtitle') });
        try {
          const again = await seedDevice({ db, store, engine, session: getSession() });
          panel.close();
          if (again.verification.ok) {
            await store.setMeta('hasSyncedBefore', true);
            if (engine) {
              engine.start();
              await engine.publish();
            }
            toast(t('sync.seedDone'), { tone: 'success' });
            if (onDone) await onDone();
          } else {
            showSeedFailure({ db, store, engine, result: again, onDone });
          }
        } catch (error) {
          panel.close();
          showFlowError(error, () => showSeedFailure({ db, store, engine, result, onDone }));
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

export function openDeviceLogin({ db, store, engine, onDone, reason }) {
  const overlay = createOverlay({
    title: t('sync.loginTitle'),
    subtitle: reason === 'expired' ? t('sync.loginExpiredHint') : t('sync.loginSubtitle'),
  });
  const state = { username: '', pin: '', label: '' };
  const errorNode = el('div', {});
  const usernameInput = textInput({ value: '', dir: 'ltr', onInput: (value) => { state.username = value; } });
  const pinInput = passwordInput({ value: '', onInput: (value) => { state.pin = value; } });
  const labelInput = textInput({ value: '', onInput: (value) => { state.label = value; } });
  overlay.body.appendChild(field({ label: t('sync.username'), control: usernameInput }));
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
      submit.disabled = true;
      // This device may already be the linked owner of this workspace: signing in again
      // after an expiry is a continuation, not a new device.
      const previous = getSession();
      try {
        const response = await api.login({
          protocolVersion: PROTOCOL_VERSION,
          username: state.username.trim(),
          pin: state.pin,
          deviceId: (await store.getMeta('deviceId', null)) || undefined,
          deviceLabel: state.label.trim() || t('sync.deviceLabelDefault'),
        });
        await saveSession(db, {
          userId: response.user.id,
          displayName: response.user.displayName,
          role: response.user.role || 'owner',
          deviceId: response.device.id,
          deviceCode: response.device.code,
          deviceLabel: response.device.label,
          workspaceId: response.workspaceId,
          token: response.token,
          expiresAt: response.expiresAt,
          linkedAt: new Date().toISOString(),
        });
        await store.setMeta('deviceCode', response.device.code);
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
            currentPin: state.pin,
            onChanged: () => afterLogin({ db, store, engine, onDone, continuation }),
          });
          return;
        }
        await afterLogin({ db, store, engine, onDone, overlay, continuation, onNotReady: () => { submit.disabled = false; } });
      } catch (error) {
        submit.disabled = false;
        errorNode.appendChild(inlineError(describeError(error)));
      }
    },
  });
  overlay.setFooter([button({ label: t('common.cancel'), tone: 'ghost', onClick: () => overlay.close() }), submit]);
  return overlay;
}

/**
 * What happens once a device holds a valid session: either it is a new device and pulls, or
 * it holds real data and the owner is warned before anything is cleared.
 */
async function afterLogin({ db, store, engine, onDone, overlay, continuation, onNotReady }) {
  // The server has already confirmed this device, workspace and user. Keep the book and
  // the queue exactly where they are and go straight back to syncing.
  if (continuation) {
    if (overlay) overlay.close();
    if (engine) {
      engine.start();
      await engine.syncNow({ reason: 'login' });
      await engine.publish();
    }
    if (onDone) await onDone();
    return 'continued';
  }
  const empty = await store.isEmpty();
  const pristine = empty ? false : await store.isPristineDefaults();
  if (!empty && !pristine) {
    if (onNotReady) onNotReady();
    showNotEmptyDevice({ db, store, engine, onDone, overlay });
    return 'not-empty';
  }
  if (pristine) await store.clearPristineDefaults();
  if (overlay) overlay.close();
  await runInitialPull({ db, store, engine, onDone });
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
      if (state.next !== state.confirm) {
        errorNode.appendChild(inlineError(t('sync.pinMismatch')));
        return;
      }
      submit.disabled = true;
      try {
        const changed = await api.changePin({ currentPin: currentPin || '', newPin: state.next }, token);
        // The server returns a fresh access token for the new PIN. Without it the device
        // would keep the pre-change token, which is already dead, and bounce straight back
        // to the login screen it just came from.
        if (changed && changed.token) {
          await saveSession(db, { token: changed.token, expiresAt: changed.expiresAt });
        }
        overlay.close();
        toast(t('sync.changePinDone'), { tone: 'success' });
        if (onChanged) await onChanged();
      } catch (error) {
        submit.disabled = false;
        errorNode.appendChild(inlineError(describeError(error)));
      }
    },
  });
  overlay.setFooter([submit]);
  return overlay;
}

function showNotEmptyDevice({ db, store, engine, onDone, overlay }) {
  overlay.close();
  const panel = createOverlay({ title: t('sync.notEmptyTitle'), subtitle: t('sync.notEmptyHint') });
  panel.body.appendChild(el('p', { class: 'muted' }, t('sync.notEmptyBackup')));
  const confirmInput = textInput({ value: '', placeholder: t('sync.notEmptyWord') });
  panel.body.appendChild(field({ label: t('sync.typeToConfirm'), control: confirmInput }));
  panel.setFooter([
    button({ label: t('common.cancel'), tone: 'ghost', onClick: () => panel.close() }),
    button({
      label: t('sync.notEmptyBackupButton'),
      tone: 'ghost',
      onClick: async () => {
        const name = await exportBackupNow(db).catch(() => null);
        if (name) toast(t('sync.backupDone', { file: name }), { tone: 'success' });
      },
    }),
    button({
      label: t('sync.notEmptyClearButton'),
      tone: 'danger',
      onClick: async () => {
        if (String(confirmInput.value || '').trim() !== t('sync.notEmptyWord')) {
          toast(t('sync.typeMismatch'), { tone: 'error' });
          return;
        }
        await clearLocalBusinessData(db);
        store.invalidate();
        panel.close();
        await runInitialPull({ db, store, engine, onDone });
      },
    }),
  ]);
}

export async function runInitialPull({ db, store, engine, onDone }) {
  const panel = openPullPanel({ title: t('sync.pullTitle'), subtitle: t('sync.pullSubtitle') });
  try {
    await engine.initialPull({
      reset: true,
      onProgress: (progress) => panel.update(progress),
    });
    panel.close();
    if (engine) {
      engine.start();
      await engine.publish();
    }
    toast(t('sync.pullDone'), { tone: 'success' });
    if (onDone) await onDone();
  } catch (error) {
    panel.close();
    showFlowError(error, () => runInitialPull({ db, store, engine, onDone }));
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
  const state = { pin: '', attempts: 0, lockedUntil: 0 };
  const errorNode = el('div', {});
  const input = passwordInput({ value: '', onInput: (value) => { state.pin = value; } });
  overlay.body.appendChild(field({ label: t('sync.lockPin'), control: input }));
  overlay.body.appendChild(errorNode);
  const submit = button({
    label: t('sync.unlock'),
    tone: 'primary',
    onClick: async () => {
      if (Date.now() < state.lockedUntil) return;
      const ok = await verifyQuickUnlock(db, state.pin);
      if (!ok) {
        state.attempts += 1;
        // Slow brute force down: a growing pause after every few wrong PINs.
        if (state.attempts % 3 === 0) {
          state.lockedUntil = Date.now() + Math.min(60000, 5000 * (state.attempts / 3));
        }
        clear(errorNode);
        errorNode.appendChild(inlineError(t('sync.wrongPin')));
        return;
      }
      overlay.close();
      if (onUnlock) onUnlock();
    },
  });
  overlay.setFooter([submit]);
  setTimeout(() => input.focus(), 60);
  return overlay;
}

/* ------------------------------------------------------------ blocked */

export function showBlockedScreen({ kind, details, onRestoreSource, onSignIn }) {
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
      button({ label: t('sync.blockedStay'), tone: 'ghost', onClick: () => overlay.close() }),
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
      button({ label: t('sync.blockedStay'), tone: 'ghost', onClick: () => overlay.close() }),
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
