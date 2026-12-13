// Profit derivation. Accrual basis. Always derived, never stored as truth.
import { documentTotals } from './stock.js';
import { allocateMonth, DIVISIONS } from './allocation.js';

const live = (arr) => arr.filter((r) => !r.deletedAt);
export const monthOf = (date) => (date || '').slice(0, 7);
export const inRange = (date, from, to) => date >= from && date <= to;

// Per-division figures for a date range. cogsByDoc from replayStock.
export function divisionFigures(division, data, cogsByDoc, from, to) {
  let sales = 0, saleReturns = 0, compensations = 0, purchases = 0, purchaseReturns = 0, cogs = 0;
  for (const doc of live(data.documents)) {
    if (doc.division !== division || !inRange(doc.date, from, to)) continue;
    const t = documentTotals(doc);
    if (doc.type === 'sale') { sales += t.total; cogs += cogsByDoc.get(doc.id) || 0; }
    else if (doc.type === 'saleReturn') { saleReturns += t.total; cogs += cogsByDoc.get(doc.id) || 0; }
    else if (doc.type === 'compensation') compensations += t.total;
    else if (doc.type === 'purchase') purchases += t.total;
    else if (doc.type === 'purchaseReturn') purchaseReturns += t.total;
  }
  let directExpenses = 0;
  for (const e of live(data.expenses)) {
    if (e.scope === division && inRange(e.date, from, to)) directExpenses += e.amount;
  }
  const netSales = sales - saleReturns - compensations;
  const grossProfit = netSales - cogs;
  const contributionMargin = grossProfit - directExpenses;
  return { division, sales, saleReturns, compensations, netSales, purchases, purchaseReturns, cogs, grossProfit, directExpenses, contributionMargin };
}

// Full profit picture for a range. Allocation is computed month by month inside the range
// (policies are monthly), using each month's net sales for salesShare.
export function profitReport(data, cogsByDoc, from, to) {
  const figures = {};
  for (const d of DIVISIONS) figures[d] = divisionFigures(d, data, cogsByDoc, from, to);
  const months = [];
  let cur = monthOf(from);
  while (cur <= monthOf(to)) {
    months.push(cur);
    const [y, m] = cur.split('-').map(Number);
    cur = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  }
  const allocated = { chicks: 0, feed: 0, meds: 0 };
  const allocatedByCategory = {};
  let sharedTotal = 0, unallocated = 0, hasPolicy = false;
  for (const month of months) {
    const mFrom = month + '-01';
    const mTo = month + '-31';
    const rangeFrom = from > mFrom ? from : mFrom;
    const rangeTo = to < mTo ? to : mTo;
    const shared = live(data.expenses).filter((e) => e.scope === 'shared' && inRange(e.date, rangeFrom, rangeTo));
    sharedTotal += shared.reduce((a, e) => a + e.amount, 0);
    const netSales = {};
    for (const d of DIVISIONS) netSales[d] = divisionFigures(d, data, cogsByDoc, mFrom, mTo).netSales;
    const res = allocateMonth(live(data.allocationPolicies), month, shared, netSales);
    if (res.hasPolicy) hasPolicy = true;
    unallocated += res.unallocated;
    for (const d of DIVISIONS) allocated[d] += res.shares[d];
    for (const [cat, split] of Object.entries(res.byCategory)) {
      allocatedByCategory[cat] = allocatedByCategory[cat] || { chicks: 0, feed: 0, meds: 0 };
      for (const d of DIVISIONS) allocatedByCategory[cat][d] += split[d];
    }
  }
  const divisions = {};
  for (const d of DIVISIONS) {
    divisions[d] = {
      ...figures[d],
      allocatedShared: allocated[d],
      netProfit: figures[d].contributionMargin - allocated[d],
    };
  }
  const companyNetProfit = DIVISIONS.reduce((a, d) => a + divisions[d].contributionMargin, 0) - sharedTotal;
  return { divisions, sharedTotal, unallocated, hasPolicy, allocatedByCategory, companyNetProfit, from, to };
}
