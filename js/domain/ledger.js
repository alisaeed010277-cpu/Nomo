// Document totals, party balances, aging, account balances and statements.
// Everything here is pure: it takes source records and returns derived numbers.
// documents.totals is never stored (resolution 2); it is recomputed from lines.
//
// M3: cheques. A cheque payment follows the owner's rules (see domain/cheques.js):
// it moves the party's balance from its payment date while pending or cleared, and it
// moves treasury money only when cleared, on the clearing date. Every function that
// reads payments accepts `options.chequeBalanceAt` ('receipt' | 'clearing').

import { applyBasisPoints, distributeProportionally, lineTotal, mulDivRoundHalfUp } from './money.js';
import { chequeStatus, isChequePayment, isImmediateMethod, paymentAccountEffect, normaliseChequeMode } from './cheques.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The device's local calendar day (never the UTC day, which lags Cairo). */
export function localToday() {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

const cairoDayFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
});

/** The Cairo calendar day (YYYY-MM-DD) an instant falls on; a plain date stands. */
export function cairoDayOf(at) {
  const text = String(at || '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const time = Date.parse(text);
  if (!Number.isFinite(time)) return text.slice(0, 10);
  const parts = {};
  for (const part of cairoDayFormat.formatToParts(new Date(time))) parts[part.type] = part.value;
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/**
 * A document that enters the books: not deleted and not a legacy draft.
 * A draft never moved stock (stock.js always skipped it), so it must not
 * move a balance, profit, treasury or any report either (H5).
 */
export function isLiveDocument(document) {
  return Boolean(document) && !document.deletedAt && document.status !== 'draft';
}

export function isLiveRecord(record) {
  return Boolean(record) && !record.deletedAt;
}

/**
 * An opening balance's own day for display/aging age: its recorded date
 * when it has one, else the CAIRO day it was entered (createdAt is a UTC
 * instant — slicing it put a 00:30 Cairo entry on yesterday, already
 * overdue). '' when neither is recorded.
 */
export function openingBalanceDate(row) {
  if (!row) return '';
  const explicit = String(row.date || '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(explicit)) return explicit;
  return row.createdAt ? cairoDayOf(row.createdAt) : '';
}

/**
 * Whether an opening balance counts in a reading at `cutoff`. A row with
 * an explicit date counts from that date. A row with none is brought
 * forward from before every movement — whenever it happened to be typed
 * in — so it counts at every cutoff, in aging, summary and statement
 * alike; its entry day only ages it, never postpones it.
 */
export function openingCountsAt(row, cutoff) {
  const explicit = String((row && row.date) || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(explicit)) return true;
  return !cutoff || explicit <= String(cutoff);
}

/**
 * The party-balance movements of one payment under the cheque setting, as
 * dated settlement (+1) / reversal (-1) rows — the single chronology
 * aging, summary and statement all read (C5):
 * - receipt: a cheque settles on its payment date; a bounce reverses it
 *   on statusDate, so January keeps the collection and February takes
 *   the debt back instead of January being rewritten.
 * - clearing: a cheque settles only on clearedDate (statusDate for
 *   legacy rows); a cheque that cleared and then bounced settles on the
 *   clearing day and reverses on the bounce day; one that never cleared
 *   (pending, bounced, cancelled) never settles.
 * - cancelled never settles in either mode (void paper, shown for record).
 * A non-cheque payment settles once, on its date.
 */
export function paymentPartyMovements(payment, mode) {
  if (!payment || payment.deletedAt) return [];
  if (!isChequePayment(payment)) return [{ date: String(payment.date || ''), sign: 1, kind: 'settlement' }];
  const cheque = payment.cheque || {};
  const status = chequeStatus(payment);
  const clearing = normaliseChequeMode(mode) === 'clearing';
  if (status === 'cancelled') return [];
  if (status === 'bounced') {
    if (clearing && !cheque.wasCleared) return [];
    const settledOn = clearing
      ? String(cheque.clearedDate || cheque.statusDate || payment.date || '')
      : String(payment.date || '');
    return [
      { date: settledOn, sign: 1, kind: 'settlement' },
      { date: String(cheque.statusDate || payment.date || ''), sign: -1, kind: 'reversal' },
    ];
  }
  if (clearing) {
    if (status !== 'cleared') return [];
    return [{ date: String(cheque.clearedDate || cheque.statusDate || payment.date || ''), sign: 1, kind: 'settlement' }];
  }
  return [{ date: String(payment.date || ''), sign: 1, kind: 'settlement' }];
}

/**
 * Net settlement sign of a payment at a cutoff (no cutoff = whole book):
 * 1 while its settlement stands, 0 before it or after its reversal.
 */
export function paymentPartyNetSign(payment, mode, asOf) {
  let sign = 0;
  for (const movement of paymentPartyMovements(payment, mode)) {
    if (asOf && movement.date > String(asOf)) continue;
    sign += movement.sign;
  }
  return sign;
}

/** Date, then creation instant, then insertion sequence: a stable chronology. */
export function compareChronological(a, b) {
  if (a.date !== b.date) return a.date < b.date ? -1 : 1;
  const aAt = String(a.createdAt || '');
  const bAt = String(b.createdAt || '');
  if (aAt !== bAt) return aAt < bAt ? -1 : 1;
  return (a.seq || 0) - (b.seq || 0);
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

/** Line and document totals in piasters. Invoice discount is also spread over the lines. */
export function computeDocumentTotals(document) {
  const sourceLines = Array.isArray(document && document.lines) ? document.lines : [];
  const lines = sourceLines.map((line, index) => {
    const gross = lineTotal(line.qty3 || 0, line.unitPrice || 0);
    let discountAmount = 0;
    // Legacy rows may still carry a line discount; the M3 sheet writes none.
    if (line.discountType === 'percent') discountAmount = applyBasisPoints(gross, line.discountValue || 0);
    else if (line.discountType === 'amount') discountAmount = Math.trunc(line.discountValue || 0);
    discountAmount = clamp(discountAmount, 0, gross);
    return { ...line, index, gross, discountAmount, net: gross - discountAmount };
  });
  const subtotal = lines.reduce((sum, line) => sum + line.net, 0);
  const lineDiscountTotal = lines.reduce((sum, line) => sum + line.discountAmount, 0);
  const discount = document && document.invoiceDiscount ? document.invoiceDiscount : null;
  let invoiceDiscountAmount = 0;
  // M3 invoices carry one fixed EGP amount on the total. Percent stays readable for
  // records written before M3 and is never offered in the sheet again.
  if (discount && discount.type === 'percent') invoiceDiscountAmount = applyBasisPoints(subtotal, discount.value || 0);
  else if (discount && discount.type === 'amount') invoiceDiscountAmount = Math.trunc(discount.value || 0);
  invoiceDiscountAmount = clamp(invoiceDiscountAmount, 0, subtotal);
  const weights = {};
  lines.forEach((line) => {
    weights[String(line.index)] = line.net;
  });
  const shares = distributeProportionally(invoiceDiscountAmount, weights);
  const pricedLines = lines.map((line) => {
    const allocatedInvoiceDiscount = shares[String(line.index)] || 0;
    return { ...line, allocatedInvoiceDiscount, netAfterInvoiceDiscount: line.net - allocatedInvoiceDiscount };
  });
  return {
    lines: pricedLines,
    subtotal,
    lineDiscountTotal,
    invoiceDiscountAmount,
    discountTotal: lineDiscountTotal + invoiceDiscountAmount,
    total: subtotal - invoiceDiscountAmount,
    qty3Total: lines.reduce((sum, line) => sum + Math.trunc(line.qty3 || 0), 0),
  };
}

/**
 * The APPLIED amount of every supplier discount notice (إشعار خصم), per document
 * and per line — the same cap the stock replay applies: a notice draws only on
 * that supplier's net purchases of that item still undiscounted at its point in
 * the chronology (date, createdAt, id). A legacy notice written beyond its
 * eligible purchases (or dated before them, or naming an item that no longer
 * exists when `items` is given) applies only up to the eligible amount, so the
 * supplier balance, aging, statement and reports never invent the excess as a
 * benefit. Amounts only: quantity eligibility is a save-time refusal, and the
 * replay caps money the same way.
 *
 * A legacy notice can also be STRANDED after the fact: it was eligible when
 * issued, then a later purchase return took the goods (and their amount) back,
 * so refund + full discount would double-count. New saves that strand a
 * notice are refused (purchaseCreditExcess), but old data is capped here by
 * the FINAL net purchased amount of that supplier/item: total applied over
 * the whole book never exceeds final net, earliest notices keeping their
 * share first — the same order the save-time final-basis check flags them.
 * This one figure feeds the supplier balance, the stock replay, profit and
 * every report, so stock + customer − supplier = profit cannot drift apart
 * by the stranded excess.
 *
 * Historical readings pass a cutoff so a later stranding return does not
 * rewrite the past: `asOf` keeps only documents dated on/before that day
 * (the cap is then the net as of that day), `throughDocument` keeps the
 * chronology up to and including that document, `beforeDocument` strictly
 * before it. No cutoff = the whole book, the final-net cap above.
 * Returns Map(documentId -> { total, lines: Map(lineIndex -> applied) }).
 */
export function purchaseCreditApplied({ documents, items, asOf, throughDocument, beforeDocument } = {}) {
  const itemIds = Array.isArray(items) ? new Set(items.map((item) => item && item.id)) : null;
  const pools = new Map();
  const applied = new Map();
  const noticeLinesByPool = new Map();
  const keyOf = (document) => [String(document.date || ''), String(document.createdAt || ''), String(document.id)];
  const compareKey = (a, b) => (a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1)
    : a[1] !== b[1] ? (a[1] < b[1] ? -1 : 1)
      : (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0));
  const throughKey = throughDocument ? keyOf(throughDocument) : null;
  const beforeKey = beforeDocument ? keyOf(beforeDocument) : null;
  const ordered = (documents || [])
    .filter((document) => document && !document.deletedAt && document.status !== 'draft'
      && ['purchase', 'purchaseReturn', 'purchaseCredit'].includes(document.type)
      && (!asOf || String(document.date || '') <= asOf)
      && (!throughKey || compareKey(keyOf(document), throughKey) <= 0)
      && (!beforeKey || compareKey(keyOf(document), beforeKey) < 0))
    .slice()
    .sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1)
      : String(a.createdAt || '') !== String(b.createdAt || '')
        ? (String(a.createdAt || '') < String(b.createdAt || '') ? -1 : 1)
        : (String(a.id) < String(b.id) ? -1 : 1)));
  for (const document of ordered) {
    const totals = computeDocumentTotals(document);
    for (const line of totals.lines) {
      if (itemIds && !itemIds.has(line.itemId)) continue;
      const key = `${document.partyId}\u0000${line.itemId}`;
      if (!pools.has(key)) pools.set(key, { amount: 0, credited: 0 });
      const pool = pools.get(key);
      const net = Math.trunc(line.netAfterInvoiceDiscount || 0);
      if (document.type === 'purchase') pool.amount += net;
      else if (document.type === 'purchaseReturn') pool.amount -= net;
      else {
        const requested = Math.max(0, net);
        const lineApplied = Math.min(requested, Math.max(0, pool.amount - pool.credited));
        pool.credited += lineApplied;
        if (!applied.has(document.id)) applied.set(document.id, { total: 0, lines: new Map() });
        const entry = applied.get(document.id);
        entry.total += lineApplied;
        entry.lines.set(line.index, lineApplied);
        if (!noticeLinesByPool.has(key)) noticeLinesByPool.set(key, []);
        noticeLinesByPool.get(key).push({ documentId: document.id, index: line.index });
      }
    }
  }
  // Final-net cap for stranded legacy notices (see above): trim the excess
  // off the latest notices first by re-allocating the final net in
  // chronological order over what each line applied at its own moment.
  for (const [key, pool] of pools) {
    const finalNet = Math.max(0, pool.amount);
    if (pool.credited <= finalNet) continue;
    let remaining = finalNet;
    for (const ref of noticeLinesByPool.get(key) || []) {
      const entry = applied.get(ref.documentId);
      const was = entry.lines.get(ref.index) || 0;
      const now = Math.min(was, remaining);
      remaining -= now;
      if (now !== was) {
        entry.lines.set(ref.index, now);
        entry.total -= was - now;
      }
    }
  }
  return applied;
}

/**
 * How much the APPLIED amount of each notice dated BEFORE a period changed
 * DURING that period: applied as of the period end minus applied as of the
 * day before the period starts. A purchase return inside the period that
 * strands an earlier notice makes this negative (the trim); a later
 * purchase that un-strands one makes it positive again. Period readings
 * book a notice inside the period at its as-of-period-end amount, so
 * without this delta the return's period kept the full refund and return
 * gain while the earlier period kept the full discount — the two periods
 * summed past the whole book by the trim. Booking the delta in the period
 * where it happens (partySummary already did for the supplier balance)
 * makes any partition of the timeline sum to the whole book. No `from`
 * (the period reaches back to the start) or an empty range: no delta.
 * Returns Map(documentId -> { total, lines: Map(lineIndex ->
 * { before, end, delta }) }), only for notices whose applied amount moved.
 */
export function purchaseCreditPeriodDelta({ documents, items, from, to } = {}) {
  const deltas = new Map();
  if (!from || (to && String(from) > String(to))) return deltas;
  // Cheap exit for the common book: the applied amount of an earlier
  // notice can only move when a purchase or purchase return inside the
  // period moves its pool.
  let hasEarlierNotice = false;
  let hasPoolMovement = false;
  for (const document of documents || []) {
    if (!document || document.deletedAt || document.status === 'draft') continue;
    const date = String(document.date || '');
    if (document.type === 'purchaseCredit' && date < String(from)) hasEarlierNotice = true;
    if ((document.type === 'purchase' || document.type === 'purchaseReturn')
      && date >= String(from) && (!to || date <= String(to))) hasPoolMovement = true;
  }
  if (!hasEarlierNotice || !hasPoolMovement) return deltas;
  const dayBefore = (() => {
    const time = Date.parse(`${from}T00:00:00Z`);
    return Number.isFinite(time) ? new Date(time - DAY_MS).toISOString().slice(0, 10) : String(from);
  })();
  const appliedBefore = purchaseCreditApplied({ documents, items, asOf: dayBefore });
  const appliedEnd = purchaseCreditApplied({ documents, items, asOf: to || undefined });
  for (const document of documents || []) {
    if (!document || document.type !== 'purchaseCredit' || document.deletedAt
      || document.status === 'draft' || String(document.date || '') >= String(from)) continue;
    const beforeEntry = appliedBefore.get(document.id);
    const endEntry = appliedEnd.get(document.id);
    if (!beforeEntry && !endEntry) continue;
    const indexes = new Set([
      ...(beforeEntry ? beforeEntry.lines.keys() : []),
      ...(endEntry ? endEntry.lines.keys() : []),
    ]);
    const lines = new Map();
    let total = 0;
    for (const index of indexes) {
      const before = beforeEntry ? (beforeEntry.lines.get(index) || 0) : 0;
      const end = endEntry ? (endEntry.lines.get(index) || 0) : 0;
      if (end === before) continue;
      lines.set(index, { before, end, delta: end - before });
      total += end - before;
    }
    if (lines.size) deltas.set(document.id, { total, lines });
  }
  return deltas;
}

/**
 * The COGS share of a discount notice at a given applied amount, from the
 * split basis the stock replay recorded on the notice's doc-cost line
 * (on-hand vs net-purchased quantity and stock value at the notice moment).
 * Profit and item-profitability book the final-net applied amount normally;
 * a historical period ending before a stranding return books the applied
 * amount as of the period end, and its COGS share must be re-split at that
 * amount — scaling the final share would misstate it whenever the inventory
 * share was capped by the stock value. Lines recorded without the basis
 * (untracked items, older shapes) take the whole applied amount to COGS
 * when untracked, else scale the recorded share.
 */
export function purchaseCreditCogsShare(line, applied) {
  const amount = Math.max(0, Math.trunc(applied || 0));
  if (!line || amount === 0) return 0;
  if (line.noStock) return amount;
  if (Number.isInteger(line.creditNetPurchasedQty3) && line.creditNetPurchasedQty3 > 0) {
    const inventoryShare = mulDivRoundHalfUp(amount, Math.max(0, line.creditOnHandQty3 || 0),
      line.creditNetPurchasedQty3);
    const inventoryReduction = Math.min(Math.max(0, line.creditStockValueBefore || 0), inventoryShare);
    return amount - inventoryReduction;
  }
  const recordedApplied = Math.trunc(line.creditApplied || 0);
  if (recordedApplied > 0 && Number.isInteger(line.cogsReduction)) {
    return mulDivRoundHalfUp(line.cogsReduction, amount, recordedApplied);
  }
  return amount;
}

/** Which balance side a document moves, and its sign. `creditApplied` is the
 * applied (not written) total of a purchaseCredit, from purchaseCreditApplied;
 * without it the written total stands, as before. */
export function balanceEffect(document, creditApplied) {
  const totals = computeDocumentTotals(document);
  switch (document.type) {
    case 'sale':
      return { side: 'customer', amount: totals.total - Math.trunc(document.paidNow || 0) };
    case 'saleReturn':
      return { side: 'customer', amount: -totals.total + Math.trunc(document.paidNow || 0) };
    case 'compensation':
      return { side: 'customer', amount: -totals.total };
    case 'purchase':
      return { side: 'supplier', amount: totals.total - Math.trunc(document.paidNow || 0) };
    case 'purchaseReturn':
      return { side: 'supplier', amount: -totals.total + Math.trunc(document.paidNow || 0) };
    case 'purchaseCredit':
      return { side: 'supplier', amount: -(creditApplied === undefined ? totals.total : Math.trunc(creditApplied || 0)) };
    default:
      return { side: 'none', amount: 0 };
  }
}

export function isOpenInvoiceType(type) {
  return type === 'sale' || type === 'purchase';
}

/**
 * Whether a party has any live movement at all — a document, a voucher or an
 * opening balance on either side. This is the exact test the store applies
 * before refusing a division change (validation.partyDivisionHasMovements),
 * shared so the party editor can offer the division picker to an idle party
 * only and lock it, with that Arabic message, for a party with movements.
 * Deleted rows do not count, matching store.list().
 */
export function partyHasMovements(partyId, { documents = [], payments = [], openingBalances = [] } = {}) {
  const live = (rows) => (rows || []).some((row) => row && !row.deletedAt && row.partyId === partyId);
  return live(documents) || live(payments) || live(openingBalances);
}

/**
 * Party balances per role.
 * Customer = opening + sales - sale returns - compensations - paidNow(sales) + refunds - collections - discount.
 * Supplier = opening + purchases - purchase returns - purchase credits - paidNow(purchases) + refunds - payments - discount.
 * The two sides are never netted.
 */
export function computePartyBalances({ parties, openingBalances, documents, payments, items }, options = {}) {
  const result = new Map();
  const mode = normaliseChequeMode(options.chequeBalanceAt);
  const ensure = (partyId) => {
    if (!result.has(partyId)) {
      result.set(partyId, {
        partyId,
        customer: 0,
        supplier: 0,
        lastActivity: null,
        documentCount: 0,
        paymentCount: 0,
      });
    }
    return result.get(partyId);
  };
  for (const party of parties || []) ensure(party.id);
  for (const opening of openingBalances || []) {
    if (!isLiveRecord(opening)) continue;
    const entry = ensure(opening.partyId);
    if (opening.role === 'supplier') entry.supplier += Math.trunc(opening.amount || 0);
    else entry.customer += Math.trunc(opening.amount || 0);
  }
  const creditApplied = purchaseCreditApplied({ documents, items });
  for (const document of documents || []) {
    if (!isLiveDocument(document)) continue;
    const entry = ensure(document.partyId);
    const effect = balanceEffect(document,
      document.type === 'purchaseCredit' ? (creditApplied.get(document.id) || { total: 0 }).total : undefined);
    if (effect.side === 'customer') entry.customer += effect.amount;
    if (effect.side === 'supplier') entry.supplier += effect.amount;
    entry.documentCount += 1;
    if (!entry.lastActivity || document.date > entry.lastActivity) entry.lastActivity = document.date;
  }
  for (const payment of payments || []) {
    if (!isLiveRecord(payment)) continue;
    const entry = ensure(payment.partyId);
    const amount = Math.trunc(payment.amount || 0);
    const discount = Math.trunc(payment.discount || 0);
    // Whole-book net of the dated movements: a bounced cheque settles and
    // reverses (net 0), a cleared one counts in clearing mode whenever it
    // cleared — the same final figure as before, on the C5 chronology.
    const counts = paymentPartyNetSign(payment, mode) > 0;
    if (payment.role === 'customer') {
      if (counts) entry.customer += payment.direction === 'out' ? amount : -(amount + discount);
    } else if (payment.role === 'supplier') {
      if (counts) entry.supplier += payment.direction === 'in' ? amount : -(amount + discount);
    }
    entry.paymentCount += 1;
    for (const movement of paymentPartyMovements(payment, mode)) {
      if (movement.date && (!entry.lastActivity || movement.date > entry.lastActivity)) {
        entry.lastActivity = movement.date;
      }
    }
  }
  return result;
}

/** Aging buckets: not due, 1-7, 8-30, 31-60, 61+ days overdue. */
export function bucketFor(daysOverdue) {
  // A corrupt dueDate yields NaN, which used to fall through every comparison
  // into d61plus; an unreadable date is not evidence of old debt.
  if (!Number.isFinite(daysOverdue) || daysOverdue <= 0) return 'notDue';
  if (daysOverdue <= 7) return 'd1_7';
  if (daysOverdue <= 30) return 'd8_30';
  if (daysOverdue <= 60) return 'd31_60';
  return 'd61plus';
}

export const AGING_BUCKETS = ['notDue', 'd1_7', 'd8_30', 'd31_60', 'd61plus'];

/**
 * Aging for one party and role. Unallocated credit is applied to the oldest open
 * invoices first (FIFO). The opening balance is treated as the oldest open item.
 */
/**
 * How much of each invoice has been settled by payment allocations, from live payments only.
 * This is what the invoice's «المتبقي» is measured against: a voucher that points at an
 * invoice settles it, and deleting that voucher gives the amount back.
 */
/**
 * Whether a voucher's money settles debt on its role's side: a customer
 * collection (in) or a supplier payment (out). The opposite direction is a
 * refund — money handed back — and allocations written on it settle nothing.
 * A legacy voucher with no role recorded keeps the old reading (it settles),
 * because the balance already ignores it and its invoice remaining was
 * always read this way.
 */
export function paymentSettles(payment) {
  if (!payment) return false;
  if (payment.role === 'customer') return payment.direction === 'in';
  if (payment.role === 'supplier') return payment.direction === 'out';
  return true;
}

/**
 * The four voucher kinds the book supports (F-20): a customer collection,
 * a supplier payment, and the two refunds — cash handed back to a customer
 * (customer/out) and cash recovered from a supplier (supplier/in). The
 * engine always supported all four; the voucher sheet only offered two.
 */
export function paymentKind(payment) {
  if (!payment) return null;
  if (payment.role === 'customer') return payment.direction === 'out' ? 'customerOut' : 'customerIn';
  if (payment.role === 'supplier') return payment.direction === 'in' ? 'supplierIn' : 'supplierOut';
  return payment.direction === 'out' ? 'supplierOut' : 'customerIn';
}

/**
 * The allocations of one voucher that can actually settle, in stored order.
 * Legacy data can carry anomalous allocations — pointed beyond the
 * voucher's own value (amount + settlement discount), or written on a
 * refund voucher — and counting them whole invented settlement money that
 * never arrived: aging read 700 where the balance was 900 (a 100 voucher
 * pointed 300 at a 1,000 invoice), and a refund voucher pointed at an
 * invoice closed it while handing the money back. The excess is not money,
 * so it settles nothing here; checkIntegrity and the store validator flag
 * the rows themselves so they are fixed, not silently absorbed.
 */
export function effectiveAllocations(payment) {
  const rows = [];
  if (!payment || !Array.isArray(payment.allocations)) return rows;
  let budget = paymentSettles(payment)
    ? Math.max(0, Math.trunc(payment.amount || 0) + Math.trunc(payment.discount || 0))
    : 0;
  for (const allocation of payment.allocations) {
    const amount = Math.trunc((allocation && allocation.amount) || 0);
    if (!allocation || !allocation.documentId || amount <= 0) continue;
    const effective = Math.min(amount, budget);
    budget -= effective;
    if (effective > 0) rows.push({ documentId: allocation.documentId, amount: effective });
  }
  return rows;
}

export function allocationsByDocument(payments, options = {}) {
  const mode = normaliseChequeMode(options.chequeBalanceAt);
  // When the caller passes the book (`options.documents`), an allocation
  // only settles an invoice of the SAME party (H3): editing an invoice's
  // party used to leave the old party's voucher settling it, reading
  // «مسددة» while aging showed it open. A target outside the passed book
  // cannot be party-checked and keeps its entry, as before.
  const documentById = Array.isArray(options.documents)
    ? new Map(options.documents.filter(isLiveDocument).map((document) => [document.id, document]))
    : null;
  const map = new Map();
  for (const payment of payments || []) {
    if (!isLiveRecord(payment)) continue;
    // the same dated rule that decides whether a voucher counts for the
    // party balance decides whether its allocation settles an invoice at
    // the cutoff: a pending cheque in «عند التحصيل» does neither, a
    // cleared one settles from clearedDate, a bounced one stops settling
    // on its bounce day (options.asOf; no cutoff = whole book).
    if (paymentPartyNetSign(payment, mode, options.asOf) <= 0) continue;
    for (const allocation of effectiveAllocations(payment)) {
      const target = documentById ? documentById.get(allocation.documentId) : null;
      if (target && target.partyId !== payment.partyId) continue;
      map.set(allocation.documentId, (map.get(allocation.documentId) || 0) + allocation.amount);
    }
  }
  return map;
}

/**
 * Anomalous allocations in a book, one entry per defect: pointed beyond the
 * voucher's value, written on a refund voucher, a non-positive or
 * non-integer amount, a missing target, a target belonging to another
 * party, or a target that is not an invoice of the voucher's side (a
 * return, a compensation, a discount notice, the other side's invoice).
 * Read-only: the integrity check reports these and the store validator
 * refuses to write new ones; the readings above cap them so no equation
 * breaks while they sit in old data. A voucher with no role recorded is
 * only checked for shape and value — its side is unknown, so no target
 * verdict is invented for it.
 */
export function allocationAnomalies({ documents, payments, checkTargets = true } = {}) {
  const documentById = new Map((documents || [])
    .filter((document) => document && !document.deletedAt)
    .map((document) => [document.id, document]));
  const anomalies = [];
  for (const payment of payments || []) {
    if (!payment || payment.deletedAt) continue;
    const allocations = payment.allocations;
    if (allocations === undefined || allocations === null) continue;
    const label = payment.number || payment.id || '';
    if (!Array.isArray(allocations)) {
      anomalies.push({ paymentId: payment.id, paymentNumber: label, kind: 'not-array' });
      continue;
    }
    if (!allocations.length) continue;
    const settles = payment.role === 'customer' || payment.role === 'supplier'
      ? paymentSettles(payment) : null;
    if (settles === false) {
      anomalies.push({ paymentId: payment.id, paymentNumber: label, kind: 'on-refund' });
    }
    let pointed = 0;
    for (const allocation of allocations) {
      if (!allocation || !allocation.documentId
        || !Number.isInteger(allocation.amount) || allocation.amount <= 0) {
        anomalies.push({ paymentId: payment.id, paymentNumber: label, kind: 'bad-amount' });
        continue;
      }
      pointed += allocation.amount;
      if (!checkTargets) continue;
      const target = documentById.get(allocation.documentId);
      if (!target) {
        anomalies.push({
          paymentId: payment.id, paymentNumber: label, kind: 'target-missing',
          documentId: allocation.documentId, amount: allocation.amount,
        });
        continue;
      }
      if (target.partyId !== payment.partyId) {
        anomalies.push({
          paymentId: payment.id, paymentNumber: label, kind: 'target-other-party',
          documentId: target.id, documentNumber: target.number || '', amount: allocation.amount,
        });
        continue;
      }
      const wantedType = payment.role === 'customer' ? 'sale'
        : payment.role === 'supplier' ? 'purchase' : null;
      if (wantedType && target.type !== wantedType) {
        anomalies.push({
          paymentId: payment.id, paymentNumber: label, kind: 'target-wrong-type',
          documentId: target.id, documentNumber: target.number || '', amount: allocation.amount,
        });
      }
    }
    const value = Math.trunc(payment.amount || 0) + Math.trunc(payment.discount || 0);
    if (settles !== false && pointed > Math.max(0, value)) {
      anomalies.push({
        paymentId: payment.id, paymentNumber: label, kind: 'exceeds-voucher',
        pointed, value: Math.max(0, value),
      });
    }
  }
  return anomalies;
}

/**
 * Spreads a voucher amount over open invoices, oldest first, never beyond an invoice's own
 * remaining and never beyond the amount. Any leftover stays unallocated.
 */
/** The invoice's own sequence: the digits at the end of its number, e.g. FD-S-A-0012 -> 12. */
function numberSequence(item) {
  const match = String((item && item.number) || '').match(/(\d+)\s*$/);
  return match ? Number(match[1]) : Number.POSITIVE_INFINITY;
}

/**
 * Oldest invoice first, then the invoice's own number sequence. Never the record id: an id is
 * an accident of when the row was written, so sorting by it hands the oldest debt to whichever
 * invoice happened to be created last.
 */
export function compareOpenItems(a, b) {
  const dateA = String((a && a.date) || '');
  const dateB = String((b && b.date) || '');
  if (dateA !== dateB) return dateA < dateB ? -1 : 1;
  const seqA = numberSequence(a);
  const seqB = numberSequence(b);
  if (seqA !== seqB) return seqA < seqB ? -1 : 1;
  const numA = String((a && a.number) || '');
  const numB = String((b && b.number) || '');
  if (numA !== numB) return numA < numB ? -1 : 1;
  return 0;
}

/**
 * How much of a new auto-allocation must stay unallocated against the
 * opening balance before any invoice is pointed at. Allocations cannot
 * name the opening balance as a document, so oldest-first is honoured by
 * reserving its still-open amount: a 10,000 collection against a 10,000
 * opening and a fresh 10,000 invoice covers the opening, and pointing it
 * at the invoice instead left the opening «overdue 91 days» forever while
 * the party had in fact paid. `standingCredit` is credit already on the
 * account covering that opening in the aging reading (the caller says
 * how much of it is not the money being spread right now); it is spent
 * against the opening items first so the reserve is never taken twice.
 */
export function openingAllocationReserve(aging, standingCredit) {
  let credit = Math.max(0, Math.trunc(
    standingCredit === undefined ? (aging && aging.creditRemaining) : standingCredit) || 0);
  let reserve = 0;
  for (const item of (aging && aging.items) || []) {
    if (item.kind !== 'opening') continue;
    const uncovered = Math.max(0, Math.trunc(item.remaining || 0));
    const covered = Math.min(credit, uncovered);
    credit -= covered;
    reserve += uncovered - covered;
  }
  return reserve;
}

export function autoAllocate(openItems, amount, reserve = 0) {
  let left = Math.max(0, Math.trunc(amount || 0) - Math.max(0, Math.trunc(reserve || 0)));
  const rows = [];
  const ordered = [...(openItems || [])].sort(compareOpenItems);
  for (const item of ordered) {
    if (left <= 0) break;
    const take = Math.min(left, Math.max(0, Math.trunc(item.remaining || 0)));
    if (take <= 0) continue;
    rows.push({ documentId: item.documentId, amount: take });
    left -= take;
  }
  return rows;
}

/**
 * THE one source of «كم بقي على هذه الفاتورة»: total − paidNow − every live allocation
 * pointing at it. Every screen that names an invoice reads this; the party's unallocated
 * credit is a separate number and never silently settles an invoice.
 */
export function documentRemaining(document, payments, options = {}) {
  const totals = computeDocumentTotals(document);
  // Callers in a loop may pass a ready allocationsByDocument(payments, options)
  // map instead of rescanning every payment per invoice.
  const allocatedMap = options.allocatedMap
    || allocationsByDocument(payments, { ...options, documents: options.documents || [document] });
  const allocated = allocatedMap.get(document.id) || 0;
  const paidNow = Math.trunc(document.paidNow || 0);
  return { total: totals.total, paidNow, allocated, remaining: totals.total - paidNow - allocated };
}

/**
 * Return credit standing next to one invoice, for display only — it changes no
 * balance and invents no allocation. A return linked to this invoice
 * (sourceDocumentId) still owed back to the party is `linked`; returns of the
 * same party/division with no source invoice are `unallocated`: they already
 * reduce the party's whole balance, so an invoice screen that shows only its
 * own «المتبقي» reads higher than what the party actually owes. Naming both
 * lines is what keeps the invoice paper honest without reallocating anything.
 * Credit per return = its total − refunded now − vouchers pointed at it,
 * floored at zero, deleted returns excluded.
 */
export function documentReturnCredit(document, documents, payments, options = {}) {
  const returnType = document.type === 'sale' ? 'saleReturn'
    : document.type === 'purchase' ? 'purchaseReturn' : null;
  if (!returnType) return { linked: 0, unallocated: 0 };
  const allocated = options.allocatedMap
    || allocationsByDocument(payments, { ...options, documents: options.documents || documents });
  let linked = 0;
  let unallocated = 0;
  for (const row of documents || []) {
    if (!isLiveDocument(row) || row.type !== returnType) continue;
    if (row.partyId !== document.partyId || row.division !== document.division) continue;
    const totals = computeDocumentTotals(row);
    const credit = Math.max(0, totals.total - Math.trunc(row.paidNow || 0) - (allocated.get(row.id) || 0));
    if (!credit) continue;
    if (row.sourceDocumentId === document.id) linked += credit;
    else if (!row.sourceDocumentId) unallocated += credit;
  }
  return { linked, unallocated };
}

/**
 * Linked-return credit APPLIED per invoice, for a whole list at once
 * (P1-01): Map(documentId -> credit deducted from that invoice's
 * «المتبقي»). The invoice list and its Excel deduct this — a fully
 * settled invoice with a linked return read as a red debt before, because
 * only the detail screen netted the return. Same raw credit definition
 * as documentReturnCredit().linked: return total − refunded now −
 * vouchers pointed at the return, floored at zero; a return whose
 * party/division does not match its source invoice credits nothing.
 *
 * The raw credit is applied to its own invoice only up to what that
 * invoice still owes (total − paidNow − allocations). Any excess — the
 * classic case is a return against an invoice already paid in full —
 * is party credit and carries forward, oldest first, to the same
 * party's later invoices of the same type and division, each capped at
 * its own remaining. Before this, the excess stayed trapped on the paid
 * invoice: it showed remaining −4,000 and «settled 14,000» on a 10,000
 * invoice while the next invoice showed a red +4,000 forever, although
 * the party balance was 0. Excess beyond every later invoice stays
 * unapplied party credit; no invoice here ever reads negative.
 */
export function linkedReturnCreditByDocument(documents, payments, options = {}) {
  const allocated = options.allocatedMap
    || allocationsByDocument(payments, { ...options, documents: options.documents || documents });
  const live = (documents || []).filter(isLiveDocument);
  const byId = new Map(live.map((document) => [document.id, document]));
  const rawBySource = new Map();
  for (const row of live) {
    if (!row.sourceDocumentId) continue;
    const returnType = row.type === 'saleReturn' ? 'sale'
      : row.type === 'purchaseReturn' ? 'purchase' : null;
    if (!returnType) continue;
    const source = byId.get(row.sourceDocumentId);
    if (!source || source.type !== returnType
      || source.partyId !== row.partyId || source.division !== row.division) continue;
    const totals = computeDocumentTotals(row);
    const credit = Math.max(0,
      totals.total - Math.trunc(row.paidNow || 0) - (allocated.get(row.id) || 0));
    if (credit) rawBySource.set(source.id, (rawBySource.get(source.id) || 0) + credit);
  }
  const map = new Map();
  if (!rawBySource.size) return map;
  const chronological = (a, b) => compareChronological(a, b) || compareOpenItems(a, b);
  const invoices = live
    .filter((document) => document.type === 'sale' || document.type === 'purchase')
    .sort(chronological);
  const position = new Map(invoices.map((document, index) => [document.id, index]));
  const capacityOf = (invoice) => Math.max(0,
    computeDocumentTotals(invoice).total - Math.trunc(invoice.paidNow || 0)
    - (allocated.get(invoice.id) || 0) - (map.get(invoice.id) || 0));
  const sources = [...rawBySource.keys()]
    .map((id) => byId.get(id))
    .sort(chronological);
  for (const source of sources) {
    let left = rawBySource.get(source.id) || 0;
    const own = Math.min(left, capacityOf(source));
    if (own > 0) {
      map.set(source.id, (map.get(source.id) || 0) + own);
      left -= own;
    }
    if (left <= 0) continue;
    for (const invoice of invoices) {
      if (left <= 0) break;
      if (position.get(invoice.id) <= position.get(source.id)) continue;
      if (invoice.type !== source.type || invoice.partyId !== source.partyId
        || invoice.division !== source.division) continue;
      const take = Math.min(left, capacityOf(invoice));
      if (take <= 0) continue;
      map.set(invoice.id, (map.get(invoice.id) || 0) + take);
      left -= take;
    }
  }
  return map;
}

/**
 * A real book can already hold money that was collected but never pointed at an invoice, while
 * the invoices it belongs to still show as owing. This builds the ordinary allocations that
 * would settle those invoices oldest-first, payment by payment. It changes nothing: the caller
 * shows it, the user applies it. No migration ever runs this on its own.
 */
/**
 * A voucher's allocations in one canonical form: one row per invoice, amounts summed, sorted by
 * invoice. The same money always compares equal, whatever order or split it was written in, and
 * a different invoice or a different amount never does.
 */
export function canonicalAllocations(rows) {
  const byDocument = new Map();
  for (const row of rows || []) {
    if (!row || !row.documentId) continue;
    const amount = Math.trunc(row.amount || 0);
    if (amount <= 0) continue;
    byDocument.set(row.documentId, (byDocument.get(row.documentId) || 0) + amount);
  }
  return [...byDocument.entries()]
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
    .map(([documentId, amount]) => ({ documentId, amount }));
}

export function planAllocationRepair({ partyId, role, documents, payments, openingBalances, asOf, items }, options = {}) {
  const mode = normaliseChequeMode(options.chequeBalanceAt);
  const aging = computeAging({ partyId, role, documents, payments, openingBalances, asOf, items }, options);
  const open = aging.items
    .filter((item) => item.kind === 'document')
    // Gross remaining: aging may already have netted unallocated credit
    // against this invoice oldest-first (compound refund case), but the
    // voucher itself is still unpointed — spreading it onto the invoice
    // is exactly the repair, so the plan reads what the invoice can absorb.
    .map((item) => ({
      documentId: item.documentId, number: item.number, date: item.date,
      remaining: item.grossRemaining ?? item.remaining,
    }))
    .sort(compareOpenItems);
  const openBefore = open.reduce((sum, item) => sum + item.remaining, 0);
  const money = [];
  for (const payment of payments || []) {
    if (!isLiveRecord(payment) || payment.partyId !== partyId || payment.role !== role) continue;
    // CRIT-07: a settled cheque's allocations are frozen paper (C6); the
    // repair tool must never plan a write the server will refuse.
    if (isChequePayment(payment) && ['cleared', 'bounced', 'cancelled'].includes(chequeStatus(payment))) continue;
    // only money that actually came in against this role's side of the account can be spread
    const reduces = role === 'customer' ? payment.direction === 'in' : payment.direction === 'out';
    if (!reduces) continue;
    // Settled at the reading date on the C5 chronology: a cheque cleared
    // after asOf (clearing mode) or bounced by asOf spreads nothing here.
    if (paymentPartyNetSign(payment, mode, asOf) <= 0) continue;
    const settledOn = (paymentPartyMovements(payment, mode).find((row) => row.sign > 0) || {}).date
      || payment.date || '';
    const existing = canonicalAllocations(payment.allocations);
    const pointed = existing.reduce((sum, row) => sum + row.amount, 0);
    // The settlement discount settles debt exactly like the cash on a
    // reducing voucher (computePartyBalances / computeAging both count
    // amount + discount), so it is distributable too: 900 + 100 closes a
    // 1,000 invoice. Spreading only the amount left it open by the discount.
    const free = Math.max(0, Math.trunc(payment.amount || 0)
      + Math.trunc(payment.discount || 0) - pointed);
    if (free <= 0) continue;
    money.push({
      paymentId: payment.id,
      // the revision the plan was built from: a preview is only good for the rows it read
      rev: Math.trunc(payment.rev || 0),
      number: payment.number || '',
      date: settledOn,
      createdAt: String(payment.createdAt || ''),
      free,
      existing,
    });
  }
  // Chronological like every other ledger reading (date, createdAt), with the
  // id as the final tiebreak so same-instant vouchers spread deterministically.
  money.sort((a, b) => compareChronological(a, b)
    || (String(a.paymentId) < String(b.paymentId) ? -1 : String(a.paymentId) > String(b.paymentId) ? 1 : 0));
  // Oldest first includes the opening balance: allocations cannot name
  // it, so the first money stays unallocated against it and only the
  // excess is pointed at invoices. Credit already standing on the
  // account that is NOT this free money (an excess allocation, a
  // negative opening) already covers the opening in the aging reading,
  // so it is spent first and the reserve is never taken twice.
  const freeTotal = money.reduce((sum, payment) => sum + payment.free, 0);
  const standingCredit = Math.max(0, Math.trunc(aging.creditRemaining || 0) - freeTotal);
  const openingReserved = Math.min(freeTotal, openingAllocationReserve(aging, standingCredit));
  let reserveLeft = openingReserved;
  const rows = [];
  let left = 0;
  for (const payment of money) {
    let available = payment.free;
    const reserved = Math.min(available, reserveLeft);
    reserveLeft -= reserved;
    available -= reserved;
    const allocations = [];
    for (const invoice of open) {
      if (available <= 0) break;
      if (invoice.remaining <= 0) continue;
      const take = Math.min(available, invoice.remaining);
      allocations.push({ documentId: invoice.documentId, number: invoice.number, date: invoice.date, amount: take });
      invoice.remaining -= take;
      available -= take;
    }
    if (allocations.length === 0) {
      left += payment.free;
      continue;
    }
    rows.push({
      ...payment,
      allocations,
      applied: allocations.reduce((sum, row) => sum + row.amount, 0),
    });
    left += available + reserved;
  }
  return {
    rows,
    totalToApply: rows.reduce((sum, row) => sum + row.applied, 0),
    invoiceCount: new Set(rows.flatMap((row) => row.allocations.map((allocation) => allocation.documentId))).size,
    openBefore,
    openAfter: open.reduce((sum, item) => sum + Math.max(0, item.remaining), 0),
    unallocatedBefore: freeTotal,
    unallocatedAfter: left,
    openingReserved,
  };
}

/**
 * The same repair as planAllocationRepair, for every party and both roles at once — what the
 * owner needs after an import whose vouchers carry no allocations. Pure: it reads and returns
 * a plan, it never writes. The screen shows this plan and writes only when he presses.
 */
export function planBulkAllocationRepair({ parties, documents, payments, openingBalances, asOf, allow, items }, options = {}) {
  const rows = [];
  const byParty = [];
  let openBefore = 0;
  let openAfter = 0;
  let unallocatedBefore = 0;
  let unallocatedAfter = 0;
  let totalToApply = 0;
  let openingReserved = 0;
  const invoiceIds = new Set();
  for (const party of parties || []) {
    for (const role of ['customer', 'supplier']) {
      // A user who may not collect for this division, or may not pay for it, must not have
      // that side of the book moved — not in the preview and not in the write.
      if (typeof allow === 'function' && !allow(party, role)) continue;
      const plan = planAllocationRepair({ partyId: party.id, role, documents, payments, openingBalances, asOf, items }, options);
      // Counted even when nothing is pointed: money held against an
      // opening balance is a deliberate outcome of the plan, not a gap.
      openingReserved += plan.openingReserved || 0;
      if (plan.rows.length === 0) continue;
      rows.push(...plan.rows);
      byParty.push({
        partyId: party.id,
        name: party.name,
        role,
        paymentCount: plan.rows.length,
        applied: plan.totalToApply,
        invoiceCount: plan.invoiceCount,
      });
      openBefore += plan.openBefore;
      openAfter += plan.openAfter;
      unallocatedBefore += plan.unallocatedBefore;
      unallocatedAfter += plan.unallocatedAfter;
      totalToApply += plan.totalToApply;
      for (const row of plan.rows) {
        for (const allocation of row.allocations) invoiceIds.add(allocation.documentId);
      }
    }
  }
  byParty.sort((left, right) => right.applied - left.applied);
  return {
    rows,
    byParty,
    totalToApply,
    paymentCount: rows.length,
    invoiceCount: invoiceIds.size,
    openBefore,
    openAfter,
    unallocatedBefore,
    unallocatedAfter,
    openingReserved,
  };
}

export function computeAging({ partyId, role, documents, payments, openingBalances, asOf, items: itemRows, partyDivision }, options = {}) {
  const asOfTime = new Date(`${asOf || localToday()}T00:00:00Z`).getTime();
  const mode = normaliseChequeMode(options.chequeBalanceAt);
  const type = role === 'supplier' ? 'purchase' : 'sale';
  const items = [];
  const asOfDate = String(asOf || localToday());
  // Whole-party reading, division attribution: allocations and credit
  // documents are read across every division of the party (a voucher or a
  // return booked in one division settles an invoice booked in another),
  // and each open item keeps the division of the invoice/opening it came
  // from, so a division report is a slice of this one reading — never a
  // re-run on division-filtered records, which dropped the cross-division
  // settlement from the invoice's division and counted it again as credit
  // in the voucher's. Legacy records with no division of their own fall
  // back to the party's current division when the caller knows it.
  const divisionOf = (record) => (record && record.division) || partyDivision || null;
  const documentById = new Map((documents || []).map((document) => [document.id, document]));
  // Signed party credit by the division it was booked in: positive is
  // credit held for the party, negative (a refund, an over-refunded
  // return) re-opens debt in its own division even when another
  // division's credit covers it at party level. Entries keep their
  // source date/number: a refund debt AGES from the day the money was
  // handed back, it is not born «not due» on the day of the reading.
  const creditEntries = [];
  const addCredit = (division, amount, source = {}) => {
    if (!amount) return;
    creditEntries.push({ division, amount, ...source });
  };
  // a voucher that names an invoice settles it explicitly; only the rest of the voucher is
  // free credit to spread oldest-first
  const allocated = new Map();
  const allocatedOfPayment = new Map();
  const allocationSources = [];
  for (const payment of payments || []) {
    if (!isLiveRecord(payment) || payment.partyId !== partyId || payment.role !== role) continue;
    let pointed = 0;
    // Dated settlement (C5): in clearing mode the allocation settles from
    // clearedDate, not the day the paper arrived; in receipt mode a
    // bounced cheque's allocation stands until its bounce day.
    const counted = paymentPartyNetSign(payment, mode, asOfDate) > 0;
    // Effective allocations only: a legacy voucher pointed beyond its own
    // value, or a refund voucher carrying allocations, must not invent
    // settlement — total - creditRemaining = balance has to hold even on
    // anomalous old data (the rows are flagged, not absorbed, elsewhere).
    for (const allocation of effectiveAllocations(payment)) {
      if (counted) {
        allocated.set(allocation.documentId, (allocated.get(allocation.documentId) || 0) + allocation.amount);
        allocationSources.push({ documentId: allocation.documentId, amount: allocation.amount, division: divisionOf(payment) });
      }
      pointed += allocation.amount;
    }
    allocatedOfPayment.set(payment.id, pointed);
  }
  // Every opening row counts: a merge/restore can leave two rows for the same
  // party and role, and the balance sums them all — aging must too. A row
  // with an explicit date counts from that date (a future-dated opening
  // stays out of a historical reading); a row with none is brought forward
  // from before every movement whenever it was typed in (H6), so it counts
  // at every cutoff exactly as in summary and statement.
  const openings = (openingBalances || []).filter((row) => isLiveRecord(row)
    && row.partyId === partyId && row.role === role && openingCountsAt(row, asOfDate));
  for (const opening of openings) {
    if (Math.trunc(opening.amount || 0) <= 0) continue;
    // An opening balance ages from its recorded date, else the CAIRO day it
    // was entered — never 1970, and never yesterday for a 00:30 entry.
    const openingDate = openingBalanceDate(opening) || asOfDate;
    items.push({
      kind: 'opening',
      division: divisionOf(opening),
      documentId: opening.id,
      number: null,
      date: openingDate,
      dueDate: openingDate,
      total: Math.trunc(opening.amount),
      paid: 0,
      remaining: Math.trunc(opening.amount),
    });
  }
  for (const document of documents || []) {
    if (!isLiveDocument(document) || document.partyId !== partyId || document.type !== type) continue;
    if (String(document.date || '') > asOfDate) continue;
    const totals = computeDocumentTotals(document);
    // An allocation can outlive the invoice it pointed at (the invoice was later
    // edited down): cap it at what the invoice can still absorb and let the
    // excess fall back to party credit instead of vanishing.
    const absorbable = Math.max(0, totals.total - Math.trunc(document.paidNow || 0));
    const applied = Math.min(allocated.get(document.id) || 0, absorbable);
    // Excess pointed at this invoice stays with the invoice's division:
    // the money was pointed here, whichever division the voucher sits in.
    addCredit(divisionOf(document), (allocated.get(document.id) || 0) - applied);
    const paid = Math.trunc(document.paidNow || 0) + applied;
    items.push({
      kind: 'document',
      division: divisionOf(document),
      documentId: document.id,
      number: document.number,
      date: document.date,
      dueDate: document.dueDate || document.date,
      total: totals.total,
      paid,
      remaining: totals.total - paid,
    });
  }
  // The opening balance is the oldest open item (brought forward), ahead
  // of every invoice however old — document credit nets against it first.
  items.sort((a, b) => (a.kind === 'opening') === (b.kind === 'opening')
    ? compareOpenItems(a, b)
    : (a.kind === 'opening' ? -1 : 1));
  // Allocations pointing at a document that is not in the book (deleted or
  // never arrived) still settled money against the party balance; their whole
  // amount is excess credit here, or aging overstates the debt by that much.
  const seenDocumentIds = new Set(items.filter((item) => item.kind === 'document').map((item) => item.documentId));
  for (const source of allocationSources) {
    if (!seenDocumentIds.has(source.documentId)) addCredit(source.division, source.amount);
  }
  // A negative opening balance is money held for the party: credit, not debt.
  for (const opening of openings) {
    if (Math.trunc(opening.amount || 0) < 0) addCredit(divisionOf(opening), -Math.trunc(opening.amount));
  }
  // paidNow beyond an invoice total is party credit too, never lost.
  for (const item of items) {
    if (item.remaining < 0) addCredit(item.division, -item.remaining);
  }
  for (const payment of payments || []) {
    if (!isLiveRecord(payment) || payment.partyId !== partyId || payment.role !== role) continue;
    // Dated settlement (C5), as in the allocation pass above.
    if (paymentPartyNetSign(payment, mode, asOfDate) <= 0) continue;
    const settledOn = (paymentPartyMovements(payment, mode).find((row) => row.sign > 0) || {}).date
      || payment.date || '';
    const isCredit = role === 'customer' ? payment.direction === 'in' : payment.direction === 'out';
    // The settlement discount only settles debt on the credit side (a customer
    // collection / a supplier payment) — computePartyBalances ignores it on a
    // refund voucher, so aging must too, or the two totals drift apart.
    const amount = Math.max(0, Math.trunc(payment.amount || 0)
      + (isCredit ? Math.trunc(payment.discount || 0) : 0)
      - (allocatedOfPayment.get(payment.id) || 0));
    // Unpointed money sits in the voucher's division; a legacy voucher
    // with none belongs to the division of the invoice it pointed at.
    let paymentDivision = divisionOf(payment);
    if (!payment.division) {
      for (const allocation of payment.allocations || []) {
        const target = allocation && documentById.get(allocation.documentId);
        if (target && target.division) { paymentDivision = target.division; break; }
      }
    }
    addCredit(paymentDivision, isCredit ? amount : -amount, isCredit ? {} : {
      date: String(settledOn || '').slice(0, 10) || asOfDate,
      number: payment.number || null,
      sourceKind: 'refundVoucher',
      paymentId: payment.id,
    });
  }
  // An invoice is settled by money pointed at it, not by leftover credit: the party's
  // unallocated credit stays a party-level number (creditRemaining) so that the invoice's
  // «المتبقي» is the same figure on every screen.
  // Document credits are different from payment credit: a sale/purchase return (or a
  // compensation / purchase credit) cancels debt itself, so aging nets it against the
  // oldest open items FIFO. Without this the aging table kept showing the pre-return
  // balance while the party balance had already moved. Any excess beyond the open
  // items joins creditRemaining so aging.total - creditRemaining still equals the
  // party balance. This only shapes the aging view; documentRemaining is untouched.
  const creditTypes = role === 'supplier' ? ['purchaseReturn', 'purchaseCredit'] : ['saleReturn', 'compensation'];
  // A legacy notice beyond its eligible purchases settles only what applied:
  // aging must tie to the supplier balance, which counts the applied amount.
  // Historical aging caps by the net AS OF asOf: a stranding return dated
  // after asOf had not happened yet in that reading, so it must not trim
  // the notice there (the whole-book final cap read 950 where the balance
  // on that day was 900).
  const creditApplied = role === 'supplier'
    ? purchaseCreditApplied({ documents, items: itemRows || options.items, asOf: asOfDate })
    : null;
  let documentCredit = 0;
  const creditContributions = [];
  for (const document of documents || []) {
    if (!isLiveDocument(document) || document.partyId !== partyId || !creditTypes.includes(document.type)) continue;
    if (String(document.date || '') > asOfDate) continue;
    const totals = computeDocumentTotals(document);
    const refunded = document.type === 'saleReturn' || document.type === 'purchaseReturn'
      ? Math.trunc(document.paidNow || 0)
      : 0;
    // Signed: refunding more than the return total (paidNow above it) is a
    // debit back to the party, not zero — clamping it broke the equation.
    const contribution = (document.type === 'purchaseCredit'
      ? (creditApplied.get(document.id) || { total: 0 }).total
      : totals.total) - refunded;
    documentCredit += contribution;
    creditContributions.push({
      division: divisionOf(document), amount: contribution,
      // The gross the summary's returns column carries: a return's total
      // (its refunded paidNow rides the same settlement path), a notice's
      // applied amount.
      gross: document.type === 'purchaseCredit'
        ? (creditApplied.get(document.id) || { total: 0 }).total
        : totals.total,
      date: document.date, createdAt: document.createdAt, id: document.id,
      number: document.number || null,
    });
  }
  // Where the document credit landed, in order: the FIFO-consumed part in
  // each open item's division first, then the leftover in the credit
  // documents' own divisions. The party summary attributes its returns
  // column along these segments, so its division ending is this reading's
  // slice — settlement follows the invoice, not the return's booking.
  const creditSegments = [];
  let creditLeft = documentCredit;
  for (const item of items) {
    if (creditLeft <= 0) break;
    if (item.remaining <= 0) continue;
    const take = Math.min(creditLeft, item.remaining);
    item.remaining -= take;
    item.returnApplied = take;
    creditSegments.push({ division: item.division, amount: take });
    creditLeft -= take;
  }
  // Only the leftover is party credit: the part the FIFO pass consumed
  // already reduced the open items in THEIR divisions, whichever division
  // the return/notice was booked in. The leftover belongs to the latest
  // credit documents (the earlier ones are the ones that got consumed);
  // a net-negative leftover belongs to the over-refunded returns.
  if (creditLeft !== 0) {
    const wanted = creditLeft > 0
      ? creditContributions.filter((row) => row.amount > 0)
      : creditContributions.filter((row) => row.amount < 0);
    wanted.sort((a, b) => compareChronological(b, a)
      || (String(a.id) < String(b.id) ? 1 : -1));
    let left = Math.abs(creditLeft);
    for (const row of wanted) {
      if (left <= 0) break;
      const take = Math.min(left, Math.abs(row.amount));
      addCredit(row.division, creditLeft > 0 ? take : -take, creditLeft > 0 ? {} : {
        date: String(row.date || '').slice(0, 10) || asOfDate,
        number: row.number || null,
        sourceKind: 'overRefundedReturn',
        documentId: row.id,
      });
      creditSegments.push({ division: row.division, amount: creditLeft > 0 ? take : -take });
      left -= take;
    }
    if (left > 0) {
      addCredit(partyDivision || null, creditLeft > 0 ? left : -left, creditLeft > 0 ? {} : {
        date: asOfDate, number: null, sourceKind: 'overRefundedReturn',
      });
      creditSegments.push({ division: partyDivision || null, amount: creditLeft > 0 ? left : -left });
    }
  }
  // Money handed back by a separate refund voucher (or refunded above a
  // return's total) re-opens debt the FIFO pass already netted away. Show
  // it as an explicit adjustment item in the division it was booked in,
  // dated the day the money went back, so it ages into its bucket and
  // turns overdue like any other debt.
  //
  // Positive credit in a division is allocated OLDEST FIRST across every
  // overdue debt in that division — invoice, opening balance and refund
  // debt alike — the same allocation the badge, the overdue list and the
  // aging report read, so every screen agrees on WHICH debt is still
  // owing. (Refund-first read a 90-day invoice as the survivor when the
  // credit had in fact covered it and the 10-day refund debt was what
  // remained.) Credit booked in another division never touches this
  // division's debt here; only the consolidated readings net across
  // divisions. A division with no refund debt keeps the established
  // presentation untouched: open items gross, unallocated credit beside
  // them as creditRemaining. Where credit does land on an invoice/opening
  // item, the item keeps grossRemaining/creditApplied so allocation
  // screens can still point the actual voucher at the invoice itself.
  // Buckets sum to the total, each division's slice ties on its own, and
  // total - creditRemaining equals the party balance in every case.
  const creditByDivision = new Map();
  const creditCoveredAdjustments = [];
  let credit = 0;
  const entriesByDivision = new Map();
  for (const entry of creditEntries) {
    const division = entry.division || partyDivision || null;
    if (!entriesByDivision.has(division)) entriesByDivision.set(division, []);
    entriesByDivision.get(division).push(entry);
  }
  const daysOverdueOf = (dueDate, date) => {
    let dueTime = new Date(`${String(dueDate || '').slice(0, 10)}T00:00:00Z`).getTime();
    if (!Number.isFinite(dueTime)) {
      dueTime = new Date(`${String(date || '').slice(0, 10)}T00:00:00Z`).getTime();
      if (!Number.isFinite(dueTime)) dueTime = asOfTime;
    }
    return Math.floor((asOfTime - dueTime) / DAY_MS);
  };
  for (const [division, entries] of entriesByDivision) {
    let positive = entries.reduce((sum, entry) => sum + Math.max(0, entry.amount), 0);
    const refundDebts = entries.filter((entry) => entry.amount < 0);
    if (refundDebts.length === 0) {
      if (positive > 0) {
        creditByDivision.set(division, positive);
        credit += positive;
      }
      continue;
    }
    const debts = [];
    for (const item of items) {
      if ((item.division || partyDivision || null) !== division) continue;
      if (item.remaining <= 0) continue;
      const daysOverdue = daysOverdueOf(item.dueDate, item.date);
      if (daysOverdue <= 0) continue;
      debts.push({ item, gross: item.remaining, daysOverdue, dueDate: item.dueDate, date: item.date, covered: 0 });
    }
    for (const debt of refundDebts) {
      const debtDate = String(debt.date || '').slice(0, 10) || asOfDate;
      debts.push({
        entry: debt, gross: -debt.amount, daysOverdue: daysOverdueOf(debtDate, debtDate),
        dueDate: debtDate, date: debtDate, covered: 0,
      });
    }
    // Overdue debts first, oldest first; a refund debt not yet overdue is
    // covered only after every overdue debt, and a not-yet-due invoice is
    // never reduced here (it stays gross beside the credit column).
    debts.sort((a, b) => (b.daysOverdue > 0) - (a.daysOverdue > 0)
      || b.daysOverdue - a.daysOverdue
      || String(a.dueDate || '').localeCompare(String(b.dueDate || ''))
      || compareChronological(a, b)
      || (a.entry ? 1 : 0) - (b.entry ? 1 : 0));
    for (const debt of debts) {
      if (positive <= 0) break;
      debt.covered = Math.min(positive, debt.gross);
      positive -= debt.covered;
    }
    for (const debt of debts) {
      if (debt.item) {
        if (debt.covered > 0) {
          debt.item.grossRemaining = debt.gross;
          debt.item.creditApplied = debt.covered;
          debt.item.remaining = debt.gross - debt.covered;
        }
        continue;
      }
      const entry = debt.entry;
      const remaining = debt.gross - debt.covered;
      creditCoveredAdjustments.push({
        division,
        date: debt.date,
        dueDate: debt.date,
        paymentId: entry.paymentId || null,
        documentId: entry.documentId || null,
        sourceKind: entry.sourceKind || 'refundVoucher',
        total: debt.gross, covered: debt.covered, remaining,
      });
      if (remaining <= 0) continue;
      items.push({
        kind: 'adjustment',
        sourceKind: entry.sourceKind || 'refundVoucher',
        division,
        documentId: entry.documentId || null,
        paymentId: entry.paymentId || null,
        number: entry.number || null,
        date: debt.date,
        dueDate: debt.date,
        total: remaining,
        grossRemaining: debt.gross,
        creditApplied: debt.covered,
        paid: 0,
        remaining,
      });
    }
    if (positive > 0) {
      creditByDivision.set(division, positive);
      credit += positive;
    }
  }

  const buckets = { notDue: 0, d1_7: 0, d8_30: 0, d31_60: 0, d61plus: 0 };
  let total = 0;
  let overdueTotal = 0;
  let maxDaysOverdue = 0;
  const detail = [];
  for (const item of items) {
    // A net-zero item fully covered by unallocated credit stays visible
    // (remaining 0, grossRemaining/creditApplied set) so allocation
    // screens can still point the voucher at it; every money reading
    // sums its remaining, which is zero.
    if (item.remaining <= 0 && !(item.creditApplied > 0)) continue;
    let dueTime = new Date(`${item.dueDate}T00:00:00Z`).getTime();
    if (!Number.isFinite(dueTime)) {
      // Corrupt dueDate: fall back to the document's own date, then to asOf
      // (not due) — never NaN into the 61+ bucket.
      dueTime = new Date(`${String(item.date || '').slice(0, 10)}T00:00:00Z`).getTime();
      if (!Number.isFinite(dueTime)) dueTime = asOfTime;
    }
    const daysOverdue = Math.floor((asOfTime - dueTime) / DAY_MS);
    const bucket = bucketFor(daysOverdue);
    buckets[bucket] += item.remaining;
    total += item.remaining;
    if (daysOverdue > 0 && item.remaining > 0) {
      overdueTotal += item.remaining;
      if (daysOverdue > maxDaysOverdue) maxDaysOverdue = daysOverdue;
    }
    detail.push({ ...item, daysOverdue, bucket });
  }
  // Unallocated credit (a collection not pointed at any invoice) covers the
  // oldest overdue debt first: «إجمالي المتأخر» must never silently exceed
  // what is actually due (total - creditRemaining). The gross stays
  // available, and the credit itself is shown beside the net figure.
  const overdueGrossTotal = overdueTotal;
  let creditLeftForOverdue = credit;
  let netMaxDaysOverdue = 0;
  for (const item of detail.filter((row) => row.daysOverdue > 0)
    .sort((a, b) => b.daysOverdue - a.daysOverdue)) {
    const covered = Math.min(creditLeftForOverdue, item.remaining);
    creditLeftForOverdue -= covered;
    if (item.remaining - covered > 0 && item.daysOverdue > netMaxDaysOverdue) {
      netMaxDaysOverdue = item.daysOverdue;
    }
  }
  overdueTotal = Math.max(0, overdueGrossTotal - credit);
  maxDaysOverdue = overdueTotal > 0 ? netMaxDaysOverdue : 0;
  return {
    buckets, total, overdueTotal, overdueGrossTotal, maxDaysOverdue,
    creditRemaining: credit, creditByDivision, creditCoveredAdjustments,
    items: detail, creditContributions, creditSegments,
  };
}

// Records grouped by party once, so a per-party whole-party aging runs on
// that party's own rows instead of rescanning the book per party. The
// purchase-credit pool is per party+item, so the slice reads the same.
function groupRecordsByParty(documents, payments, openingBalances) {
  const group = (rows, live) => {
    const map = new Map();
    for (const row of rows || []) {
      if (!row || !row.partyId || !live(row)) continue;
      if (!map.has(row.partyId)) map.set(row.partyId, []);
      map.get(row.partyId).push(row);
    }
    return map;
  };
  return {
    documents: group(documents, isLiveDocument),
    payments: group(payments, isLiveRecord),
    openingBalances: group(openingBalances, isLiveRecord),
  };
}

// Only the items a party's documents name: a missing item stays missing
// (its discount notice applies 0), a present one is present.
function referencedItems(partyDocuments, itemById) {
  // No item list at all keeps the old reading (no missing-item cap);
  // an empty list is a book with no items and caps every notice to 0.
  if (!itemById) return undefined;
  const partyItems = [];
  const seen = new Set();
  for (const document of partyDocuments) {
    for (const line of document.lines || []) {
      if (itemById.has(line.itemId) && !seen.has(line.itemId)) {
        seen.add(line.itemId);
        partyItems.push(itemById.get(line.itemId));
      }
    }
  }
  return partyItems;
}

/**
 * Party balances split by DOCUMENT division, for a division dashboard: the
 * same whole-party aging reading, sliced by the division each open item
 * was booked in, less the party credit booked in that division. Pointed
 * money and credit documents follow the invoice they settled (so a meds
 * voucher allocated to a feed invoice lowers the feed figure, exactly as
 * in the aging report); unpointed money stays in its voucher's division.
 * The slices sum to computePartyBalances for every party and role. Read
 * with no as-of cutoff, like the balance itself: a future-dated invoice
 * is in the balance today and stays in its division's figure.
 * Returns Map(partyId -> Map(division -> { customer, supplier })).
 */
export function computePartyBalancesByDivision({ parties, openingBalances, documents, payments, items }, options = {}) {
  const byParty = groupRecordsByParty(documents, payments, openingBalances);
  const documentsByParty = byParty.documents;
  const paymentsByParty = byParty.payments;
  const openingsByParty = byParty.openingBalances;
  const itemById = Array.isArray(items) ? new Map(items.map((item) => [item && item.id, item])) : null;
  const partyById = new Map((parties || []).map((party) => [party.id, party]));
  const partyIds = new Set([
    ...partyById.keys(), ...documentsByParty.keys(),
    ...paymentsByParty.keys(), ...openingsByParty.keys(),
  ]);
  const result = new Map();
  for (const partyId of partyIds) {
    const party = partyById.get(partyId);
    const partyDocuments = documentsByParty.get(partyId) || [];
    const partyItems = referencedItems(partyDocuments, itemById);
    const byDivision = new Map();
    const bucket = (division) => {
      const key = division || (party && party.division) || null;
      if (!byDivision.has(key)) byDivision.set(key, { customer: 0, supplier: 0 });
      return byDivision.get(key);
    };
    for (const role of ['customer', 'supplier']) {
      const aging = computeAging({
        partyId, role,
        documents: partyDocuments,
        payments: paymentsByParty.get(partyId) || [],
        openingBalances: openingsByParty.get(partyId) || [],
        items: partyItems,
        partyDivision: party && party.division,
        asOf: '9999-12-31',
      }, options);
      for (const item of aging.items) bucket(item.division)[role] += item.remaining;
      for (const [division, amount] of aging.creditByDivision) bucket(division)[role] -= amount;
    }
    result.set(partyId, byDivision);
  }
  return result;
}

/**
 * Every party with an open amount past its due date, biggest first, one row
 * per party and DOCUMENT division: a legacy moved party's overdue feed
 * invoices are a feed row even though the party now sits in meds, and a
 * division reading keeps only that division's items (the aging itself is
 * still read whole-party, so a cross-division voucher/return has already
 * reduced the invoice it settled). Unallocated credit nets ONLY where it
 * was booked: a division's overdue is its own documents less its own
 * settlements/credit, never silently reduced by another division's
 * unallocated credit. The consolidated reading is the one place the
 * party's whole credit nets, so it closes with the party balance.
 * role: 'customer' | 'supplier'.
 */
export function computeOverdueList({ parties, documents, payments, openingBalances, role, asOf, items, division }, options = {}) {
  const rows = [];
  const byParty = groupRecordsByParty(documents, payments, openingBalances);
  const itemById = Array.isArray(items) ? new Map(items.map((item) => [item && item.id, item])) : null;
  for (const party of parties || []) {
    // No role-flag filter: legacy data with a removed role still owes, and
    // a party with no movements on this side ages to zero anyway.
    const partyDocuments = byParty.documents.get(party.id) || [];
    const aging = computeAging({
      partyId: party.id, role, asOf,
      documents: partyDocuments,
      payments: byParty.payments.get(party.id) || [],
      openingBalances: byParty.openingBalances.get(party.id) || [],
      items: referencedItems(partyDocuments, itemById),
      partyDivision: party.division,
    }, options);
    // Unallocated credit covers the oldest overdue items first, so the
    // list never overstates what is due — but a division reading nets
    // only that division's own credit slice (exactly as supplier dues
    // already did); another division's credit must not quietly shrink
    // this division's overdue. Consolidated nets the whole party credit.
    const scoped = division && division !== 'consolidated';
    let creditLeft = scoped
      ? (aging.creditByDivision.get(division) || 0)
      : (aging.creditRemaining || 0);
    const netItems = aging.items
      .filter((item) => item.daysOverdue > 0)
      .filter((item) => !scoped || (item.division || party.division || null) === division)
      .sort((a, b) => b.daysOverdue - a.daysOverdue)
      .map((item) => {
        const covered = Math.min(creditLeft, item.remaining);
        creditLeft -= covered;
        return { ...item, remaining: item.remaining - covered };
      })
      .filter((item) => item.remaining > 0);
    const byDivision = new Map();
    for (const item of netItems) {
      const itemDivision = item.division || party.division || null;
      if (division && division !== 'consolidated' && itemDivision !== division) continue;
      if (!byDivision.has(itemDivision)) {
        byDivision.set(itemDivision, {
          partyId: party.id, name: party.name, division: itemDivision,
          amount: 0, daysLate: 0, invoices: [],
        });
      }
      const row = byDivision.get(itemDivision);
      row.amount += item.remaining;
      row.daysLate = Math.max(row.daysLate, item.daysOverdue);
      row.invoices.push(item);
    }
    rows.push(...byDivision.values());
  }
  rows.sort((a, b) => b.amount - a.amount);
  return rows;
}

/**
 * The customers/suppliers list rows for one division (or consolidated):
 * balance and overdue by DOCUMENT division, the same slice the aging
 * report and the division dashboard read. A party that now sits in meds
 * but owes on feed invoices is a feed row here with the feed balance —
 * filtering by the party's current division hid that debt from feed and
 * showed the whole book on meds. A party of the division itself stays
 * listed even with no movements yet, and a settled party with movements
 * booked in the division stays listed at zero. Consolidated keeps one
 * row per party at the whole balance. The Excel export reads these same
 * rows, so screen and file can never disagree.
 * Returns [{ party, division, balance, overdue, lastActivity }].
 */
export function partyDivisionListRows({
  parties, documents, payments, openingBalances, items, division, role, asOf, partyBalances,
}, options = {}) {
  const consolidated = !division || division === 'consolidated';
  const roleTypes = role === 'supplier'
    ? ['purchase', 'purchaseReturn', 'purchaseCredit'] : ['sale', 'saleReturn', 'compensation'];
  const byDivision = computePartyBalancesByDivision(
    { parties, documents, payments, openingBalances, items }, options);
  const overdueByParty = new Map();
  for (const row of computeOverdueList({
    parties, documents, payments, openingBalances, items, role, asOf,
    division: consolidated ? 'consolidated' : division,
  }, options)) {
    overdueByParty.set(row.partyId, (overdueByParty.get(row.partyId) || 0) + row.amount);
  }
  const documentById = new Map((documents || []).map((document) => [document.id, document]));
  const rows = [];
  for (const party of parties || []) {
    const hasRole = role === 'supplier' ? party.isSupplier : party.isCustomer;
    const sideMovements = (documents || []).some((doc) => isLiveDocument(doc) && doc.partyId === party.id && roleTypes.includes(doc.type))
      || (payments || []).some((pay) => isLiveRecord(pay) && pay.partyId === party.id && pay.role === role)
      || (openingBalances || []).some((row) => isLiveRecord(row) && row.partyId === party.id && row.role === role);
    // Legacy data where a role was removed under movements: the balance
    // must stay visible in its list, never hidden by the missing flag.
    if (!hasRole && !sideMovements) continue;
    const slices = byDivision.get(party.id) || new Map();
    const whole = partyBalances && partyBalances.get(party.id);
    const balance = consolidated
      ? (whole ? whole[role] : [...slices.values()].reduce((sum, entry) => sum + entry[role], 0))
      : ((slices.get(division) || {})[role] || 0);
    const overdue = overdueByParty.get(party.id) || 0;
    if (!consolidated && (party.division !== division || !hasRole)) {
      const bookedHere = (documents || []).some((doc) => isLiveDocument(doc) && doc.partyId === party.id
        && roleTypes.includes(doc.type) && (doc.division || party.division) === division)
        || (openingBalances || []).some((row) => isLiveRecord(row) && row.partyId === party.id && row.role === role
          && (row.division || party.division) === division)
        || (payments || []).some((pay) => isLiveRecord(pay) && pay.partyId === party.id && pay.role === role
          && ((pay.division || party.division) === division
            || (pay.allocations || []).some((allocation) => {
              const target = allocation && documentById.get(allocation.documentId);
              return target && (target.division || party.division) === division;
            })));
      if (!bookedHere && !balance && !overdue) continue;
    }
    rows.push({
      party,
      division: consolidated ? party.division : division,
      balance,
      overdue,
      lastActivity: whole ? whole.lastActivity : null,
    });
  }
  rows.sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance));
  return rows;
}

/**
 * Supplier amounts due within the next `withinDays` days (not yet due), and
 * the overdue ones, from each open item's dueDate: purchase invoices, the
 * opening balance (due the day it was struck) and refund debt (due the day
 * the money was handed back) — everything the supplier balance is made of,
 * not invoices alone.
 */
export function computeSupplierDues({ parties, documents, payments, openingBalances, asOf, withinDays = 7, items, division }, options = {}) {
  const asOfTime = new Date(`${asOf}T00:00:00Z`).getTime();
  const soon = [];
  const overdue = [];
  const byParty = groupRecordsByParty(documents, payments, openingBalances);
  const itemById = Array.isArray(items) ? new Map(items.map((item) => [item && item.id, item])) : null;
  for (const party of parties || []) {
    // As above: a removed supplier flag must not hide due invoices.
    const partyDocuments = byParty.documents.get(party.id) || [];
    const aging = computeAging({
      partyId: party.id, role: 'supplier', asOf,
      documents: partyDocuments,
      payments: byParty.payments.get(party.id) || [],
      openingBalances: byParty.openingBalances.get(party.id) || [],
      items: referencedItems(partyDocuments, itemById),
      partyDivision: party.division,
    }, options);
    const candidates = [];
    for (const item of aging.items) {
      const itemDivision = item.division || party.division || null;
      if (division && division !== 'consolidated' && itemDivision !== division) continue;
      const dueTime = new Date(`${item.dueDate}T00:00:00Z`).getTime();
      const daysLeft = Number.isFinite(dueTime) ? Math.floor((dueTime - asOfTime) / DAY_MS) : 0;
      candidates.push({
        partyId: party.id,
        name: party.name,
        division: itemDivision,
        kind: item.kind,
        // What the amount IS, so an alert never calls an opening balance
        // or a refund debt an invoice.
        label: item.kind === 'opening' ? 'رصيد افتتاحي'
          : item.kind === 'adjustment' ? 'دين رد نقدي' : '',
        number: item.number,
        documentId: item.documentId,
        dueDate: item.dueDate,
        daysLeft,
        amount: item.remaining,
      });
    }
    // Unallocated credit covers the oldest-due invoices first, so the
    // dues lists never read gross while the supplier balance netted the
    // credit away. A division reading nets that division's credit slice,
    // tying to the aging slice; consolidated nets the whole credit.
    let creditLeft = division && division !== 'consolidated'
      ? (aging.creditByDivision.get(division) || 0)
      : (aging.creditRemaining || 0);
    candidates.sort((a, b) => a.daysLeft - b.daysLeft);
    for (const row of candidates) {
      const covered = Math.min(creditLeft, row.amount);
      creditLeft -= covered;
      row.amount -= covered;
      if (row.amount <= 0) continue;
      if (row.daysLeft < 0) overdue.push(row);
      else if (row.daysLeft <= withinDays) soon.push(row);
    }
  }
  soon.sort((a, b) => a.daysLeft - b.daysLeft);
  overdue.sort((a, b) => a.daysLeft - b.daysLeft);
  return { soon, overdue };
}

/**
 * Account balances and movements (cash basis).
 * balance = opening + inflows - outflows, and transfers never change the grand total.
 * A cheque reaches an account only when it is cleared, on its clearing date.
 */
export function computeAccountBalances({ accounts, documents, payments, transfers, expenses }) {
  const movements = new Map();
  // Same-day order is creation order, never the random record id: sorting by
  // refId scrambled the running balance within a day while closing stayed right.
  let seq = 0;
  const ensure = (accountId) => {
    if (!movements.has(accountId)) movements.set(accountId, []);
    return movements.get(accountId);
  };
  for (const payment of payments || []) {
    if (!isLiveRecord(payment)) continue;
    const isCheque = isChequePayment(payment);
    const cheque = isCheque ? payment.cheque : null;
    if (cheque && cheque.status === 'bounced' && cheque.wasCleared && cheque.clearedAccountId) {
      // Bounced AFTER clearing: the money really landed and really left again.
      // Two movements — arrival on the clearing day, reversal on the bounce
      // day — so a historical statement keeps both instead of the clearing
      // vanishing retroactively. Legacy rows may lack clearedDate (it was not
      // recorded before 3.3.15); then the arrival is dated at the bounce day
      // too, which at least keeps the pair visible and netting to zero.
      const amount = Math.trunc(payment.amount || 0);
      const signed = payment.direction === 'in' ? amount : -amount;
      const kind = payment.direction === 'in' ? 'chequeIn' : 'chequeOut';
      const base = {
        createdAt: String(payment.createdAt || ''),
        kind,
        refId: payment.id,
        partyId: payment.partyId,
        division: payment.division,
      };
      ensure(cheque.clearedAccountId).push({
        ...base, seq: seq++, date: cheque.clearedDate || cheque.statusDate || payment.date, amount: signed,
      });
      ensure(cheque.clearedAccountId).push({
        ...base, seq: seq++, date: cheque.statusDate || payment.date, amount: -signed, bounced: true,
      });
      continue;
    }
    const effect = paymentAccountEffect(payment);
    if (!effect) continue;
    ensure(effect.accountId).push({
      date: effect.date,
      createdAt: String(payment.createdAt || ''),
      seq: seq++,
      kind: isCheque ? (payment.direction === 'in' ? 'chequeIn' : 'chequeOut') : (payment.direction === 'in' ? 'collection' : 'payment'),
      refId: payment.id,
      partyId: payment.partyId,
      division: payment.division,
      amount: effect.amount,
    });
  }
  for (const document of documents || []) {
    if (!isLiveDocument(document)) continue;
    const paidNow = Math.trunc(document.paidNow || 0);
    if (!paidNow || !document.paidAccountId) continue;
    // Same rule as treasury's documentPaidNowFlows: a legacy invoice whose
    // paidNow method is 'cheque' never put cash in an account, so the account
    // statement and the day figures must both leave it out.
    if (!isImmediateMethod(document.paidMethod || 'cash')) continue;
    let signed = 0;
    if (document.type === 'sale') signed = paidNow;
    else if (document.type === 'purchase') signed = -paidNow;
    else if (document.type === 'saleReturn') signed = -paidNow;
    else if (document.type === 'purchaseReturn') signed = paidNow;
    if (!signed) continue;
    ensure(document.paidAccountId).push({
      date: document.date,
      createdAt: String(document.createdAt || ''),
      seq: seq++,
      kind: 'documentPaid',
      refId: document.id,
      partyId: document.partyId,
      division: document.division,
      number: document.number,
      documentType: document.type,
      amount: signed,
    });
  }
  for (const expense of expenses || []) {
    if (!isLiveRecord(expense) || !expense.accountId) continue;
    ensure(expense.accountId).push({
      date: expense.date,
      createdAt: String(expense.createdAt || ''),
      seq: seq++,
      kind: 'expense',
      refId: expense.id,
      division: expense.scope,
      amount: -Math.trunc(expense.amount || 0),
    });
  }
  for (const transfer of transfers || []) {
    if (!isLiveRecord(transfer)) continue;
    const amount = Math.trunc(transfer.amount || 0);
    ensure(transfer.fromAccountId).push({ date: transfer.date, createdAt: String(transfer.createdAt || ''), seq: seq++, kind: 'transferOut', refId: transfer.id, amount: -amount });
    ensure(transfer.toAccountId).push({ date: transfer.date, createdAt: String(transfer.createdAt || ''), seq: seq++, kind: 'transferIn', refId: transfer.id, amount });
  }
  const result = new Map();
  let treasuryTotal = 0;
  for (const account of accounts || []) {
    const rows = (movements.get(account.id) || []).slice().sort(compareChronological);
    let balance = Math.trunc(account.openingBalance || 0);
    const running = rows.map((row) => {
      balance += row.amount;
      return { ...row, balanceAfter: balance };
    });
    result.set(account.id, {
      accountId: account.id,
      opening: Math.trunc(account.openingBalance || 0),
      balance,
      inflows: rows.filter((row) => row.amount > 0).reduce((sum, row) => sum + row.amount, 0),
      outflows: rows.filter((row) => row.amount < 0).reduce((sum, row) => sum + row.amount, 0),
      movements: running,
    });
    treasuryTotal += balance;
  }
  return { accounts: result, treasuryTotal };
}


/**
 * Display-only invoice lines for a detailed party statement (3.3.16, client
 * request): item, quantity in its entered unit, unit price, discount and the
 * line net after every discount. The nets sum to the document total exactly
 * (computeDocumentTotals distributes the invoice discount over the lines),
 * but they never enter any balance or statement total — the document row
 * above them stays the only movement.
 */
export function statementLineDetails(document, totals, itemById) {
  const priced = totals || computeDocumentTotals(document);
  return priced.lines.map((line) => {
    const item = itemById ? itemById.get(line.itemId) : null;
    let name = item ? item.name : '—';
    if (item && item.division === 'meds') {
      const attrs = item.attrs || {};
      const size = Number(attrs.packSize);
      if (Number.isFinite(size) && size > 0 && attrs.packUnit) name = `${item.name} ${size} ${attrs.packUnit}`;
    }
    return {
      itemId: line.itemId,
      name,
      qty3: Math.trunc(line.qty3 || 0),
      unit: line.unit || (item ? item.baseUnit || '' : ''),
      unitPrice: Math.trunc(line.unitPrice || 0),
      gross: line.gross,
      discount: line.discountAmount + line.allocatedInvoiceDiscount,
      net: line.netAfterInvoiceDiscount,
    };
  });
}

/** Statement rows for one party and role, oldest first, with a running balance. */
export function buildStatement({ partyId, role, documents, payments, openingBalances, items }, options = {}) {
  const itemById = new Map((items || []).map((item) => [item.id, item]));
  const mode = normaliseChequeMode(options.chequeBalanceAt);
  const rows = [];
  let seq = 0;
  const push = (row, source) => rows.push({ ...row, createdAt: String((source && source.createdAt) || ''), seq: seq++ });
  for (const opening of (openingBalances || []).filter((row) => isLiveRecord(row)
    && row.partyId === partyId && row.role === role)) {
    const amount = Math.trunc(opening.amount || 0);
    if (amount === 0) continue;
    // Signed opening (H6): a negative customer opening is money held for
    // him — a CREDIT row, never a negative debit; a negative supplier
    // opening flips to debit the same way. An opening with NO recorded
    // date is brought forward before every movement however late it was
    // typed in; one WITH an explicit date counts from that date only —
    // the same openingCountsAt rule aging and the summary report read —
    // so it sorts at its date, not before earlier movements (CB-15).
    const owedSide = role === 'supplier' ? 'credit' : 'debit';
    const otherSide = owedSide === 'credit' ? 'debit' : 'credit';
    push({
      date: openingBalanceDate(opening),
      openingExplicitDate: /^\d{4}-\d{2}-\d{2}$/.test(String(opening.date || '').slice(0, 10)),
      kind: 'opening',
      refId: opening.id,
      label: 'openingBalance',
      debit: 0,
      credit: 0,
      [amount >= 0 ? owedSide : otherSide]: Math.abs(amount),
    }, opening);
  }
  const wanted = role === 'supplier'
    ? ['purchase', 'purchaseReturn', 'purchaseCredit']
    : ['sale', 'saleReturn', 'compensation'];
  const creditApplied = role === 'supplier'
    ? purchaseCreditApplied({ documents, items })
    : null;
  for (const document of documents || []) {
    if (!isLiveDocument(document) || document.partyId !== partyId || !wanted.includes(document.type)) continue;
    const totals = computeDocumentTotals(document);
    const details = statementLineDetails(document, totals, itemById);
    const paidNow = Math.trunc(document.paidNow || 0);
    if (role === 'customer') {
      if (document.type === 'sale') {
        push({ date: document.date, kind: 'document', refId: document.id, number: document.number, documentType: document.type, label: 'sale', debit: totals.total, credit: 0, details }, document);
        if (paidNow) push({ date: document.date, kind: 'paidNow', refId: document.id, number: document.number, label: 'paidNow', debit: 0, credit: paidNow }, document);
      } else {
        push({ date: document.date, kind: 'document', refId: document.id, number: document.number, documentType: document.type, label: document.type, debit: 0, credit: totals.total, details }, document);
        // Only a real sale return hands cash back. A legacy compensation
        // carrying paidNow never moved the party balance (balanceEffect
        // ignores it), so a paidNow row here made the statement disagree
        // with the balance by exactly that amount.
        if (paidNow && document.type === 'saleReturn') push({ date: document.date, kind: 'paidNow', refId: document.id, number: document.number, label: 'refundPaid', debit: paidNow, credit: 0 }, document);
      }
    } else if (document.type === 'purchase') {
      push({ date: document.date, kind: 'document', refId: document.id, number: document.number, documentType: document.type, label: 'purchase', debit: 0, credit: totals.total, details }, document);
      if (paidNow) push({ date: document.date, kind: 'paidNow', refId: document.id, number: document.number, label: 'paidNow', debit: paidNow, credit: 0 }, document);
    } else {
      // A discount notice debits the supplier by what APPLIED, not what was
      // written: a legacy excess notice must not drive the statement negative.
      const debit = document.type === 'purchaseCredit'
        ? (creditApplied.get(document.id) || { total: 0 }).total
        : totals.total;
      push({ date: document.date, kind: 'document', refId: document.id, number: document.number, documentType: document.type, label: document.type, debit, credit: 0, details }, document);
      // Same rule on the supplier side: only a purchase return refunds cash
      // now; a legacy discount notice carrying paidNow never moved the
      // balance, so it gets no paidNow row on the statement either.
      if (paidNow && document.type === 'purchaseReturn') push({ date: document.date, kind: 'paidNow', refId: document.id, number: document.number, label: 'refundReceived', debit: 0, credit: paidNow }, document);
    }
  }
  for (const payment of payments || []) {
    if (!isLiveRecord(payment) || payment.partyId !== partyId || payment.role !== role) continue;
    const amount = Math.trunc(payment.amount || 0);
    const discount = Math.trunc(payment.discount || 0);
    // Money in is a credit row and money out a debit row on either side's
    // statement — the same rule the party screen uses. (The old role-flipped
    // side made a supplier payment raise what we owe him in this builder.)
    // The settlement discount rides on the side that reduces the balance:
    // a customer collection (in) or a supplier payment (out).
    const isCredit = payment.direction === 'in';
    const reduces = role === 'customer' ? isCredit : !isCredit;
    const moved = reduces ? amount + discount : amount;
    const cheque = isChequePayment(payment) ? payment.cheque : null;
    const movements = paymentPartyMovements(payment, mode);
    if (!movements.length) {
      // A cheque that never settles under this mode (cancelled, pending in
      // clearing mode, bounced before clearing) is shown for the record
      // but moves nothing.
      push({
        date: payment.date, kind: 'chequeVoid', refId: payment.id,
        label: `cheque.${chequeStatus(payment)}`, debit: 0, credit: 0,
        chequeAmount: amount, chequeNumber: cheque ? cheque.number : '',
        chequeStatus: cheque ? chequeStatus(payment) : '',
      }, payment);
      continue;
    }
    // Dated movements (C5): settlement on its effective day (clearedDate
    // in clearing mode), and a bounce as its own reversal row on
    // statusDate — history is never rewritten backwards.
    for (const movement of movements) {
      const reversal = movement.sign < 0;
      const creditSide = reversal ? !isCredit : isCredit;
      push({
        date: movement.date,
        kind: reversal ? 'chequeReversal' : 'payment',
        refId: payment.id,
        label: cheque
          ? (reversal ? 'chequeBounced' : (payment.direction === 'in' ? 'chequeReceived' : 'chequeIssued'))
          : (payment.direction === 'in' ? 'collection' : 'payment'),
        debit: creditSide ? 0 : moved,
        credit: creditSide ? moved : 0,
        chequeNumber: cheque ? cheque.number : '',
        chequeStatus: cheque ? cheque.status : '',
      }, payment);
    }
  }
  // Undated opening rows first (brought forward); everything else —
  // including a dated opening — in chronology, a dated opening ahead of
  // same-day movements (it counts from the start of its date).
  const broughtForward = (row) => row.kind === 'opening' && !row.openingExplicitDate;
  rows.sort((a, b) => {
    if (broughtForward(a) !== broughtForward(b)) return broughtForward(a) ? -1 : 1;
    if (a.date === b.date && (a.kind === 'opening') !== (b.kind === 'opening')) {
      return a.kind === 'opening' ? -1 : 1;
    }
    return compareChronological(a, b);
  });
  let balance = 0;
  return rows.map((row) => {
    // Customer balance is debit-led (he owes), supplier balance is credit-led
    // (we owe him); both read positive when money is owed in that direction.
    balance += role === 'supplier' ? row.credit - row.debit : row.debit - row.credit;
    return { ...row, balanceAfter: balance };
  });
}

/**
 * The party balance immediately before and after one movement (a document with its
 * paidNow rows, or one payment voucher), read off the chronological statement.
 * «الرصيد السابق» on a printed invoice is historical: movements that happen after
 * the document never change it, unlike recomputing today's balance without it.
 */
export function movementHistoricalBalance({ partyId, role, refId, documents, payments, openingBalances, items }, options = {}) {
  const rows = buildStatement({ partyId, role, documents, payments, openingBalances, items }, options);
  const own = rows.filter((row) => row.refId === refId);
  if (!own.length) return null;
  const firstAt = rows.indexOf(own[0]);
  // CRIT-08/CB-15: a bounced cheque has a second, later reversal row with
  // the same refId. The receipt balance is after the receipt movement
  // only; extending to the reversal swallowed every movement in between —
  // and when nothing sits between, the reversal is the very next row, so
  // adjacency alone must never pull it in.
  let lastAt = firstAt;
  while (lastAt + 1 < rows.length && rows[lastAt + 1].refId === refId
    && rows[lastAt + 1].kind !== 'chequeReversal') lastAt += 1;
  // The statement values a discount notice at its FINAL applied amount, so
  // its running balance is today's reading, not the day's. «الرصيد السابق»
  // must be the balance as it stood then: a notice stranded by a later
  // return still counted in full before that return. Revalue notice rows
  // at the applied amount of the chronology up to the movement (before it
  // for `previous`, through it for `current`); every other row stands.
  const target = (documents || []).find((row) => row && row.id === refId)
    || (payments || []).find((row) => row && row.id === refId)
    || { id: refId, date: own[0].date, createdAt: own[0].createdAt };
  const appliedBefore = role === 'supplier'
    ? purchaseCreditApplied({ documents, items, beforeDocument: target }) : null;
  const appliedThrough = role === 'supplier'
    ? purchaseCreditApplied({ documents, items, throughDocument: target }) : null;
  const balanceUpTo = (endIndex, appliedMap) => {
    let balance = 0;
    for (let index = 0; index <= endIndex; index += 1) {
      const row = rows[index];
      const debit = row.documentType === 'purchaseCredit' && appliedMap
        ? (appliedMap.get(row.refId) || { total: 0 }).total
        : row.debit;
      balance += role === 'supplier' ? row.credit - debit : debit - row.credit;
    }
    return balance;
  };
  const previous = firstAt > 0 ? balanceUpTo(firstAt - 1, appliedBefore) : 0;
  const current = balanceUpTo(lastAt, appliedThrough);
  return { previous, current, side: role };
}

/** Total balance of every account on one division plus shared ones, for one division's treasury. */
export function sumAccountBalances(accountBalances, accounts, division) {
  let total = 0;
  for (const account of accounts || []) {
    if (account.division !== 'shared' && account.division !== division) continue;
    const entry = accountBalances.get(account.id);
    if (entry) total += entry.balance;
  }
  return total;
}

/** Rounds a share of a document to piasters, used by item-profitability reporting. */
export function shareOf(amount, part, whole) {
  if (!whole) return 0;
  return mulDivRoundHalfUp(amount, part, whole);
}
