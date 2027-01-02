// Sync centre: the screen behind the launcher gear → «المزامنة».
//
// It is the only place that links or unlinks a device. Everything it shows comes from
// the live session and the live engine state, never from a cached copy, so a device
// that lost its token or was revoked says so here instead of pretending to be synced.

import { el, clear, card, field, textInput, button, listRow, pageHeader, emptyState, inlineError } from '../components.js';
import { t } from '../../i18n/ar.js';
import { navigate } from '../../router.js';
import { requestStatsSnapshot } from '../../sync/api.js';
import { downloadText, buildBackupFile, backupFileName } from '../../backup.js';
import { SYNCED_STORES, SCHEMA_VERSION } from '../../db.js';
import { today, date as fmtDate } from '../format.js';
import * as api from '../../sync/api.js';
import { ensureFreshAccess } from '../../sync/ensure-access.js';
import { apiBase, validateBase, setApiBase } from '../../config/backend.js';
import { getSession, clearSession } from '../../auth/session.js';
import { openSetupFlow, openDeviceLogin, openPairIssue, openPairRedeem } from './login.js';
import { toast } from '../toast.js';
import { dateTime, digits } from '../format.js';
import { pendingCount, rejectedCount, listDiscardVerify, DISCARD_VERIFY_META_KEY } from '../../sync/outbox.js';
import { pullOutcomeToast } from '../../sync/engine.js';
import { confirmSheet, setUnsaved } from '../sheet.js';

function stateLabel(status) {
  if (!status) return t('status.local');
  if (status.rejectedChanges > 0 && status.state !== 'locked') return t('status.rejected', { count: digits(status.rejectedChanges) });
  if (status.pendingChanges > 0 && status.state !== 'locked') return t('status.pending', { count: digits(status.pendingChanges) });
  return t(`status.${status.state}`);
}

export async function render(ctx) {
  const { container, app, store, mode } = ctx;
  container.appendChild(pageHeader({ title: t('sync.title'), subtitle: t('sync.subtitle') }));

  if (mode === 'demo') {
    container.appendChild(emptyState({ title: t('sync.demoTitle'), hint: t('sync.demoHint') }));
    return;
  }

  const session = getSession();
  const linked = Boolean(session && session.workspaceId);
  const status = app.statusStore ? app.statusStore.get() : null;

  if (!linked) {
    container.appendChild(card({
      title: t('sync.pairEnter'), subtitle: t('sync.pairEnterHint'),
      children: button({ label: t('sync.pairEnter'), tone: 'primary', onClick: () => openPairRedeem(store) }),
    }));
    container.appendChild(card({
      title: t('sync.localTitle'),
      subtitle: t('sync.localHint'),
      children: el('div', { class: 'stack' },
        el('p', { class: 'muted' }, t('sync.localSteps'))),
    }));
    const addressCard = el('div', { class: 'stack' });
    const addressState = { base: apiBase(), savedBase: apiBase() };
    const input = textInput({
      value: addressState.base,
      placeholder: 'https://nomo.example.workers.dev',
      dir: 'ltr',
      onInput: (value) => {
        addressState.base = value;
        // A typed-but-unsaved server address is a page draft like the
        // settings cards: leaving used to drop it without a word.
        setUnsaved(value.trim() !== String(addressState.savedBase || '').trim(), 'sync:server');
      },
    });
    const note = el('div', {});
    addressCard.appendChild(field({ label: t('sync.serverLabel'), control: input, hint: t('sync.serverHint') }));
    addressCard.appendChild(el('div', { class: 'row-actions' },
      button({
        label: t('sync.serverSave'),
        tone: 'ghost',
        onClick: async () => {
          clear(note);
          const result = await persistAddress(store, addressState.base);
          if (result.ok) {
            // Show the normalized address that was actually saved, so a
            // trailing slash in the field never looks like a saved error.
            addressState.base = result.value;
            addressState.savedBase = result.value;
            setUnsaved(false, 'sync:server');
            input.value = result.value;
            toast(t('sync.serverSaved'), { tone: 'success' });
          }
          else note.appendChild(inlineError(t('sync.serverInvalid')));
        },
      }),
      button({
        label: t('sync.check'),
        tone: 'ghost',
        onClick: async () => {
          clear(note);
          const valid = validateBase(addressState.base);
          if (!valid.ok) {
            note.appendChild(inlineError(t('sync.serverInvalid')));
            return;
          }
          note.appendChild(el('p', { class: 'muted' }, t('sync.checking')));
          try {
            addressState.base = valid.value;
            input.value = valid.value;
            setApiBase(valid.value);
            const result = await api.health();
            clear(note);
            note.appendChild(el('p', { class: 'muted' }, t('sync.checkOk', { version: result.version || '' })));
          } catch {
            clear(note);
            note.appendChild(inlineError(t('sync.checkFailed')));
          }
        },
      })));
    addressCard.appendChild(note);
    container.appendChild(card({ title: t('sync.serverCard'), children: addressCard }));

    const actions = el('div', { class: 'stack' });
    actions.appendChild(el('button', {
      type: 'button',
      class: 'list-row',
      onClick: async () => {
        const result = await persistAddress(store, addressState.base);
        if (!result.ok) {
          toast(t('sync.serverInvalid'), { tone: 'error' });
          return;
        }
        addressState.savedBase = result.value;
        setUnsaved(false, 'sync:server');
        openSetupFlow({ db: store.db, store, engine: app.engine, session, onDone: () => ctx.rerender() });
      },
    },
    el('span', { class: 'list-row__main' },
      el('span', { class: 'list-row__title' }, t('sync.firstDevice')),
      el('span', { class: 'list-row__subtitle' }, t('sync.firstDeviceHint')))));
    actions.appendChild(el('button', {
      type: 'button',
      class: 'list-row',
      onClick: async () => {
        const result = await persistAddress(store, addressState.base);
        if (!result.ok) {
          toast(t('sync.serverInvalid'), { tone: 'error' });
          return;
        }
        addressState.savedBase = result.value;
        setUnsaved(false, 'sync:server');
        openDeviceLogin({ db: store.db, store, engine: app.engine, onDone: () => ctx.rerender() });
      },
    },
    el('span', { class: 'list-row__main' },
      el('span', { class: 'list-row__title' }, t('sync.additionalDevice')),
      el('span', { class: 'list-row__subtitle' }, t('sync.additionalDeviceHint')))));
    container.appendChild(card({ title: t('sync.linkCard'), children: actions }));
    return;
  }

  /* ------------------------------------------------------------- linked */

  // An unreadable queue must not crash the sync screen (it is the screen
  // that explains the problem): counts read as unknown, unlink stays shut.
  let pending = null;
  let rejected = null;
  let verifyPending = null;
  try {
    [pending, rejected] = await Promise.all([pendingCount(store.db), rejectedCount(store.db)]);
    verifyPending = (await listDiscardVerify(store.db)).length;
  } catch {
    pending = null;
    rejected = null;
    verifyPending = null;
  }
  const queueUnknown = pending === null;
  const owner = session.role === 'owner';
  const revoked = status?.message === 'device-revoked';
  const rows = el('div', { class: 'stack' });
  rows.appendChild(listRow({ title: t('sync.stateLabel'), subtitle: stateLabel(status) }));
  rows.appendChild(listRow({ title: t('sync.lastSync'), subtitle: status && status.lastSyncAt ? dateTime(status.lastSyncAt) : t('sync.never') }));
  rows.appendChild(listRow({
    title: t('sync.pendingLabel'),
    subtitle: queueUnknown ? t('sync.queueUnknown') : digits(pending + rejected + verifyPending),
  }));
  if (status && status.message) rows.appendChild(listRow({ title: t('sync.lastError'), subtitle: t(`sync.errors.${status.message}`) === `sync.errors.${status.message}` ? String(status.message) : t(`sync.errors.${status.message}`) }));
  container.appendChild(card({ title: t('sync.stateCard'), children: rows }));

  const deviceRows = el('div', { class: 'stack' });
  deviceRows.appendChild(listRow({ title: t('sync.deviceCode'), subtitle: session.deviceCode || 'A' }));
  deviceRows.appendChild(listRow({ title: t('sync.deviceLabel'), subtitle: session.deviceLabel || t('sync.deviceLabelDefault') }));
  deviceRows.appendChild(listRow({ title: t('sync.userLabel'), subtitle: session.displayName || '' }));
  deviceRows.appendChild(listRow({ title: t('sync.serverLabel'), subtitle: apiBase() || t('sync.serverMissing') }));
  deviceRows.appendChild(listRow({ title: t('sync.tokenLabel'), subtitle: session.expiresAt ? dateTime(session.expiresAt) : t('sync.tokenMissing') }));
  container.appendChild(card({ title: t('sync.deviceCard'), children: deviceRows }));

  const actionRows = el('div', { class: 'stack' });
  // Pairing works against whatever server this device is actually linked
  // to: a configured apiBase (custom domain included) must not hide the
  // button. Only a missing address hides it — there is nowhere to issue
  // the code from.
  // An expired access token must not hide this button: the device renews
  // silently, so renew first and hand the pair sheet the fresh session.
  if (session.role === 'owner' && session.token && apiBase()) {
    actionRows.appendChild(listRow({ title: t('sync.pairNew'), subtitle: t('sync.pairShowHint'), onClick: async () => {
      let fresh = session;
      try { fresh = await ensureFreshAccess(store.db); } catch { /* the sheet shows the honest error */ }
      openPairIssue(fresh);
    } }));
  }
  actionRows.appendChild(listRow({ title: t('sync.now'), subtitle: t('sync.nowHint'), onClick: async () => { await app.syncNow(); ctx.rerender(); } }));
  actionRows.appendChild(listRow({
    title: t('sync.fullRepull'),
    subtitle: t('sync.fullRepullHint'),
    onClick: () => confirmSheet({
      title: t('sync.fullRepull'),
      message: t('sync.fullRepullConfirm'),
      confirmLabel: t('sync.fullRepullGo'),
      onConfirm: async () => {
        try {
          const outcome = await app.fullRepull();
          // Success only for a completed pull: a conversion-locked or
          // incomplete one warns instead of claiming «تم سحب البيانات».
          const notice = pullOutcomeToast(outcome);
          toast(t(notice.key), { tone: notice.tone });
        } catch (error) {
          const code = error && error.code;
          const known = code ? t(`sync.errors.${code}`) : '';
          toast(known && known !== `sync.errors.${code}` ? known : t('sync.errorUnknown'), { tone: 'error' });
        }
        ctx.rerender();
      },
    }),
  }));
  if (revoked) {
    actionRows.appendChild(el('p', { class: 'muted' }, t('sync.reconnectRevoked')));
    // A revoked device's pending queue is not a life sentence: export the
    // local book, drop the queue (records stay), or unlink below — the
    // owner unrevoking from the devices screen is the way back to sync.
    actionRows.appendChild(listRow({
      title: t('sync.revokedExport'),
      onClick: async () => {
        try {
          const data = await store.db.readSnapshot(SYNCED_STORES);
          const file = buildBackupFile({ data, createdAt: new Date().toISOString(), schemaVersion: SCHEMA_VERSION });
          const name = backupFileName(today(), 'manual');
          downloadText(name, JSON.stringify(file));
          toast(t('sync.backupDone', { file: name }), { tone: 'success' });
        } catch {
          toast(t('sync.notEmptyBackupFailed'), { tone: 'error' });
        }
      },
    }));
    actionRows.appendChild(listRow({
      title: t('sync.revokedClearQueue'),
      onClick: () => confirmSheet({
        title: t('sync.revokedClearQueue'),
        message: t('sync.revokedClearQueueConfirm', {
          count: digits(queueUnknown ? 0 : pending + rejected + verifyPending),
        }),
        confirmLabel: t('sync.revokedClearQueue'),
        tone: 'danger',
        onConfirm: async () => {
          await store.db.tx(['outbox', 'meta'], 'readwrite', async (tx) => {
            await tx.clear('outbox');
            await tx.put('meta', { key: DISCARD_VERIFY_META_KEY, value: [] });
          });
          toast(t('sync.revokedQueueCleared'), { tone: 'success' });
          ctx.rerender();
        },
      }),
    }));
  } else if (app.needsLogin && app.needsLogin()) {
    actionRows.appendChild(listRow({ title: t('sync.reconnect'), subtitle: t('sync.reconnectHint'), onClick: () => app.openLogin('expired') }));
  }
  container.appendChild(card({ title: t('sync.actionsCard'), children: actionRows }));

  const adminRows = el('div', { class: 'stack' });
  if (owner) adminRows.appendChild(listRow({ title: t('sync.devicesTitle'), subtitle: t('sync.devicesSubtitle'), onClick: () => navigate('consolidated', 'devices') }));
  if (owner) adminRows.appendChild(listRow({ title: t('nav.conflicts'), subtitle: t('sync.conflictsSubtitle'), onClick: () => navigate('consolidated', 'conflicts') }));
  if (rejected > 0 || verifyPending > 0) {
    // Verification markers alone must not read «0 rejected»: the row exists
    // because something still needs the member's eye, so it says what.
    const subtitle = rejected > 0 && verifyPending > 0
      ? t('sync.rejectedMixedCount', { rejected: digits(rejected), verify: digits(verifyPending) })
      : verifyPending > 0
        ? t('sync.rejectedVerifyCount', { count: digits(verifyPending) })
        : t('sync.rejectedCount', { count: digits(rejected) });
    adminRows.appendChild(listRow({ title: t('sync.rejectedTitle'), subtitle, onClick: () => navigate('consolidated', 'conflicts', 'rejected') }));
  }
  // The owner's own copy of what the server holds, and a nudge once a week.
  const lastServerExport = owner ? await store.getMeta('lastServerExportAt', null) : null;
  const daysSinceExport = lastServerExport ? Math.floor((Date.now() - Date.parse(lastServerExport)) / 86400000) : null;
  const dueExport = daysSinceExport === null || daysSinceExport >= 7;
  if (owner) adminRows.appendChild(listRow({
    title: t('sync.serverExport'),
    subtitle: daysSinceExport === null
      ? t('sync.serverExportNever')
      : dueExport
        ? t('sync.serverExportDue', { days: digits(String(daysSinceExport)) })
        : t('sync.serverExportLast', { date: fmtDate(String(lastServerExport).slice(0, 10)) }),
    onClick: () => exportServerCopy(ctx),
  }));
  const stats = requestStatsSnapshot();
  const estimate = requestEstimate();
  adminRows.appendChild(listRow({
    title: t('sync.requestCount'),
    subtitle: t('sync.requestCountHint', {
      count: digits(String(stats.count)),
      pulls: digits(String(stats.byPath['/sync/pull'] || 0)),
      pushes: digits(String(stats.byPath['/sync/push'] || 0)),
      daily: digits(String(estimate.daily)),
      limit: digits(String(estimate.limit)),
      percent: digits(String(estimate.percent)),
    }),
  }));
  container.appendChild(card({ title: t('sync.adminCard'), children: adminRows }));

  const danger = el('div', { class: 'stack' });
  danger.appendChild(el('p', { class: 'muted' }, t('sync.unlinkHint')));
  danger.appendChild(el('div', { class: 'row-actions' },
    button({
      label: t('sync.unlink'),
      tone: 'danger',
      onClick: async () => {
        // Re-read the queue at click time: the render-time counts go stale
        // when another tab (or a late save) queues changes behind this screen.
        let freshPending = pending;
        let freshRejected = rejected;
        let freshVerify = verifyPending;
        try {
          [freshPending, freshRejected] = await Promise.all([pendingCount(store.db), rejectedCount(store.db)]);
          freshVerify = (await listDiscardVerify(store.db)).length;
        } catch {
          freshPending = null;
        }
        if ((queueUnknown || freshPending === null) && !revoked) {
          toast(t('sync.queueUnknown'), { tone: 'error' });
          return;
        }
        if (!revoked && (freshPending > 0 || freshRejected > 0 || freshVerify > 0)) {
          toast(t('sync.unlinkBlocked', { count: digits(freshPending + freshRejected + freshVerify) }), { tone: 'error' });
          return;
        }
        confirmSheet({
          title: t('sync.unlink'),
          message: revoked ? t('sync.revokedUnlinkConfirm') : t('sync.unlinkConfirm'),
          confirmLabel: t('sync.unlink'),
          tone: 'danger',
          onConfirm: async () => {
            await app.unlink();
          },
        });
      },
    })));
  container.appendChild(card({ title: t('sync.dangerCard'), children: danger }));
}

async function persistAddress(store, value) {
  const valid = validateBase(value);
  if (!valid.ok) return { ok: false };
  setApiBase(valid.value);
  await store.db.put('meta', { key: 'apiBase', value: valid.value });
  return { ok: true, value: valid.value };
}

export { stateLabel };


/** The owner's copy of what the server holds, named so it is recognisable outside the app. */
async function exportServerCopy(ctx) {
  try {
    const session = getSession();
    if (!session || !session.token) throw new Error('login-required');
    const payload = await api.exportAll((await ensureFreshAccess(ctx.store.db)).token);
    const name = `nomo-server-export-${today()}.json`;
    downloadText(name, JSON.stringify(payload));
    await ctx.store.setMeta('lastServerExportAt', new Date().toISOString());
    toast(t('sync.serverExportSaved', { file: name }), { tone: 'success' });
  } catch (error) {
    toast(t('sync.serverExportFailed'), { tone: 'error' });
  }
  ctx.rerender();
}

/** Pulls every 2 minutes per visible device, plus one push per save. 4 devices, 8h a day. */
function requestEstimate() {
  const devices = 4;
  const hours = 8;
  const pulls = devices * hours * 30;
  const pushes = devices * 50;
  const daily = pulls + pushes;
  const limit = 100000;
  return { daily, limit, percent: Math.max(1, Math.round((daily / limit) * 100)) };
}
