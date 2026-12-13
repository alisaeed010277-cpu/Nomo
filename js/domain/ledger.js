// Document totals, party balances, aging, account balances and statements.
// Everything here is pure: it takes source records and returns derived numbers.
// documents.totals is never stored (resolution 2); it is recomputed from lines.

import { applyBasisPoints, distributeProportionally, lineTotal, divRoundHalfUp } from './money.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

/** Line and document totals in piasters. Invoice discount is also spread over the lines. */
export function computeDocumentTotals(document) {
  const sourceLines = Array.isArray(document && document.lines) ? document.lines : [];
  const lines = sourceLines.map((line, index) => {
    const gross = lineTotal(line.qty3 || 0, line.unitPrice || 0);
    let discountAmount = 0;
    if (line.discountType === 'percent') discountAmount = applyBasisPoints(gross, line.discountValue || 0);
    else if (line.discountType === 'amount') discountAmount = Math.trunc(line.discountValue || 0);
    discountAmount = clamp(discountAmount, 0, gross);
    return { ...line, index, gross, discountAmount, net: gross - discountAmount };
  });
  const subtotal = lines.reduce((sum, line) => sum + line.net, 0);
  const lineDiscountTotal = lines.reduce((sum, line) => sum + line.discountAmount, 0);
  const discount = document && document.invoiceDiscount ? document.invoiceDiscount : null;
  let invoiceDiscountAmount = 0;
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
export function computePartyBalances({ parties, openingBalances, documents, payments }) {
  const result = new Map();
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
    if (payment.role === 'customer') {
      entry.customer += payment.direction === 'out' ? amount : -(amount + discount);
    } else if (payment.role === 'supplier') {
      entry.supplier += payment.direction === 'in' ? amount : -(amount + discount);
    }
    entry.paymentCount += 1;
    if (!entry.lastActivity || payment.date > entry.lastActivity) entry.lastActivity = payment.date;
  }
  return result;
}

function bucketFor(daysOverdue) {
  if (daysOverdue <= 0) return 'notDue';
  if (daysOverdue <= 30) return 'd1_30';
  if (daysOverdue <= 60) return 'd31_60';
  if (daysOverdue <= 90) return 'd61_90';
  return 'd90plus';
}

/**
 * Aging for one party and role. Unallocated credit is applied to the oldest open
 * invoices first (FIFO). The opening balance is treated as the oldest open item.
 */
export function computeAging({ partyId, role, documents, payments, openingBalances, asOf }) {
  const asOfTime = new Date(`${asOf || new Date().toISOString().slice(0, 10)}T00:00:00Z`).getTime();
  const type = role === 'supplier' ? 'purchase' : 'sale';
  const items = [];
  const opening = (openingBalances || []).find((row) => row.partyId === partyId && row.role === role);
  if (opening && Math.trunc(opening.amount || 0) > 0) {
    items.push({
      kind: 'opening',
      documentId: opening.id,
      number: null,
      date: '1970-01-01',
      dueDate: '1970-01-01',
      total: Math.trunc(opening.amount),
      paid: 0,
      remaining: Math.trunc(opening.amount),
    });
  }
  for (const document of documents || []) {
    if (document.partyId !== partyId || document.type !== type) continue;
    const totals = computeDocumentTotals(document);
    const paid = Math.trunc(document.paidNow || 0);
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
  items.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  let credit = 0;
  for (const payment of payments || []) {
    if (payment.partyId !== partyId || payment.role !== role) continue;
    const amount = Math.trunc(payment.amount || 0) + Math.trunc(payment.discount || 0);
    const isCredit = role === 'customer' ? payment.direction === 'in' : payment.direction === 'out';
    credit += isCredit ? amount : -amount;
  }
  for (const item of items) {
    if (credit <= 0) break;
    const applied = Math.min(credit, Math.max(0, item.remaining));
    item.remaining -= applied;
    credit -= applied;
  }
  const buckets = { notDue: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90plus: 0 };
  let total = 0;
  const detail = [];
  for (const item of items) {
    if (item.remaining <= 0) continue;
    const dueTime = new Date(`${item.dueDate}T00:00:00Z`).getTime();
    const daysOverdue = Math.floor((asOfTime - dueTime) / DAY_MS);
    const bucket = bucketFor(daysOverdue);
    buckets[bucket] += item.remaining;
    total += item.remaining;
    detail.push({ ...item, daysOverdue, bucket });
  }
  return { buckets, total, creditRemaining: Math.max(0, credit), items: detail };
}

/**
 * Account balances and movements (cash basis).
 * balance = opening + inflows - outflows, and transfers never change the grand total.
 */
export function computeAccountBalances({ accounts, documents, payments, transfers, expenses }) {
  const movements = new Map();
  const ensure = (accountId) => {
    if (!movements.has(accountId)) movements.set(accountId, []);
    return movements.get(accountId);
  };
  for (const payment of payments || []) {
    if (!payment.accountId) continue;
    const amount = Math.trunc(payment.amount || 0);
    const signed = payment.direction === 'in' ? amount : -amount;
    ensure(payment.accountId).push({
      date: payment.date,
      kind: payment.direction === 'in' ? 'collection' : 'payment',
      refId: payment.id,
      partyId: payment.partyId,
      division: payment.division,
      amount: signed,
    });
  }
  for (const document of documents || []) {
    const paidNow = Math.trunc(document.paidNow || 0);
    if (!paidNow || !document.paidAccountId) continue;
    let signed = 0;
    if (document.type === 'sale') signed = paidNow;
    else if (document.type === 'purchase') signed = -paidNow;
    else if (document.type === 'saleReturn') signed = -paidNow;
    else if (document.type === 'purchaseReturn') signed = paidNow;
    if (!signed) continue;
    ensure(document.paidAccountId).push({
      date: document.date,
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
      kind: 'expense',
      refId: expense.id,
      division: expense.scope,
      amount: -Math.trunc(expense.amount || 0),
    });
  }
  for (const transfer of transfers || []) {
    const amount = Math.trunc(transfer.amount || 0);
    ensure(transfer.fromAccountId).push({ date: transfer.date, kind: 'transferOut', refId: transfer.id, amount: -amount });
    ensure(transfer.toAccountId).push({ date: transfer.date, kind: 'transferIn', refId: transfer.id, amount });
  }
  const result = new Map();
  let treasuryTotal = 0;
  for (const account of accounts || []) {
    const rows = (movements.get(account.id) || []).slice().sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      return String(a.refId) < String(b.refId) ? -1 : 1;
    });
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

/** Statement rows for one party and role, oldest first, with a running balance. */
export function buildStatement({ partyId, role, documents, payments, openingBalances }) {
  const rows = [];
  const opening = (openingBalances || []).find((row) => row.partyId === partyId && row.role === role);
  if (opening && Math.trunc(opening.amount || 0) !== 0) {
    rows.push({
      date: opening.createdAt ? String(opening.createdAt).slice(0, 10) : '1970-01-01',
      kind: 'opening',
      refId: opening.id,
      label: 'openingBalance',
      debit: Math.trunc(opening.amount),
      credit: 0,
    });
  }
  const wanted = role === 'supplier'
    ? ['purchase', 'purchaseReturn', 'purchaseCredit']
    : ['sale', 'saleReturn', 'compensation'];
  for (const document of documents || []) {
    if (document.partyId !== partyId || !wanted.includes(document.type)) continue;
    const totals = computeDocumentTotals(document);
    const paidNow = Math.trunc(document.paidNow || 0);
    if (role === 'customer') {
      if (document.type === 'sale') {
        rows.push({ date: document.date, kind: 'document', refId: document.id, number: document.number, documentType: document.type, label: 'sale', debit: totals.total, credit: 0 });
        if (paidNow) rows.push({ date: document.date, kind: 'paidNow', refId: document.id, number: document.number, label: 'paidNow', debit: 0, credit: paidNow });
      } else {
        rows.push({ date: document.date, kind: 'document', refId: document.id, number: document.number, documentType: document.type, label: document.type, debit: 0, credit: totals.total });
        if (paidNow) rows.push({ date: document.date, kind: 'paidNow', refId: document.id, number: document.number, label: 'refundPaid', debit: paidNow, credit: 0 });
      }
    } else if (document.type === 'purchase') {
      rows.push({ date: document.date, kind: 'document', refId: document.id, number: document.number, documentType: document.type, label: 'purchase', debit: 0, credit: totals.total });
      if (paidNow) rows.push({ date: document.date, kind: 'paidNow', refId: document.id, number: document.number, label: 'paidNow', debit: paidNow, credit: 0 });
    } else {
      rows.push({ date: document.date, kind: 'document', refId: document.id, number: document.number, documentType: document.type, label: document.type, debit: totals.total, credit: 0 });
      if (paidNow) rows.push({ date: document.date, kind: 'paidNow', refId: document.id, number: document.number, label: 'refundReceived', debit: 0, credit: paidNow });
    }
  }
  for (const payment of payments || []) {
    if (payment.partyId !== partyId || payment.role !== role) continue;
    const amount = Math.trunc(payment.amount || 0);
    const discount = Math.trunc(payment.discount || 0);
    const isCredit = role === 'customer' ? payment.direction === 'in' : payment.direction === 'out';
    if (isCredit) {
      rows.push({ date: payment.date, kind: 'payment', refId: payment.id, label: payment.direction === 'in' ? 'collection' : 'payment', debit: 0, credit: amount + discount });
    } else {
      rows.push({ date: payment.date, kind: 'payment', refId: payment.id, label: 'refund', debit: amount, credit: 0 });
    }
  }
  rows.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    return String(a.refId) < String(b.refId) ? -1 : 1;
  });
  let balance = 0;
  return rows.map((row) => {
    balance += row.debit - row.credit;
    return { ...row, balanceAfter: balance };
  });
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
