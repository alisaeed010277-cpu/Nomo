// Sync centre: the screen behind the launcher gear → «المزامنة».
//
// It is the only place that links or unlinks a device. Everything it shows comes from
// the live session and the live engine state, never from a cached copy, so a device
// that lost its token or was revoked says so here instead of pretending to be synced.

import { el, clear, card, field, textInput, button, listRow, pageHeader, emptyState, inlineError } from '../components.js';
import { t } from '../../i18n/ar.js';
import { navigate } from '../../router.js';
import { requestStatsSnapshot } from '../../sync/api.js';
import { downloadText } from '../../backup.js';
import { today, date as fmtDate } from '../format.js';
import * as api from '../../sync/api.js';
import { apiBase, validateBase, setApiBase } from '../../config/backend.js';
import { getSession, clearSession, isSignedIn } from '../../auth/session.js';
import { openSetupFlow, openDeviceLogin, openPairIssue, openPairRedeem } from './login.js';
import { toast } from '../toast.js';
import { dateTime, digits } from '../format.js';
import { pendingCount, rejectedCount } from '../../sync/outbox.js';
import { confirmSheet } from '../sheet.js';

function stateLabel(status) {
  if (!status) return t('status.local');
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
    const addressState = { base: apiBase() };
    const input = textInput({
      value: addressState.base,
      placeholder: 'https://nomo.example.workers.dev',
      dir: 'ltr',
      onInput: (value) => {
        addressState.base = value;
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

  const pending = await pendingCount(store.db);
  const rejected = await rejectedCount(store.db);
  const rows = el('div', { class: 'stack' });
  rows.appendChild(listRow({ title: t('sync.stateLabel'), subtitle: stateLabel(status) }));
  rows.appendChild(listRow({ title: t('sync.lastSync'), subtitle: status && status.lastSyncAt ? dateTime(status.lastSyncAt) : t('sync.never') }));
  rows.appendChild(listRow({ title: t('sync.pendingLabel'), subtitle: digits(pending) }));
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
  if (session.role === 'owner' && isSignedIn() && apiBase()) {
    actionRows.appendChild(listRow({ title: t('sync.pairNew'), subtitle: t('sync.pairShowHint'), onClick: () => openPairIssue(session) }));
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
          await app.fullRepull();
          toast(t('sync.pullDone'), { tone: 'success' });
        } catch (error) {
          toast(String((error && error.code) || error), { tone: 'error' });
        }
        ctx.rerender();
      },
    }),
  }));
  if (status?.message === 'device-revoked') {
    actionRows.appendChild(el('p', { class: 'muted' }, t('sync.reconnectRevoked')));
  } else if (app.needsLogin && app.needsLogin()) {
    actionRows.appendChild(listRow({ title: t('sync.reconnect'), subtitle: t('sync.reconnectHint'), onClick: () => app.openLogin('expired') }));
  }
  container.appendChild(card({ title: t('sync.actionsCard'), children: actionRows }));

  const adminRows = el('div', { class: 'stack' });
  adminRows.appendChild(listRow({ title: t('sync.devicesTitle'), subtitle: t('sync.devicesSubtitle'), onClick: () => navigate('consolidated', 'devices') }));
  adminRows.appendChild(listRow({ title: t('nav.conflicts'), subtitle: t('sync.conflictsSubtitle'), onClick: () => navigate('consolidated', 'conflicts') }));
  if (rejected > 0) adminRows.appendChild(listRow({ title: t('sync.rejectedTitle'), subtitle: t('sync.rejectedCount', { count: digits(rejected) }), onClick: () => navigate('consolidated', 'conflicts', 'rejected') }));
  // The owner's own copy of what the server holds, and a nudge once a week.
  const lastServerExport = await store.getMeta('lastServerExportAt', null);
  const daysSinceExport = lastServerExport ? Math.floor((Date.now() - Date.parse(lastServerExport)) / 86400000) : null;
  const dueExport = daysSinceExport === null || daysSinceExport >= 7;
  adminRows.appendChild(listRow({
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
      onClick: () => {
        if (pending > 0) {
          toast(t('sync.unlinkBlocked', { count: digits(pending) }), { tone: 'error' });
          return;
        }
        confirmSheet({
          title: t('sync.unlink'),
          message: t('sync.unlinkConfirm'),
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
    const payload = await api.exportAll(session.token);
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
