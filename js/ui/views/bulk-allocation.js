// Bulk voucher allocation: the card in the backup centre and its preview sheet.
// Kept out of backup-view.js so the whole feature is one file to read and one file to test.

import { t } from '../../i18n/ar.js';
import { money, digits, today } from '../format.js';
import { el, frag, card, button, dataTable } from '../components.js';
import { openSheet } from '../sheet.js';
import { toast } from '../toast.js';
import { planBulkAllocationRepair, canonicalAllocations } from '../../domain/ledger.js';
import { planFingerprint, applyBulkAllocations, bulkCardState } from '../../domain/bulk-apply.js';
import { can } from '../../auth/permissions.js';
import { chequeStatus, isChequePayment } from '../../domain/cheques.js';

// Every store the plan reads plus every store it writes, so the reads are locked with the writes.
const PLAN_STORES = ['parties', 'documents', 'payments', 'openingBalances', 'items', 'settings', 'outbox', 'auditLog'];

/** Everything the plan is computed from, read in one place so preview and commit agree. */
function buildPlan({ parties, documents, payments, openingBalances, items, settingsPrivate, asOf }) {
  const chequeBalanceAt = (settingsPrivate && settingsPrivate.chequeBalanceAt) || 'receipt';
  const permitted = parties.some((party) => bulkAllow(party, 'customer') || bulkAllow(party, 'supplier'));
  const plan = planBulkAllocationRepair({
    parties, documents, payments, openingBalances, items, asOf, allow: bulkAllow,
  }, { chequeBalanceAt });
  return Object.assign(plan, { permitted, asOf });
}

const alive = (rows) => (rows || []).filter((row) => !row.deletedAt);

/** The plan as the book stands right now, with the same permission filter the card used. */
export async function currentBulkPlan(ctx) {
  const store = ctx.store;
  const settings = await store.settings();
  const dataset = await store.loadDataset();
  return buildPlan({
    parties: dataset.parties,
    documents: dataset.documents,
    payments: dataset.payments,
    openingBalances: dataset.openingBalances,
    items: dataset.items,
    settingsPrivate: settings.private,
    asOf: today(),
  });
}

/** Who may have their side of the book moved: collectors for customers, payers for suppliers. */
function bulkAllow(party, role) {
  return can(role === 'customer' ? 'collect' : 'pay', party.division);
}


/**
 * Bulk allocation: every collected voucher that was never pointed at an invoice, spread over
 * the oldest open invoices, across all parties. It opens on a preview and writes nothing until
 * he presses «توزيع» — the same contract as the per-party button, one screen wider.
 */
export async function openBulkDistribution(ctx, plan) {
  let busy = false;
  const body = el('div');
  body.appendChild(el('p', { class: 'muted' }, t('backup.bulkHint')));
  body.appendChild(el('p', { class: 'muted' }, t('backup.bulkBefore', {
    open: money(plan.openBefore), credit: money(plan.unallocatedBefore),
  })));
  body.appendChild(el('p', {}, t('backup.bulkAfter', {
    open: money(plan.openAfter), credit: money(plan.unallocatedAfter),
  })));
  const table = dataTable({
    columns: [
      { key: 'name', label: t('documents.party') },
      { key: 'role', label: t('backup.bulkRole') },
      { key: 'payments', label: t('backup.bulkVouchers'), align: 'end' },
      { key: 'amount', label: t('backup.bulkAmount'), align: 'end' },
    ],
    rows: plan.byParty.map((row) => ({
      name: row.name,
      role: row.role === 'customer' ? t('parties.customer') : t('parties.supplier'),
      payments: digits(row.paymentCount),
      amount: money(row.applied),
    })),
  });
  body.appendChild(table);

  const sheet = openSheet({
    title: t('backup.bulkTitle'),
    content: body,
    size: 'tall',
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('backup.bulkApply'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          // A second tap while the first is running must not start a second pass.
          if (busy) return;
          busy = true;
          try {
            // The book may have moved since the preview. Recompute and compare before writing:
            // a stale plan could point money at an invoice that no longer has room.
            const fresh = await currentBulkPlan(ctx);
            if (planFingerprint(fresh) !== planFingerprint(plan)) {
              sheet.close();
              toast(t('backup.bulkStale'), { tone: 'warning', duration: 5000 });
              ctx.rerender();
              return;
            }
            const result = await applyBulkAllocations({
              plan,
              commit: () => commitAllocations(ctx, plan),
            });
            sheet.close();
            if (result.ok) {
              toast(t('backup.bulkDone', { amount: money(result.applied), count: digits(plan.invoiceCount) }), { tone: 'success' });
            } else {
              toast(t('backup.bulkFailed'), { tone: 'error', duration: 6000 });
            }
            ctx.rerender();
          } finally {
            busy = false;
          }
        },
      },
    ],
  });
}



/**
 * The whole allocation in ONE IndexedDB transaction: every voucher, its outbox row and its
 * audit row, plus the reads the plan was built from.
 *
 * The plan is not trusted as it was shown. Inside the transaction the full input set — parties,
 * documents, payments, opening balances and the cheque setting — is read again, the plan is
 * recomputed from those reads, and the permission is re-checked. If the recomputed plan is not
 * the one the user was shown, nothing is written. Because every write is in this transaction,
 * a failure at the last voucher leaves the book exactly as it was: there is no compensating
 * write to race the sync engine, and no half-applied state can reach it.
 */
export async function commitAllocations(ctx, previewPlan) {
  const store = ctx.store;
  // This commit writes straight into IndexedDB, bypassing the store's
  // write paths, so it must honour the licence lock itself — before the
  // transaction opens, exactly like every store write.
  await store.assertWritable();
  const asOf = (previewPlan && previewPlan.asOf) || today();
  const previewPrint = planFingerprint(previewPlan);
  // An empty plan is what the card shows as «nothing to do»: there is no button to press, and
  // committing nothing is not an error.
  if (!previewPlan || !(previewPlan.rows || []).length) return 0;
  let applied = 0;
  await store.db.tx(PLAN_STORES, 'readwrite', async (tx) => {
    const [parties, documents, payments, openingBalances, items, settingsPrivate] = await Promise.all([
      tx.getAll('parties'),
      tx.getAll('documents'),
      tx.getAll('payments'),
      tx.getAll('openingBalances'),
      tx.getAll('items'),
      tx.get('settings', 'private'),
    ]);
    const live = buildPlan({
      parties: alive(parties),
      documents: alive(documents),
      payments: alive(payments),
      openingBalances: alive(openingBalances),
      items: alive(items),
      settingsPrivate,
      asOf,
    });
    // Nothing is written before these three checks pass, and they run on in-transaction reads.
    if (!live.permitted) throw new Error(t('backup.bulkNoPermission'));
    if (planFingerprint(live) !== previewPrint) throw new Error(t('backup.bulkStale'));
    if (!live.rows.length) throw new Error(t('backup.bulkStale'));

    const byId = new Map(payments.map((payment) => [payment.id, payment]));
    for (const row of live.rows) {
      const existing = byId.get(row.paymentId);
      if (!existing) throw new Error(t('backup.bulkMissing', { id: row.paymentId }));
      // CRIT-07 defence in depth: settled cheque allocations are frozen.
      if (isChequePayment(existing)
        && ['cleared', 'bounced', 'cancelled'].includes(chequeStatus(existing))) {
        throw new Error(t('validation.chequeLocked'));
      }
      // H4: one row per invoice — existing split rows merge with the spread.
      const allocations = canonicalAllocations([...(row.existing || []),
        ...row.allocations.map((allocation) => ({
          documentId: allocation.documentId, amount: allocation.amount,
        }))]);
      const pointed = allocations.reduce((sum, entry) => sum + Math.max(0, Math.trunc(entry.amount || 0)), 0);
      // Pointed may reach amount + settlement discount: the discount
      // settles debt like the cash (see planAllocationRepair).
      if (pointed > Math.trunc(existing.amount || 0) + Math.trunc(existing.discount || 0)) throw new Error(t('backup.bulkOver', { id: existing.number || existing.id }));
      const merged = store.stampUpdate(existing, { allocations });
      byId.set(merged.id, merged);
      await tx.put('payments', merged);
      // H9: replacing the queued row must not drop a restore/override
      // instruction an earlier write put on it.
      const queued = await tx.get('outbox', `payments\u0000${merged.id}`);
      await tx.put('outbox', {
        ...store.outboxRow('payments', merged, 'put'),
        ...(queued && queued.restore === true ? { restore: true } : {}),
        ...(queued && queued.stockTimelineOverride === true ? { stockTimelineOverride: true } : {}),
      });
      await store.auditInside(tx, {
        action: 'update',
        entity: 'payments',
        entityId: merged.id,
        division: merged.division || merged.scope || null,
        summary: t('backup.bulkSummary'),
        before: existing,
      });
      applied += row.applied;
    }
  });
  // Only after the transaction has committed: a failed commit must not refresh the caches or
  // tell the sync engine anything was saved.
  store.invalidate();
  store.notifySaved();
  return applied;
}

/** The card in the backup centre: the plan at a glance, and one button to open the preview. */
export function renderBulkCard(ctx, plan, { emptyBook = false } = {}) {
  const state = bulkCardState({ permitted: plan.permitted !== false, paymentCount: plan.paymentCount, emptyBook });
  return card({
    title: t('backup.bulkTitle'),
    subtitle: t('backup.bulkSubtitle'),
    children: state === 'ready'
      ? frag(
        el('p', { class: 'muted' }, t('backup.bulkHint')),
        el('p', {}, t('backup.bulkBefore', {
          open: money(plan.openBefore), credit: money(plan.unallocatedBefore),
        })),
        el('div', { class: 'row-actions' },
          button({ label: t('backup.bulkButton'), onClick: () => openBulkDistribution(ctx, plan) })))
      : el('p', { class: 'muted' }, state === 'empty' ? t('backup.bulkEmptyBook') : state === 'denied' ? t('backup.bulkNoPermission') : t('backup.bulkNone')),
  });
}
