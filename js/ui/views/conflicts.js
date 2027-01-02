// تعارضات المزامنة + تغييرات مرفوضة.
//
// A conflict is two versions of the same record written on two devices at once. The
// server keeps both: the winner is already on every device, and the loser is listed
// here so the owner can put it back. Putting it back creates a NORMAL new edit (new
// revision, queued in the outbox) — never a hidden overwrite of the server's row.
//
// A rejected change is one the server refused (bad field, duplicate document number,
// immutable field). It stays in the outbox, flagged, until the owner retries it or
// throws it away and takes the server's version.

import { el, card, pageHeader, emptyState, listRow, button, tabs } from '../components.js';
import { confirmSheet } from '../sheet.js';
import { t, hasKey } from '../../i18n/ar.js';
import * as api from '../../sync/api.js';
import { ensureFreshAccess } from '../../sync/ensure-access.js';
import { getSession } from '../../auth/session.js';
import { toast } from '../toast.js';
import { dateTime, money } from '../format.js';
import { listRejected } from '../../sync/outbox.js';
import { pullOutcomeToast } from '../../sync/engine.js';
import { rejectedReasonText } from '../../sync/status.js';
import {
  confirmNegativeTreasury, conflictRestoreTreasuryOutflows,
} from '../treasury-warning.js';

export { rejectedReasonText };
import { navigate } from '../../router.js';

export const MILESTONE = 2;

function storeLabel(storeName) {
  const key = `backup.stores.${storeName}`;
  const label = t(key);
  return label === key ? storeName : label;
}

export async function render(ctx) {
  const { container, app, store } = ctx;
  const active = ctx.route && ctx.route.id === 'rejected' ? 'rejected' : 'conflicts';
  container.appendChild(pageHeader({ title: t('nav.conflicts'), subtitle: t('conflicts.subtitle') }));
  container.appendChild(tabs({
    items: [{ value: 'conflicts', label: t('conflicts.tabConflicts') }, { value: 'rejected', label: t('conflicts.tabRejected') }],
    active,
    onChange: (value) => navigate('consolidated', 'conflicts', value === 'rejected' ? 'rejected' : null),
  }));

  const session = getSession();
  if (!session || !session.workspaceId) {
    container.appendChild(emptyState({ title: t('conflicts.noSyncTitle'), hint: t('conflicts.noSyncHint') }));
    return;
  }
  if (active === 'rejected') {
    await renderRejected({ container, ctx, store, app });
    return;
  }

  const holder = el('div', { class: 'stack' });
  container.appendChild(holder);
  holder.appendChild(el('p', { class: 'muted' }, t('conflicts.loading')));
  let response;
  try {
    response = await api.listConflicts((await ensureFreshAccess(store.db)).token);
  } catch (error) {
    holder.replaceChildren();
    if (error instanceof api.SyncHttpError && error.status === 403) {
      // Owner-only on the server: name it, never dress it as a network error
      // with a retry that can never succeed.
      holder.appendChild(emptyState({ title: t('conflicts.ownerOnlyTitle'), hint: t('conflicts.ownerOnlyHint') }));
      return;
    }
    if (error instanceof api.SyncHttpError && error.status === 401) {
      holder.appendChild(emptyState({
        title: t('sync.devicesLoginTitle'),
        hint: t('sync.devicesLoginHint'),
        actionLabel: t('sync.login'),
        onAction: () => app.openLogin('expired'),
      }));
      return;
    }
    holder.appendChild(emptyState({ title: t('conflicts.errorTitle'), hint: t('conflicts.errorHint'), actionLabel: t('sync.retry'), onAction: () => ctx.rerender() }));
    return;
  }
  holder.replaceChildren();
  const list = response.conflicts || [];
  if (!list.length) {
    holder.appendChild(emptyState({ title: t('conflicts.emptyTitle'), hint: t('conflicts.emptyHint') }));
    return;
  }
  if (list.length > 1) {
    // Scoped to exactly the conflicts on this screen — the list just loaded — never to
    // "everything on the server": the ids sent are the cards he is looking at.
    holder.appendChild(el('div', { class: 'row-actions' },
      button({
        label: t('conflicts.dismissAll'),
        tone: 'danger',
        onClick: () => dismissAllConflicts({ ctx, list }),
      })));
  }
  for (const conflict of list) {
    const rows = el('div', { class: 'stack' });
    rows.appendChild(listRow({ title: t('conflicts.winner'), subtitle: describeVersion(conflict.winningBody, conflict.winningUpdatedAt, conflict.winningDevice) }));
    rows.appendChild(listRow({ title: t('conflicts.loser'), subtitle: describeVersion(conflict.losingBody, conflict.losingUpdatedAt, conflict.losingDevice) }));
    rows.appendChild(el('div', { class: 'row-actions' },
      button({
        label: t('conflicts.restoreLosing'),
        tone: 'primary',
        onClick: () => restoreVersion({ ctx, store, conflict, which: 'losing' }),
      }),
      button({
        label: t('conflicts.keepWinner'),
        tone: 'ghost',
        onClick: () => dismissConflict({ ctx, conflict }),
      })));
    holder.appendChild(card({
      title: `${storeLabel(conflict.store)} · ${conflict.recordId.slice(0, 8)}`,
      subtitle: dateTime(conflict.createdAt),
      children: rows,
    }));
  }
}

function describeVersion(body, at, device) {
  if (!body) return t('conflicts.versionMissing');
  const parts = [];
  if (body.name) parts.push(body.name);
  if (body.number) parts.push(body.number);
  if (body.amount !== undefined && body.amount !== null) parts.push(money(body.amount));
  if (body.date) parts.push(String(body.date));
  const head = parts.length ? parts.join(' · ') : `${t('conflicts.revLabel')} ${body.rev || 0}`;
  return `${head} — ${at ? dateTime(at) : ''} ${device ? `(${String(device).slice(0, 6)})` : ''}`;
}

/**
 * «إغلاق الكل»: closes every conflict on this screen by keeping the server's version — the same
 * effect as «اترك النسخة الفائزة» on each card. It only stamps the log rows as dismissed: it
 * writes no data, it never restores a losing version, and it reports how many it closed.
 */
async function dismissAllConflicts({ ctx, list }) {
  const confirmed = await confirmSheet({
    title: t('conflicts.dismissAllTitle'),
    message: t('conflicts.dismissAllConfirm', { count: list.length }),
    confirmLabel: t('conflicts.dismissAll'),
    tone: 'danger',
  });
  if (!confirmed) return;
  try {
    const result = await api.dismissConflicts(list.map((conflict) => conflict.id), (await ensureFreshAccess(ctx.store.db)).token);
    toast(t('conflicts.dismissAllDone', { count: result.dismissed || 0 }), { tone: 'success' });
    ctx.rerender();
  } catch {
    toast(t('conflicts.errorHint'), { tone: 'error' });
  }
}

async function dismissConflict({ ctx, conflict }) {
  try {
    await api.dismissConflict(conflict.id, (await ensureFreshAccess(ctx.store.db)).token);
    toast(t('conflicts.dismissed'), { tone: 'success' });
    ctx.rerender();
  } catch {
    toast(t('conflicts.errorHint'), { tone: 'error' });
  }
}

/**
 * Puts a version back as a normal, queued edit, through the store's commit layer —
 * never a direct database write. Restoring a sale therefore passes the same stock
 * check as creating or editing one: if the losing version sells more than is on hand
 * (counting what the current version of the same invoice already holds), the restore
 * is refused with the item, the available and the requested quantity, nothing is
 * written, and the conflict is NOT dismissed — it stays listed so the owner can buy
 * first and restore it later. The refusal checks run first, so that refusal is
 * never preceded by a confirmation for a write that will not happen; then a
 * restore that drains a treasury below zero (a shrunk receipt or «مدفوع الآن»,
 * a raised expense, a shrunk transfer, a lowered opening balance) warns with
 * the projected balance exactly like the same edit in its own screen, and
 * declining writes nothing and keeps the conflict listed.
 */
async function restoreVersion({ ctx, store, conflict, which }) {
  const body = which === 'losing' ? conflict.losingBody : conflict.winningBody;
  if (!body) return;
  try {
    await store.checkConflictRestore(conflict.store, conflict.recordId, body);
    if (!(await confirmNegativeTreasury(store, await conflictRestoreTreasuryOutflows(
      store, conflict.store, conflict.recordId, body)))) return;
    await store.restoreConflictVersion(conflict.store, conflict.recordId, body);
  } catch (error) {
    const errors = (error && error.details && error.details.errors) || [];
    const shortage = errors.find((row) => row.code === 'validation.insufficientStock');
    if (shortage) {
      toast(t('conflicts.restoreRefusedStock', shortage.params || {}), { tone: 'error', duration: 8000 });
    } else if (errors.length) {
      const first = errors[0];
      toast(hasKey(first.code) ? t(first.code, { ...(first.params || {}), line: Number.isInteger(first.index) ? first.index + 1 : '' }) : t('conflicts.errorHint'), { tone: 'error', duration: 8000 });
    } else {
      toast(t(error && error.code && hasKey(error.code) ? error.code : 'conflicts.errorHint'), { tone: 'error' });
    }
    return;
  }
  try {
    await api.dismissConflict(conflict.id, (await ensureFreshAccess(ctx.store.db)).token);
  } catch {
    /* the conflict stays listed until the next sync; the edit is already queued */
  }
  if (ctx.app && ctx.app.engine) ctx.app.engine.noteChange();
  toast(t('conflicts.restored'), { tone: 'success' });
  ctx.rerender();
}

/**
 * The honest toast after one of those actions: the action's own success
 * message only when the pull actually completed; a blocked or incomplete
 * pull warns with its reason instead (3.3.27).
 */
function toastPullOutcome(outcome, successKey, params) {
  const notice = pullOutcomeToast(outcome);
  toast(t(notice.tone === 'success' ? successKey : notice.key, params), { tone: notice.tone });
}

/**
 * «إغلاق الكل» on the rejected tab. Discard + verification re-pull run as
 * ONE operation under the engine's single sync lock, so they can never race
 * a push that is still deciding those rows — they queue behind it instead.
 * Nothing discarded (the rows changed under us) is a warning, never the
 * success message with a zero count.
 */
async function dismissAllRejected({ ctx, app, count }) {
  const confirmed = await confirmSheet({
    title: t('conflicts.dismissAllRejectedTitle'),
    message: t('conflicts.dismissAllRejectedConfirm', { count }),
    confirmLabel: t('conflicts.dismissAllRejected'),
    tone: 'danger',
  });
  if (!confirmed) return;
  if (!app || !app.engine || !app.engine.discardAllRejectedAndRepull) {
    toast(t('conflicts.errorHint'), { tone: 'warning' });
    return;
  }
  const { discarded, outcome } = await app.engine.discardAllRejectedAndRepull();
  if (!discarded) {
    toast(t('conflicts.syncBusy'), { tone: 'warning' });
    ctx.rerender();
    return;
  }
  toastPullOutcome(outcome, 'conflicts.dismissAllRejectedDone', { count: discarded });
  ctx.rerender();
}

async function renderRejected({ container, ctx, store, app }) {
  const rows = await listRejected(store.db);
  if (!rows.length) {
    container.appendChild(emptyState({ title: t('conflicts.rejectedEmptyTitle'), hint: t('conflicts.rejectedEmptyHint') }));
    return;
  }
  // The same shape as «إغلاق الكل» on the conflicts tab: one action, one confirmation, one
  // count. It clears the list and nothing else, then asks the server for its copy once.
  if (rows.length > 1) {
    container.appendChild(el('div', { class: 'row-actions' },
      button({
        label: t('conflicts.retryAll'),
        tone: 'primary',
        onClick: async () => {
          // One press re-queues everything (items before documents) and
          // runs one sync; the toast reports how many are STILL rejected.
          if (!app || !app.engine || !app.engine.retryAllRejectedAndSync) {
            toast(t('conflicts.errorHint'), { tone: 'warning' });
            return;
          }
          const {
            retried, pullCount, remaining, rejectedRemaining, synced,
          } = await app.engine.retryAllRejectedAndSync();
          const total = retried + pullCount;
          if (!total) {
            toast(t('conflicts.syncBusy'), { tone: 'warning' });
          } else if (remaining === 0 && synced) {
            // «وصلت كلها» only on a successful sync with zero of the
            // re-queued rows left unacknowledged.
            toast(t('conflicts.retryAllDone', { count: total }), { tone: 'success' });
          } else if (synced && rejectedRemaining > 0 && rejectedRemaining === remaining) {
            toast(t('conflicts.retryAllRemaining', { count: total, remaining }), { tone: 'warning', duration: 8000 });
          } else {
            // Failed sync, no session, or rows still pending: they have
            // NOT reached the server and the message must say so.
            toast(t('conflicts.retryAllPending', { count: total, remaining }), { tone: 'warning', duration: 8000 });
          }
          ctx.rerender();
        },
      }),
      button({
        label: t('conflicts.dismissAllRejected'),
        tone: 'danger',
        onClick: () => dismissAllRejected({ ctx, app, count: rows.length }),
      })));
  }
  for (const row of rows) {
    const body = row.body || {};
    const label = body.name || body.number || row.recordId.slice(0, 8);
    const actions = el('div', { class: 'row-actions' },
      button({
        label: t('conflicts.retry'),
        tone: 'primary',
        onClick: async () => {
          // Retry under the engine's single lock: a pull-side row re-pulls,
          // a push-side row is un-flagged and queued. A row that is no
          // longer rejected was NOT retried and must not toast success.
          if (!app || !app.engine || !app.engine.retryRejectedAndRepull) {
            toast(t('conflicts.errorHint'), { tone: 'warning' });
            return;
          }
          const { retried, outcome } = await app.engine.retryRejectedAndRepull(row.id);
          if (!retried) {
            toast(t('conflicts.syncBusy'), { tone: 'warning' });
          } else if (outcome) {
            toastPullOutcome(outcome, 'conflicts.retryQueued');
          } else {
            toast(t('conflicts.retryQueued'), { tone: 'success' });
          }
          ctx.rerender();
        },
      }),
      button({
        label: t('conflicts.ignoreAndPull'),
        tone: 'ghost',
        onClick: async () => {
          // Discard + re-pull as one locked operation. discarded:false (a
          // newer pending edit replaced the row) is a warning, never
          // «تم التجاهل وتم سحب نسخة السيرفر».
          if (!app || !app.engine || !app.engine.discardRejectedAndRepull) {
            toast(t('conflicts.errorHint'), { tone: 'warning' });
            return;
          }
          const { discarded, outcome } = await app.engine.discardRejectedAndRepull(row.id);
          if (!discarded) {
            toast(t('conflicts.syncBusy'), { tone: 'warning' });
          } else {
            toastPullOutcome(outcome, 'conflicts.ignored');
          }
          ctx.rerender();
        },
      }));
    // C13 settlement paths: rows that plain ignore would recreate forever
    // get an explicit owner decision instead of an endless rejected loop.
    const settle = async (decision, confirmText) => {
      if (confirmText && !(await confirmSheet({
        title: t('round61.settleTitle'), message: confirmText, confirmLabel: t('round61.confirm'), tone: 'danger',
      }))) return;
      if (!app || !app.engine || !app.engine.settleRejected) {
        toast(t('conflicts.errorHint'), { tone: 'warning' }); return;
      }
      try {
        await app.engine.settleRejected(row.id, decision);
        toast(t('round61.settled'), { tone: 'success' });
      } catch (error) {
        toast(error && error.code === 'owner-only' ? t('round61.settleOwnerOnly') : t('conflicts.errorHint'), { tone: 'warning' });
      }
      ctx.rerender();
    };
    if (row.reason === 'not-on-server' && row.direction !== 'pull') {
      actions.appendChild(button({ label: t('round61.keepLocal'), tone: 'ghost', onClick: () => settle('keep-local') }));
      actions.appendChild(button({
        label: t('round61.deleteLocal'), tone: 'danger',
        onClick: () => settle('delete-local', t('round61.deleteLocalConfirm')),
      }));
    }
    if (row.reason === 'conversion-locked-pull' && row.direction === 'pull') {
      actions.appendChild(button({ label: t('round61.keepConversion'), tone: 'ghost', onClick: () => settle('keep-local') }));
      actions.appendChild(button({
        label: t('round61.acceptServer'), tone: 'danger',
        onClick: () => settle('accept-server', t('round61.acceptServerConfirm')),
      }));
    }
    container.appendChild(card({
      title: `${storeLabel(row.store)} · ${label}`,
      subtitle: t('conflicts.rejectedReason', { reason: rejectedReasonText(row) }),
      children: el('div', { class: 'stack' },
        el('p', { class: 'muted' }, row.rejectedAt ? dateTime(row.rejectedAt) : ''),
        actions),
    }));
  }
}
