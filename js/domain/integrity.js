// Data integrity check (M5.5). Read-only by design: it reports, it never fixes.
// Every check takes the same dataset the screens read, so what it says is what the
// owner sees, and it recomputes the derived numbers instead of trusting the cache.

import { DIVISION_IDS } from '../config/divisions.js';
import { replayStock, itemWithoutCost } from './stock.js';
import { computePartyBalances, computeAccountBalances, computeDocumentTotals, allocationsByDocument, allocationAnomalies } from './ledger.js';
import { formatMoney } from './money.js';

const moneyText = (piasters) => `${formatMoney(piasters)} ج.م`;
const deadCheque = (payment) => Boolean(payment && payment.method === 'cheque' && payment.cheque
  && ['bounced', 'cancelled'].includes(payment.cheque.status));

const SEVERITY = {
  orphanReference: 'high',
  divisionMismatch: 'high',
  duplicateNumber: 'high',
  overAllocation: 'high',
  anomalousAllocation: 'high',
  chequeInconsistent: 'medium',
  negativeStock: 'medium',
  itemWithoutCost: 'low',
  staleDerived: 'high',
  treasuryMismatch: 'high',
  emptyStore: 'low',
};

function push(findings, code, rows) {
  if (!rows.length) return;
  findings.push({ code, severity: SEVERITY[code] || 'medium', count: rows.length, samples: rows.slice(0, 5) });
}

/** A cheap fingerprint of every synced record: id + revision, sorted. */
export function datasetChecksum(dataset) {
  const parts = [];
  for (const store of Object.keys(dataset)) {
    const rows = dataset[store];
    if (!Array.isArray(rows)) continue;
    const keys = rows.map((row) => `${row.id}:${row.rev || 0}`).sort();
    parts.push(`${store}=${rows.length}:${keys.join(',')}`);
  }
  const text = parts.join('|');
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function checkIntegrity(dataset, options = {}) {
  const documents = dataset.documents || [];
  const parties = dataset.parties || [];
  const items = dataset.items || [];
  const accounts = dataset.accounts || [];
  const payments = dataset.payments || [];
  const expenses = dataset.expenses || [];
  const transfers = dataset.transfers || [];
  const openingBalances = dataset.openingBalances || [];
  const recurringExpenseTemplates = dataset.recurringExpenseTemplates || [];
  const findings = [];
  const partyById = new Map(parties.map((row) => [row.id, row]));
  const itemById = new Map(items.map((row) => [row.id, row]));
  const accountById = new Map(accounts.map((row) => [row.id, row]));
  const documentById = new Map(documents.map((row) => [row.id, row]));

  const orphan = [];
  for (const document of documents) {
    if (!partyById.has(document.partyId)) orphan.push(`${document.number} ← طرف مفقود`);
    for (const line of document.lines || []) if (!itemById.has(line.itemId)) orphan.push(`${document.number} ← صنف مفقود`);
    if (document.paidAccountId && !accountById.has(document.paidAccountId)) {
      orphan.push(`${document.number} ← خزينة دفع فوري مفقودة`);
    }
    // paidNow is money on every type — on a compensation/purchase
    // credit it moves nothing in the figures, which is exactly why a
    // missing treasury there must be named instead of vanishing.
    if (Math.trunc(document.paidNow || 0) > 0 && !document.paidAccountId) {
      orphan.push(`${document.number} ← مدفوع الآن بلا خزينة`);
    }
    if (document.sourceDocumentId && !documentById.has(document.sourceDocumentId)) {
      orphan.push(`${document.number} ← فاتورة مصدر مفقودة`);
    }
  }
  // An EMPTY reference where money exists is the same orphan as a
  // dangling one: the money moves no treasury/party figure and used
  // to pass silently because only a present-but-unknown id was
  // checked. Legitimate empties stay quiet — a pending cheque has no
  // account until clearing, and a zero row moves no money.
  for (const payment of payments) {
    const label = payment.number || (payment.id ? String(payment.id).slice(0, 8) : '');
    if (!partyById.has(payment.partyId)) orphan.push(`${label} ← طرف مفقود`);
    if (payment.accountId && !accountById.has(payment.accountId)) orphan.push(`${label} ← خزينة مفقودة`);
    if (!payment.accountId && payment.method !== 'cheque' && Math.trunc(payment.amount || 0) !== 0) {
      orphan.push(`${label} ← سند بلا خزينة`);
    }
    const clearedAccountId = payment.cheque && payment.cheque.clearedAccountId;
    if (clearedAccountId && !accountById.has(clearedAccountId)) {
      orphan.push(`${label} ← خزينة تحصيل شيك مفقودة`);
    }
  }
  for (const expense of expenses) {
    const label = `مصروف ${expense.id ? String(expense.id).slice(0, 8) : ''}`;
    if (expense.accountId && !accountById.has(expense.accountId)) {
      orphan.push(`${label} ← خزينة مفقودة`);
    }
    if (!expense.accountId && Math.trunc(expense.amount || 0) !== 0) {
      orphan.push(`${label} ← مصروف بلا خزينة`);
    }
  }
  for (const transfer of transfers) {
    const label = `تحويل ${transfer.id ? String(transfer.id).slice(0, 8) : ''}`;
    const movesMoney = Math.trunc(transfer.amount || 0) !== 0;
    if (transfer.fromAccountId && !accountById.has(transfer.fromAccountId)) {
      orphan.push(`${label} ← خزينة مصدر مفقودة`);
    }
    if (!transfer.fromAccountId && movesMoney) orphan.push(`${label} ← بلا خزينة مصدر`);
    if (transfer.toAccountId && !accountById.has(transfer.toAccountId)) {
      orphan.push(`${label} ← خزينة وجهة مفقودة`);
    }
    if (!transfer.toAccountId && movesMoney) orphan.push(`${label} ← بلا خزينة وجهة`);
  }
  for (const opening of openingBalances) {
    const label = `رصيد افتتاحي ${opening.id ? String(opening.id).slice(0, 8) : ''}`;
    if (opening.partyId && !partyById.has(opening.partyId)) {
      orphan.push(`${label} ← طرف مفقود`);
    }
    if (!opening.partyId && Math.trunc(opening.amount || 0) !== 0) {
      orphan.push(`${label} ← بلا طرف`);
    }
  }
  for (const template of recurringExpenseTemplates) {
    if (Math.trunc(template.amount || 0) === 0) continue;
    const label = `مصروف متكرر ${template.id ? String(template.id).slice(0, 8) : ''}`;
    if (!template.accountId) orphan.push(`${label} ← بلا خزينة`);
    else if (!accountById.has(template.accountId)) orphan.push(`${label} ← خزينة مفقودة`);
  }
  push(findings, 'orphanReference', orphan);

  const mismatch = documents
    .filter((document) => partyById.has(document.partyId) && partyById.get(document.partyId).division !== document.division)
    .map((document) => `${document.number} (${document.division} ≠ ${partyById.get(document.partyId).division})`);
  push(findings, 'divisionMismatch', mismatch);

  const byNumber = new Map();
  for (const document of documents) {
    const key = String(document.number || '');
    if (!key) continue;
    byNumber.set(key, [...(byNumber.get(key) || []), document.id]);
  }
  push(findings, 'duplicateNumber', [...byNumber.entries()].filter(([, ids]) => ids.length > 1).map(([number]) => number));

  const over = [];
  // Same arithmetic the screens use: document totals include line/invoice
  // discounts (amount and legacy percent), and allocations count only live
  // payments — a bounced/cancelled cheque settles nothing, so it must not
  // raise a false over-allocation alarm, and a real excess hidden by a
  // discount must still be caught.
  const chequeBalanceAt = dataset.settingsPrivate ? dataset.settingsPrivate.chequeBalanceAt : 'receipt';
  const allocatedByInvoice = allocationsByDocument(payments, { chequeBalanceAt, documents });
  for (const payment of payments) {
    // A bounced/cancelled cheque settles nothing, and the store lets its
    // invoice be deleted while the dead allocation remains for the record:
    // naming that «فاتورة مفقودة» is a false alarm (CB-14). A live voucher
    // pointing at a missing/deleted invoice is still named.
    if (payment.deletedAt || deadCheque(payment)) continue;
    for (const allocation of payment.allocations || []) {
      const target = allocation && allocation.documentId ? documentById.get(allocation.documentId) : null;
      if (allocation && allocation.documentId && (!target || target.deletedAt)) {
        over.push(`دفعة ${payment.number || ''} ← فاتورة مفقودة`);
      }
    }
  }
  // The allocation cap is the invoice itself: total − paidNow. A linked
  // return created AFTER the invoice was fully settled lowers what the
  // party still owes (the list nets it in «المتبقي»), but it does not make
  // the earlier, legitimate allocation an over-allocation (CB-14).
  for (const [invoiceId, allocated] of allocatedByInvoice) {
    const invoice = documentById.get(invoiceId);
    if (!invoice || invoice.deletedAt) continue;
    const cap = computeDocumentTotals(invoice).total - Math.trunc(invoice.paidNow || 0);
    if (allocated > cap) {
      over.push(`${invoice.number}: تخصيص ${moneyText(allocated)} > قيمة الفاتورة بعد المدفوع الآن ${moneyText(cap)}`);
    }
  }
  push(findings, 'overAllocation', over);

  // Anomalous allocations in old data: pointed beyond the voucher's own
  // value, written on a refund voucher, or aimed at a missing / another
  // party's / non-invoice document. The readings cap these so no equation
  // breaks silently, but the rows themselves are wrong and must be named
  // here — a missing target already rides overAllocation above, so it is
  // not repeated.
  const anomalyText = {
    'not-array': (row) => `دفعة ${row.paymentNumber}: تخصيصات غير صالحة`,
    'bad-amount': (row) => `دفعة ${row.paymentNumber}: مبلغ تخصيص غير صالح`,
    'on-refund': (row) => `دفعة ${row.paymentNumber}: تخصيص على سند رد لا يسدد فاتورة`,
    'exceeds-voucher': (row) => `دفعة ${row.paymentNumber}: تخصيص ${moneyText(row.pointed)} أكبر من قيمة السند ${moneyText(row.value)}`,
    'target-other-party': (row) => `دفعة ${row.paymentNumber} ← فاتورة طرف آخر ${row.documentNumber}`,
    'target-wrong-type': (row) => `دفعة ${row.paymentNumber} ← مستند ليس فاتورة ${row.documentNumber}`,
  };
  push(findings, 'anomalousAllocation',
    allocationAnomalies({ documents, payments })
      .filter((row) => anomalyText[row.kind])
      .map((row) => anomalyText[row.kind](row)));

  const cheques = [];
  for (const payment of payments) {
    const isCheque = payment.method === 'cheque';
    if (isCheque && !payment.cheque) { cheques.push(`${payment.number || ''}: شيك بلا بيانات`); continue; }
    if (!isCheque && payment.cheque) { cheques.push(`${payment.number || ''}: بيانات شيك على دفعة نقدية`); continue; }
    if (!isCheque) continue;
    const cheque = payment.cheque;
    if (cheque.status === 'cleared' && !cheque.statusDate) cheques.push(`${cheque.number}: محصَّل بلا تاريخ`);
    if (cheque.status === 'cleared' && !cheque.clearedAccountId) cheques.push(`${cheque.number}: محصَّل بلا خزينة`);
    if (cheque.status === 'pending' && cheque.statusDate) cheques.push(`${cheque.number}: معلق وله تاريخ تحصيل`);
    if (!cheque.dueDate) cheques.push(`${cheque.number}: بلا تاريخ استحقاق`);
  }
  push(findings, 'chequeInconsistent', cheques);

  const stock = options.stock || replayStock({ documents, items });
  const negative = [...(stock.itemState || new Map()).entries()]
    .filter(([, state]) => (state.qty3 || 0) < 0)
    .map(([itemId, state]) => `${(itemById.get(itemId) || {}).name || itemId}: ${state.qty3 / 1000}`);
  push(findings, 'negativeStock', negative);

  const noCost = items
    .filter((item) => itemWithoutCost(item, stock.itemState ? stock.itemState.get(item.id) : null))
    .map((item) => item.name);
  push(findings, 'itemWithoutCost', noCost);

  // The numbers on screen come from a cache. Recompute and compare: a stale cache is a
  // wrong number on a screen, which is exactly what this check exists to catch.
  if (options.cached) {
    const fresh = {
      stock: options.stock || replayStock({ documents, items }),
      partyBalances: computePartyBalances(dataset, { chequeBalanceAt: dataset.settingsPrivate ? dataset.settingsPrivate.chequeBalanceAt : 'receipt' }),
      accountBalances: computeAccountBalances(dataset),
    };
    const stale = [];
    for (const [partyId, balance] of fresh.partyBalances) {
      const shown = options.cached.partyBalances.get(partyId);
      if (!shown) { stale.push(`${(partyById.get(partyId) || {}).name || partyId}: رصيد غير محسوب`); continue; }
      // Name the side that actually differs, in pounds: a supplier-only
      // drift used to print the customer side as «0 ≠ 0» (CB-14).
      const name = (partyById.get(partyId) || {}).name || partyId;
      if (shown.customer !== balance.customer) {
        stale.push(`${name}: رصيد عميل معروض ${moneyText(shown.customer)} ≠ إعادة الحساب ${moneyText(balance.customer)}`);
      }
      if (shown.supplier !== balance.supplier) {
        stale.push(`${name}: رصيد مورد معروض ${moneyText(shown.supplier)} ≠ إعادة الحساب ${moneyText(balance.supplier)}`);
      }
    }
    push(findings, 'staleDerived', stale);

    // The per-account map only holds accounts that have movements (opening balances are
    // folded into the total), so the honest check is the shown total against a fresh one.
    const freshTotal = Math.trunc(fresh.accountBalances.treasuryTotal || 0);
    const shownTotal = Math.trunc(options.cached.accountBalances.treasuryTotal || 0);
    push(findings, 'treasuryMismatch', freshTotal === shownTotal ? [] : [`المعروض ${moneyText(shownTotal)} ≠ إعادة الحساب ${moneyText(freshTotal)}`]);
  }

  const counts = {};
  for (const key of ['parties', 'items', 'documents', 'payments', 'accounts', 'expenses', 'transfers', 'openingBalances']) {
    counts[key] = (dataset[key] || []).length;
  }
  const divisions = DIVISION_IDS.filter((division) => !documents.some((document) => document.division === division));

  return {
    findings,
    counts,
    checksum: datasetChecksum(dataset),
    emptyDivisions: divisions,
    checkedAt: new Date().toISOString(),
  };
}
