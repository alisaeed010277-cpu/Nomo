// Report data builders (pure). Views render these; CSV/print reuse them.
import { documentTotals, effectiveLineNets } from './stock.js';
import { partyBalance, agingBuckets, accountBalances } from './ledger.js';
import { profitReport, inRange } from './profit.js';
import { DIVISIONS } from './allocation.js';

const live = (arr) => arr.filter((r) => !r.deletedAt);

export function salesPurchasesByPeriod(data, division, from, to) {
  const rows = [];
  for (const doc of live(data.documents)) {
    if (division !== 'all' && doc.division !== division) continue;
    if (!inRange(doc.date, from, to)) continue;
    const t = documentTotals(doc);
    rows.push({ date: doc.date, number: doc.number, type: doc.type, division: doc.division, partyId: doc.partyId, total: t.total, paidNow: t.paidNow, remaining: t.remaining });
  }
  return rows.sort((a, b) => (a.date < b.date ? -1 : 1));
}

export function itemProfitability(data, cogsByDoc, division, from, to) {
  const map = new Map();
  for (const doc of live(data.documents)) {
    if (doc.division !== division || !inRange(doc.date, from, to)) continue;
    if (doc.type !== 'sale' && doc.type !== 'saleReturn') continue;
    const nets = effectiveLineNets(doc);
    const sign = doc.type === 'sale' ? 1 : -1;
    (doc.lines || []).forEach((line, i) => {
      const r = map.get(line.itemId) || { itemId: line.itemId, qty3: 0, sales: 0 };
      r.qty3 += sign * (line.qty3 || 0);
      r.sales += sign * nets[i];
      map.set(line.itemId, r);
    });
  }
  // COGS per item approximated from movements share: use doc cogs split by line qty share is
  // imprecise; instead caller passes movements for exact per-item cogs.
  return [...map.values()];
}
export function itemCogsFromMovements(movements, division, from, to) {
  const map = new Map();
  for (const mv of movements) {
    if (mv.division !== division || !inRange(mv.date, from, to)) continue;
    if (mv.refType !== 'sale' && mv.refType !== 'saleReturn') continue;
    map.set(mv.itemId, (map.get(mv.itemId) || 0) + (mv.cogs || 0));
  }
  return map;
}

export function customerProfitability(data, cogsByDoc, division, from, to) {
  const map = new Map();
  for (const doc of live(data.documents)) {
    if (doc.division !== division || !inRange(doc.date, from, to)) continue;
    if (!['sale', 'saleReturn', 'compensation'].includes(doc.type)) continue;
    const t = documentTotals(doc);
    const r = map.get(doc.partyId) || { partyId: doc.partyId, netSales: 0, cogs: 0 };
    if (doc.type === 'sale') { r.netSales += t.total; r.cogs += cogsByDoc.get(doc.id) || 0; }
    else if (doc.type === 'saleReturn') { r.netSales -= t.total; r.cogs += cogsByDoc.get(doc.id) || 0; }
    else r.netSales -= t.total;
    map.set(doc.partyId, r);
  }
  return [...map.values()].map((r) => ({ ...r, grossProfit: r.netSales - r.cogs }))
    .sort((a, b) => b.grossProfit - a.grossProfit);
}

export function agingReport(data, division, role, today) {
  return live(data.parties)
    .filter((p) => (division === 'all' || p.division === division) && (role === 'customer' ? p.isCustomer : p.isSupplier))
    .map((p) => ({ party: p, balance: partyBalance(p.id, role, data), buckets: agingBuckets(p.id, role, data, today) }))
    .filter((r) => r.balance !== 0 || r.buckets.total !== 0)
    .sort((a, b) => b.balance - a.balance);
}

export function treasuryMovement(data, from, to) {
  const rows = [];
  for (const doc of live(data.documents)) {
    if (!doc.paidNow || !doc.paidAccountId || !inRange(doc.date, from, to)) continue;
    const sign = ['sale', 'purchaseReturn', 'purchaseCredit'].includes(doc.type) ? 1 : -1;
    rows.push({ date: doc.date, accountId: doc.paidAccountId, amount: sign * doc.paidNow, ref: doc.number, kind: doc.type });
  }
  for (const p of live(data.payments)) {
    if (!inRange(p.date, from, to)) continue;
    rows.push({ date: p.date, accountId: p.accountId, amount: p.direction === 'in' ? p.amount : -p.amount, ref: p.id, kind: 'payment' });
  }
  for (const e of live(data.expenses)) {
    if (!inRange(e.date, from, to)) continue;
    rows.push({ date: e.date, accountId: e.accountId, amount: -e.amount, ref: e.category, kind: 'expense' });
  }
  for (const tr of live(data.transfers)) {
    if (!inRange(tr.date, from, to)) continue;
    rows.push({ date: tr.date, accountId: tr.fromAccountId, amount: -tr.amount, ref: 'transfer', kind: 'transfer' });
    rows.push({ date: tr.date, accountId: tr.toAccountId, amount: tr.amount, ref: 'transfer', kind: 'transfer' });
  }
  return rows.sort((a, b) => (a.date < b.date ? -1 : 1));
}

export function expensesByCategory(data, from, to) {
  const map = new Map();
  for (const e of live(data.expenses)) {
    if (!inRange(e.date, from, to)) continue;
    const key = `${e.scope}|${e.category}`;
    const r = map.get(key) || { scope: e.scope, category: e.category, total: 0, count: 0 };
    r.total += e.amount; r.count += 1;
    map.set(key, r);
  }
  return [...map.values()].sort((a, b) => b.total - a.total);
}

export function stockValuation(data, stockState, division) {
  return live(data.items)
    .filter((i) => division === 'all' || i.division === division)
    .map((item) => {
      const st = stockState.items.get(item.id) || { qty3: 0, value: 0, avgCost: 0 };
      return { item, qty3: st.qty3, value: st.value, avgCost: st.avgCost };
    });
}

export function slowMoving(data, division, from, to) {
  const sold = new Set();
  for (const doc of live(data.documents)) {
    if (doc.division !== division || doc.type !== 'sale' || !inRange(doc.date, from, to)) continue;
    for (const l of doc.lines || []) sold.add(l.itemId);
  }
  return live(data.items).filter((i) => i.division === division && i.active && !sold.has(i.id));
}

export function nearExpiry(data, stockState, today, withinDays) {
  const todayMs = Date.parse(today + 'T00:00:00Z');
  const rows = [];
  for (const item of live(data.items)) {
    if (item.division !== 'meds') continue;
    const st = stockState.items.get(item.id);
    if (!st) continue;
    for (const lot of st.lots || []) {
      if (!lot.expiry || lot.qty3 <= 0) continue;
      const days = Math.floor((Date.parse(lot.expiry + 'T00:00:00Z') - todayMs) / 86400000);
      if (days <= withinDays) rows.push({ item, lotNo: lot.lotNo, expiry: lot.expiry, qty3: lot.qty3, daysLeft: days });
    }
  }
  return rows.sort((a, b) => a.daysLeft - b.daysLeft);
}

export function itemsWithoutCost(data, stockState, division) {
  return live(data.items).filter((i) => {
    if (division !== 'all' && i.division !== division) return false;
    if (!i.active) return false;
    if (!i.tracksStock) return !i.defaultCost;
    const st = stockState.items.get(i.id);
    return !i.defaultCost && (!st || st.qty3 <= 0 || st.value <= 0);
  });
}

export function monthlyIncomeStatement(data, cogsByDoc, month) {
  return profitReport(data, cogsByDoc, month + '-01', month + '-31');
}

export { accountBalances, DIVISIONS };
