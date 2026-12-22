// Document totals, party balances, aging, account balances and statements.
// Everything here is pure: it takes source records and returns derived numbers.
// documents.totals is never stored (resolution 2); it is recomputed from lines.
//
// M3: cheques. A cheque payment follows the owner's rules (see domain/cheques.js):
// it moves the party's balance from its payment date while pending or cleared, and it
// moves treasury money only when cleared, on the clearing date. Every function that
// reads payments accepts `options.chequeBalanceAt` ('receipt' | 'clearing').

import { applyBasisPoints, distributeProportionally, lineTotal, divRoundHalfUp } from './money.js';
import { chequeCountsForParty, isChequePayment, isImmediateMethod, paymentAccountEffect, normaliseChequeMode } from './cheques.js';

const DAY_MS = 24 * 60 * 60 * 1000;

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

/** Which balance side a document moves, and its sign. */
export function balanceEffect(document) {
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
      return { side: 'supplier', amount: -totals.total };
    default:
      return { side: 'none', amount: 0 };
  }
}

export function isOpenInvoiceType(type) {
  return type === 'sale' || type === 'purchase';
}

/**
 * Party balances per role.
 * Customer = opening + sales - sale returns - compensations - paidNow(sales) + refunds - collections - discount.
 * Supplier = opening + purchases - purchase returns - purchase credits - paidNow(purchases) + refunds - payments - discount.
 * The two sides are never netted.
 */
export function computePartyBalances({ parties, openingBalances, documents, payments }, options = {}) {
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
    const entry = ensure(opening.partyId);
    if (opening.role === 'supplier') entry.supplier += Math.trunc(opening.amount || 0);
    else entry.customer += Math.trunc(opening.amount || 0);
  }
  for (const document of documents || []) {
    const entry = ensure(document.partyId);
    const effect = balanceEffect(document);
    if (effect.side === 'customer') entry.customer += effect.amount;
    if (effect.side === 'supplier') entry.supplier += effect.amount;
    entry.documentCount += 1;
    if (!entry.lastActivity || document.date > entry.lastActivity) entry.lastActivity = document.date;
  }
  for (const payment of payments || []) {
    const entry = ensure(payment.partyId);
    const amount = Math.trunc(payment.amount || 0);
    const discount = Math.trunc(payment.discount || 0);
    const counts = chequeCountsForParty(payment, mode);
    if (payment.role === 'customer') {
      if (counts) entry.customer += payment.direction === 'out' ? amount : -(amount + discount);
    } else if (payment.role === 'supplier') {
      if (counts) entry.supplier += payment.direction === 'in' ? amount : -(amount + discount);
    }
    entry.paymentCount += 1;
    if (counts && (!entry.lastActivity || payment.date > entry.lastActivity)) entry.lastActivity = payment.date;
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
export function allocationsByDocument(payments, options = {}) {
  const mode = normaliseChequeMode(options.chequeBalanceAt);
  const map = new Map();
  for (const payment of payments || []) {
    // the same rule that decides whether a voucher counts for the party balance decides
    // whether its allocation settles an invoice: a pending cheque in «عند التحصيل» does neither
    if (!chequeCountsForParty(payment, mode)) continue;
    for (const allocation of payment.allocations || []) {
      const amount = Math.trunc((allocation && allocation.amount) || 0);
      if (!allocation || !allocation.documentId || amount <= 0) continue;
      map.set(allocation.documentId, (map.get(allocation.documentId) || 0) + amount);
    }
  }
  return map;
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

export function autoAllocate(openItems, amount) {
  let left = Math.max(0, Math.trunc(amount || 0));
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
  const allocatedMap = options.allocatedMap || allocationsByDocument(payments, options);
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
  const allocated = options.allocatedMap || allocationsByDocument(payments, options);
  let linked = 0;
  let unallocated = 0;
  for (const row of documents || []) {
    if (!row || row.deletedAt || row.type !== returnType) continue;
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

export function planAllocationRepair({ partyId, role, documents, payments, openingBalances, asOf }, options = {}) {
  const mode = normaliseChequeMode(options.chequeBalanceAt);
  const aging = computeAging({ partyId, role, documents, payments, openingBalances, asOf }, options);
  const open = aging.items
    .filter((item) => item.kind === 'document')
    .map((item) => ({ documentId: item.documentId, number: item.number, date: item.date, remaining: item.remaining }))
    .sort(compareOpenItems);
  const openBefore = open.reduce((sum, item) => sum + item.remaining, 0);
  const money = [];
  for (const payment of payments || []) {
    if (payment.partyId !== partyId || payment.role !== role) continue;
    // only money that actually came in against this role's side of the account can be spread
    const reduces = role === 'customer' ? payment.direction === 'in' : payment.direction === 'out';
    if (!reduces) continue;
    if (!chequeCountsForParty(payment, mode)) continue;
    const existing = canonicalAllocations(payment.allocations);
    const pointed = existing.reduce((sum, row) => sum + row.amount, 0);
    const free = Math.max(0, Math.trunc(payment.amount || 0) - pointed);
    if (free <= 0) continue;
    money.push({
      paymentId: payment.id,
      // the revision the plan was built from: a preview is only good for the rows it read
      rev: Math.trunc(payment.rev || 0),
      number: payment.number || '',
      date: payment.date || '',
      createdAt: String(payment.createdAt || ''),
      free,
      existing,
    });
  }
  // Chronological like every other ledger reading (date, createdAt), with the
  // id as the final tiebreak so same-instant vouchers spread deterministically.
  money.sort((a, b) => compareChronological(a, b)
    || (String(a.paymentId) < String(b.paymentId) ? -1 : String(a.paymentId) > String(b.paymentId) ? 1 : 0));
  const rows = [];
  let left = 0;
  for (const payment of money) {
    let available = payment.free;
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
    rows.push({ ...payment, allocations, applied: payment.free - available });
    left += available;
  }
  return {
    rows,
    totalToApply: rows.reduce((sum, row) => sum + row.applied, 0),
    invoiceCount: new Set(rows.flatMap((row) => row.allocations.map((allocation) => allocation.documentId))).size,
    openBefore,
    openAfter: open.reduce((sum, item) => sum + Math.max(0, item.remaining), 0),
    unallocatedBefore: money.reduce((sum, payment) => sum + payment.free, 0),
    unallocatedAfter: left,
  };
}

/**
 * The same repair as planAllocationRepair, for every party and both roles at once — what the
 * owner needs after an import whose vouchers carry no allocations. Pure: it reads and returns
 * a plan, it never writes. The screen shows this plan and writes only when he presses.
 */
export function planBulkAllocationRepair({ parties, documents, payments, openingBalances, asOf, allow }, options = {}) {
  const rows = [];
  const byParty = [];
  let openBefore = 0;
  let openAfter = 0;
  let unallocatedBefore = 0;
  let unallocatedAfter = 0;
  let totalToApply = 0;
  const invoiceIds = new Set();
  for (const party of parties || []) {
    for (const role of ['customer', 'supplier']) {
      // A user who may not collect for this division, or may not pay for it, must not have
      // that side of the book moved — not in the preview and not in the write.
      if (typeof allow === 'function' && !allow(party, role)) continue;
      const plan = planAllocationRepair({ partyId: party.id, role, documents, payments, openingBalances, asOf }, options);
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
  };
}

export function computeAging({ partyId, role, documents, payments, openingBalances, asOf }, options = {}) {
  const asOfTime = new Date(`${asOf || new Date().toISOString().slice(0, 10)}T00:00:00Z`).getTime();
  const mode = normaliseChequeMode(options.chequeBalanceAt);
  const type = role === 'supplier' ? 'purchase' : 'sale';
  const items = [];
  const asOfDate = String(asOf || new Date().toISOString().slice(0, 10));
  // a voucher that names an invoice settles it explicitly; only the rest of the voucher is
  // free credit to spread oldest-first
  const allocated = new Map();
  const allocatedOfPayment = new Map();
  for (const payment of payments || []) {
    if (payment.partyId !== partyId || payment.role !== role) continue;
    if (String(payment.date || '') > asOfDate) continue;
    let pointed = 0;
    const counted = chequeCountsForParty(payment, mode);
    for (const allocation of payment.allocations || []) {
      const amount = Math.trunc((allocation && allocation.amount) || 0);
      if (!allocation || !allocation.documentId || amount <= 0) continue;
      if (counted) allocated.set(allocation.documentId, (allocated.get(allocation.documentId) || 0) + amount);
      pointed += amount;
    }
    allocatedOfPayment.set(payment.id, pointed);
  }
  // Every opening row counts: a merge/restore can leave two rows for the same
  // party and role, and the balance sums them all — aging must too. Except in a
  // historical reading: an opening struck AFTER asOf did not exist yet then,
  // exactly like the documents and payments filtered by asOfDate above.
  const openingDateOf = (row) => String(row.date || row.createdAt || '').slice(0, 10) || asOfDate;
  const openings = (openingBalances || []).filter((row) => row.partyId === partyId && row.role === role
    && openingDateOf(row) <= asOfDate);
  for (const opening of openings) {
    if (Math.trunc(opening.amount || 0) <= 0) continue;
    // An opening balance is due from the day it was struck: the day he wrote it down, or the
    // date on the row when one was recorded. Never 1970, which made a month of debt read as
    // twenty thousand days overdue.
    const openingDate = openingDateOf(opening);
    items.push({
      kind: 'opening',
      documentId: opening.id,
      number: null,
      date: openingDate,
      dueDate: openingDate,
      total: Math.trunc(opening.amount),
      paid: 0,
      remaining: Math.trunc(opening.amount),
    });
  }
  let allocationExcess = 0;
  for (const document of documents || []) {
    if (document.partyId !== partyId || document.type !== type) continue;
    if (String(document.date || '') > asOfDate) continue;
    const totals = computeDocumentTotals(document);
    // An allocation can outlive the invoice it pointed at (the invoice was later
    // edited down): cap it at what the invoice can still absorb and let the
    // excess fall back to party credit instead of vanishing.
    const absorbable = Math.max(0, totals.total - Math.trunc(document.paidNow || 0));
    const applied = Math.min(allocated.get(document.id) || 0, absorbable);
    allocationExcess += (allocated.get(document.id) || 0) - applied;
    const paid = Math.trunc(document.paidNow || 0) + applied;
    items.push({
      kind: 'document',
      documentId: document.id,
      number: document.number,
      date: document.date,
      dueDate: document.dueDate || document.date,
      total: totals.total,
      paid,
      remaining: totals.total - paid,
    });
  }
  items.sort(compareOpenItems);
  // Allocations pointing at a document that is not in the book (deleted or
  // never arrived) still settled money against the party balance; their whole
  // amount is excess credit here, or aging overstates the debt by that much.
  const seenDocumentIds = new Set(items.filter((item) => item.kind === 'document').map((item) => item.documentId));
  for (const [documentId, amount] of allocated) {
    if (!seenDocumentIds.has(documentId)) allocationExcess += amount;
  }
  let credit = allocationExcess;
  // A negative opening balance is money held for the party: credit, not debt.
  for (const opening of openings) {
    if (Math.trunc(opening.amount || 0) < 0) credit += -Math.trunc(opening.amount);
  }
  // paidNow beyond an invoice total is party credit too, never lost.
  for (const item of items) {
    if (item.remaining < 0) credit += -item.remaining;
  }
  for (const payment of payments || []) {
    if (payment.partyId !== partyId || payment.role !== role) continue;
    if (String(payment.date || '') > asOfDate) continue;
    if (!chequeCountsForParty(payment, mode)) continue;
    const isCredit = role === 'customer' ? payment.direction === 'in' : payment.direction === 'out';
    // The settlement discount only settles debt on the credit side (a customer
    // collection / a supplier payment) — computePartyBalances ignores it on a
    // refund voucher, so aging must too, or the two totals drift apart.
    const amount = Math.max(0, Math.trunc(payment.amount || 0)
      + (isCredit ? Math.trunc(payment.discount || 0) : 0)
      - (allocatedOfPayment.get(payment.id) || 0));
    credit += isCredit ? amount : -amount;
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
  let documentCredit = 0;
  for (const document of documents || []) {
    if (document.partyId !== partyId || !creditTypes.includes(document.type)) continue;
    if (String(document.date || '') > asOfDate) continue;
    const totals = computeDocumentTotals(document);
    const refunded = document.type === 'saleReturn' || document.type === 'purchaseReturn'
      ? Math.trunc(document.paidNow || 0)
      : 0;
    // Signed: refunding more than the return total (paidNow above it) is a
    // debit back to the party, not zero — clamping it broke the equation.
    documentCredit += totals.total - refunded;
  }
  let creditLeft = documentCredit;
  for (const item of items) {
    if (creditLeft <= 0) break;
    if (item.remaining <= 0) continue;
    const take = Math.min(creditLeft, item.remaining);
    item.remaining -= take;
    item.returnApplied = take;
    creditLeft -= take;
  }
  credit += creditLeft;
  if (credit < 0) {
    // Money handed back by a separate refund voucher (or refunded above a
    // return's total) re-opens debt the FIFO pass already netted away. Show
    // it as an explicit adjustment item so buckets sum to the total and
    // total - creditRemaining equals the party balance in every case.
    items.push({
      kind: 'adjustment',
      documentId: null,
      number: null,
      date: asOfDate,
      dueDate: asOfDate,
      total: -credit,
      paid: 0,
      remaining: -credit,
    });
    credit = 0;
  }

  const buckets = { notDue: 0, d1_7: 0, d8_30: 0, d31_60: 0, d61plus: 0 };
  let total = 0;
  let overdueTotal = 0;
  let maxDaysOverdue = 0;
  const detail = [];
  for (const item of items) {
    if (item.remaining <= 0) continue;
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
    if (daysOverdue > 0) {
      overdueTotal += item.remaining;
      if (daysOverdue > maxDaysOverdue) maxDaysOverdue = daysOverdue;
    }
    detail.push({ ...item, daysOverdue, bucket });
  }
  return { buckets, total, overdueTotal, maxDaysOverdue, creditRemaining: Math.max(0, credit), items: detail };
}

/**
 * Every party with an open amount past its due date, biggest first.
 * role: 'customer' | 'supplier'.
 */
export function computeOverdueList({ parties, documents, payments, openingBalances, role, asOf }, options = {}) {
  const rows = [];
  for (const party of parties || []) {
    if (role === 'supplier' && !party.isSupplier) continue;
    if (role === 'customer' && !party.isCustomer) continue;
    const aging = computeAging({ partyId: party.id, role, documents, payments, openingBalances, asOf }, options);
    if (!aging.overdueTotal) continue;
    rows.push({
      partyId: party.id,
      name: party.name,
      division: party.division,
      amount: aging.overdueTotal,
      daysLate: aging.maxDaysOverdue,
      invoices: aging.items.filter((item) => item.daysOverdue > 0),
    });
  }
  rows.sort((a, b) => b.amount - a.amount);
  return rows;
}

/**
 * Supplier invoices due within the next `withinDays` days (not yet due), and the
 * overdue ones, from each invoice's dueDate.
 */
export function computeSupplierDues({ parties, documents, payments, openingBalances, asOf, withinDays = 7 }, options = {}) {
  const asOfTime = new Date(`${asOf}T00:00:00Z`).getTime();
  const soon = [];
  const overdue = [];
  for (const party of parties || []) {
    if (!party.isSupplier) continue;
    const aging = computeAging({ partyId: party.id, role: 'supplier', documents, payments, openingBalances, asOf }, options);
    for (const item of aging.items) {
      if (item.kind !== 'document') continue;
      const dueTime = new Date(`${item.dueDate}T00:00:00Z`).getTime();
      const daysLeft = Number.isFinite(dueTime) ? Math.floor((dueTime - asOfTime) / DAY_MS) : 0;
      const row = {
        partyId: party.id,
        name: party.name,
        division: party.division,
        number: item.number,
        documentId: item.documentId,
        dueDate: item.dueDate,
        daysLeft,
        amount: item.remaining,
      };
      if (daysLeft < 0) overdue.push(row);
      else if (daysLeft <= withinDays) soon.push(row);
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
    if (!expense.accountId) continue;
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
  for (const opening of (openingBalances || []).filter((row) => row.partyId === partyId && row.role === role)) {
    if (Math.trunc(opening.amount || 0) === 0) continue;
    push({
      date: String(opening.date || opening.createdAt || '').slice(0, 10),
      kind: 'opening',
      refId: opening.id,
      label: 'openingBalance',
      // A supplier opening balance is money owed to him: a credit, like his purchases.
      debit: role === 'supplier' ? 0 : Math.trunc(opening.amount),
      credit: role === 'supplier' ? Math.trunc(opening.amount) : 0,
    }, opening);
  }
  const wanted = role === 'supplier'
    ? ['purchase', 'purchaseReturn', 'purchaseCredit']
    : ['sale', 'saleReturn', 'compensation'];
  for (const document of documents || []) {
    if (document.partyId !== partyId || !wanted.includes(document.type)) continue;
    const totals = computeDocumentTotals(document);
    const details = statementLineDetails(document, totals, itemById);
    const paidNow = Math.trunc(document.paidNow || 0);
    if (role === 'customer') {
      if (document.type === 'sale') {
        push({ date: document.date, kind: 'document', refId: document.id, number: document.number, documentType: document.type, label: 'sale', debit: totals.total, credit: 0, details }, document);
        if (paidNow) push({ date: document.date, kind: 'paidNow', refId: document.id, number: document.number, label: 'paidNow', debit: 0, credit: paidNow }, document);
      } else {
        push({ date: document.date, kind: 'document', refId: document.id, number: document.number, documentType: document.type, label: document.type, debit: 0, credit: totals.total, details }, document);
        if (paidNow) push({ date: document.date, kind: 'paidNow', refId: document.id, number: document.number, label: 'refundPaid', debit: paidNow, credit: 0 }, document);
      }
    } else if (document.type === 'purchase') {
      push({ date: document.date, kind: 'document', refId: document.id, number: document.number, documentType: document.type, label: 'purchase', debit: 0, credit: totals.total, details }, document);
      if (paidNow) push({ date: document.date, kind: 'paidNow', refId: document.id, number: document.number, label: 'paidNow', debit: paidNow, credit: 0 }, document);
    } else {
      push({ date: document.date, kind: 'document', refId: document.id, number: document.number, documentType: document.type, label: document.type, debit: totals.total, credit: 0, details }, document);
      if (paidNow) push({ date: document.date, kind: 'paidNow', refId: document.id, number: document.number, label: 'refundReceived', debit: 0, credit: paidNow }, document);
    }
  }
  for (const payment of payments || []) {
    if (payment.partyId !== partyId || payment.role !== role) continue;
    const counts = chequeCountsForParty(payment, mode);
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
    const label = cheque
      ? (counts ? (payment.direction === 'in' ? 'chequeReceived' : 'chequeIssued') : `cheque.${cheque.status}`)
      : (payment.direction === 'in' ? 'collection' : 'payment');
    if (!counts) {
      // A bounced or cancelled cheque is shown for the record but moves nothing.
      push({ date: payment.date, kind: 'chequeVoid', refId: payment.id, label, debit: 0, credit: 0, chequeNumber: cheque ? cheque.number : '', chequeStatus: cheque ? cheque.status : '' }, payment);
      continue;
    }
    if (isCredit) {
      push({ date: payment.date, kind: 'payment', refId: payment.id, label, debit: 0, credit: moved, chequeNumber: cheque ? cheque.number : '', chequeStatus: cheque ? cheque.status : '' }, payment);
    } else {
      push({ date: payment.date, kind: 'payment', refId: payment.id, label, debit: moved, credit: 0, chequeNumber: cheque ? cheque.number : '', chequeStatus: cheque ? cheque.status : '' }, payment);
    }
  }
  rows.sort(compareChronological);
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
export function movementHistoricalBalance({ partyId, role, refId, documents, payments, openingBalances }, options = {}) {
  const rows = buildStatement({ partyId, role, documents, payments, openingBalances }, options);
  const own = rows.filter((row) => row.refId === refId);
  if (!own.length) return null;
  const firstAt = rows.indexOf(own[0]);
  const previous = firstAt > 0 ? rows[firstAt - 1].balanceAfter : 0;
  const current = own[own.length - 1].balanceAfter;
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
  return divRoundHalfUp(Math.trunc(amount) * Math.trunc(part), Math.trunc(whole));
}
