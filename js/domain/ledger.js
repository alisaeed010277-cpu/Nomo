// Party balances, aging (FIFO), treasury. Pure functions over source records.
import { documentTotals } from './stock.js';

const live = (arr) => arr.filter((r) => !r.deletedAt);

// Balance for one party+role. Positive customer = owed TO us; positive supplier = owed BY us.
export function partyBalance(partyId, role, data) {
  let bal = 0;
  for (const ob of live(data.openingBalances)) {
    if (ob.partyId === partyId && ob.role === role) bal += ob.amount;
  }
  for (const doc of live(data.documents)) {
    if (doc.partyId !== partyId) continue;
    const t = documentTotals(doc);
    if (role === 'customer') {
      if (doc.type === 'sale') bal += t.total - t.paidNow;
      else if (doc.type === 'saleReturn' || doc.type === 'compensation') bal -= t.total - t.paidNow;
    } else {
      if (doc.type === 'purchase') bal += t.total - t.paidNow;
      else if (doc.type === 'purchaseReturn' || doc.type === 'purchaseCredit') bal -= t.total - t.paidNow;
    }
  }
  for (const p of live(data.payments)) {
    if (p.partyId !== partyId || p.role !== role) continue;
    // amount + discount settle the balance; direction must match role normally,
    // opposite direction (cash refund) increases it back.
    const settle = (p.amount || 0) + (p.discount || 0);
    const normal = (role === 'customer' && p.direction === 'in') || (role === 'supplier' && p.direction === 'out');
    bal += normal ? -settle : settle;
  }
  return bal;
}

export function allPartyBalances(data) {
  const map = new Map(); // partyId -> {customer, supplier}
  for (const party of live(data.parties)) {
    map.set(party.id, {
      customer: party.isCustomer ? partyBalance(party.id, 'customer', data) : 0,
      supplier: party.isSupplier ? partyBalance(party.id, 'supplier', data) : 0,
    });
  }
  return map;
}

// Open documents for a party+role with remaining amounts after allocations + FIFO credits.
export function openDocuments(partyId, role, data) {
  const debitTypes = role === 'customer' ? ['sale'] : ['purchase'];
  const creditTypes = role === 'customer' ? ['saleReturn', 'compensation'] : ['purchaseReturn', 'purchaseCredit'];
  const docs = live(data.documents)
    .filter((d) => d.partyId === partyId && debitTypes.includes(d.type))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.createdAt < b.createdAt ? -1 : 1))
    .map((d) => {
      const t = documentTotals(d);
      return { doc: d, total: t.total, remaining: t.total - t.paidNow, dueDate: d.dueDate || d.date };
    })
    .filter((x) => x.remaining > 0);
  // credits: opening negative, return docs unpaid part, payments settle (allocated first)
  let credit = 0;
  for (const ob of live(data.openingBalances)) {
    if (ob.partyId === partyId && ob.role === role && ob.amount < 0) credit += -ob.amount;
    if (ob.partyId === partyId && ob.role === role && ob.amount > 0) {
      docs.unshift({ doc: null, total: ob.amount, remaining: ob.amount, dueDate: ob.date || '0000-01-01', opening: true });
    }
  }
  for (const doc of live(data.documents)) {
    if (doc.partyId !== partyId || !creditTypes.includes(doc.type)) continue;
    const t = documentTotals(doc);
    credit += t.total - t.paidNow;
  }
  const allocated = new Map();
  for (const p of live(data.payments)) {
    if (p.partyId !== partyId || p.role !== role) continue;
    const normal = (role === 'customer' && p.direction === 'in') || (role === 'supplier' && p.direction === 'out');
    const settle = (p.amount || 0) + (p.discount || 0);
    if (!normal) { credit -= settle; continue; }
    let left = settle;
    for (const a of p.allocations || []) {
      const use = Math.min(left, a.amount || 0);
      allocated.set(a.documentId, (allocated.get(a.documentId) || 0) + use);
      left -= use;
    }
    credit += left;
  }
  for (const x of docs) {
    if (x.doc && allocated.has(x.doc.id)) x.remaining -= allocated.get(x.doc.id);
  }
  // FIFO: apply remaining credit to oldest first
  for (const x of docs) {
    if (credit <= 0) break;
    const use = Math.min(credit, Math.max(0, x.remaining));
    x.remaining -= use;
    credit -= use;
  }
  return docs.filter((x) => x.remaining > 0);
}

export function agingBuckets(partyId, role, data, today) {
  const buckets = { notDue: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90plus: 0, total: 0 };
  const todayMs = Date.parse(today + 'T00:00:00Z');
  for (const x of openDocuments(partyId, role, data)) {
    const dueMs = Date.parse((x.dueDate || today) + 'T00:00:00Z');
    const overdue = Math.floor((todayMs - dueMs) / 86400000);
    if (overdue <= 0) buckets.notDue += x.remaining;
    else if (overdue <= 30) buckets.d1_30 += x.remaining;
    else if (overdue <= 60) buckets.d31_60 += x.remaining;
    else if (overdue <= 90) buckets.d61_90 += x.remaining;
    else buckets.d90plus += x.remaining;
    buckets.total += x.remaining;
  }
  return buckets;
}

// Treasury: balance per account. Returns Map accountId -> piasters.
export function accountBalances(data) {
  const map = new Map();
  for (const a of live(data.accounts)) map.set(a.id, a.openingBalance || 0);
  const add = (id, amt) => { if (id && map.has(id)) map.set(id, map.get(id) + amt); };
  for (const doc of live(data.documents)) {
    const paid = doc.paidNow || 0;
    if (!paid || !doc.paidAccountId) continue;
    if (doc.type === 'sale') add(doc.paidAccountId, paid);
    else if (doc.type === 'purchase') add(doc.paidAccountId, -paid);
    else if (doc.type === 'saleReturn' || doc.type === 'compensation') add(doc.paidAccountId, -paid);
    else if (doc.type === 'purchaseReturn' || doc.type === 'purchaseCredit') add(doc.paidAccountId, paid);
  }
  for (const p of live(data.payments)) {
    add(p.accountId, p.direction === 'in' ? (p.amount || 0) : -(p.amount || 0));
  }
  for (const e of live(data.expenses)) add(e.accountId, -(e.amount || 0));
  for (const tr of live(data.transfers)) {
    add(tr.fromAccountId, -(tr.amount || 0));
    add(tr.toAccountId, tr.amount || 0);
  }
  return map;
}
