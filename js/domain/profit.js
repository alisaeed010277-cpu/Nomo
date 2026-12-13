// Profit figures. Always derived from documents and expenses, never stored.
// Accrual basis for profit, cash basis for treasury (see reports.js).

import { DIVISION_IDS } from '../config/divisions.js';
import { computeDocumentTotals } from './ledger.js';
import { allocateSharedExpenses, monthOf, zeroShares } from './allocation.js';

export function inRange(date, range) {
  if (!range) return true;
  const value = String(date || '');
  if (range.from && value < range.from) return false;
  if (range.to && value > range.to) return false;
  return true;
}

export function filterByRange(records, range, dateField = 'date') {
  return (records || []).filter((record) => inRange(record[dateField], range));
}

/** Revenue, cost of goods sold and direct expenses for one division in a period. */
export function computeDivisionRevenue({ division, documents, docCosts, expenses, range }) {
  let sales = 0;
  let discounts = 0;
  let saleReturns = 0;
  let compensations = 0;
  let purchases = 0;
  let cogs = 0;
  for (const document of documents || []) {
    if (document.division !== division) continue;
    if (!inRange(document.date, range)) continue;
    const totals = computeDocumentTotals(document);
    const cost = docCosts && docCosts.get(document.id) ? docCosts.get(document.id).totalCost : 0;
    if (document.type === 'sale') {
      sales += totals.total;
      discounts += totals.discountTotal;
      cogs += cost;
    } else if (document.type === 'saleReturn') {
      saleReturns += totals.total;
      cogs -= cost;
    } else if (document.type === 'compensation') {
      compensations += totals.total;
      cogs += cost;
    } else if (document.type === 'purchase') {
      purchases += totals.total;
    }
  }
  let directExpenses = 0;
  for (const expense of expenses || []) {
    if (expense.scope !== division) continue;
    if (!inRange(expense.date, range)) continue;
    directExpenses += Math.trunc(expense.amount || 0);
  }
  const netSales = sales - discounts - saleReturns - compensations;
  const grossProfit = netSales - cogs;
  const contributionMargin = grossProfit - directExpenses;
  return {
    division,
    sales,
    discounts,
    saleReturns,
    compensations,
    purchases,
    netSales,
    cogs,
    grossProfit,
    directExpenses,
    contributionMargin,
  };
}

/** Net sales per division per month, computed from documents (input for salesShare). */
export function netSalesByMonth(documents, range) {
  const out = {};
  for (const document of documents || []) {
    if (!DIVISION_IDS.includes(document.division)) continue;
    if (!inRange(document.date, range)) continue;
    const month = monthOf(document.date);
    if (!out[month]) out[month] = zeroShares();
    if (document.type === 'sale') {
      const totals = computeDocumentTotals(document);
      out[month][document.division] += totals.total - totals.discountTotal;
    } else if (document.type === 'saleReturn' || document.type === 'compensation') {
      const totals = computeDocumentTotals(document);
      out[month][document.division] -= totals.total;
    }
  }
  return out;
}

/**
 * Full profit picture for a period: every division plus the company.
 * companyNetProfit is always the sum of contributions minus shared expenses,
 * so it does not depend on the allocation method.
 */
export function computeProfit({ documents, docCosts, expenses, policies, range }) {
  const divisions = {};
  for (const division of DIVISION_IDS) {
    divisions[division] = computeDivisionRevenue({ division, documents, docCosts, expenses, range });
  }
  const periodExpenses = filterByRange(expenses, range);
  const sharedExpenses = periodExpenses
    .filter((expense) => expense.scope === 'shared')
    .reduce((sum, expense) => sum + Math.trunc(expense.amount || 0), 0);
  const allocation = allocateSharedExpenses({
    expenses: periodExpenses,
    policies,
    salesByDivisionByMonth: netSalesByMonth(documents, range),
  });
  let contributionTotal = 0;
  for (const division of DIVISION_IDS) {
    const figures = divisions[division];
    const allocated = allocation.byDivision[division] || 0;
    figures.allocatedShared = allocated;
    figures.netProfit = figures.contributionMargin - allocated;
    contributionTotal += figures.contributionMargin;
  }
  const companyNetProfit = contributionTotal - sharedExpenses;
  return {
    range,
    divisions,
    sharedExpenses,
    directExpensesTotal: DIVISION_IDS.reduce((sum, division) => sum + divisions[division].directExpenses, 0),
    contributionTotal,
    allocation,
    allocatedTotal: allocation.allocatedTotal,
    unallocatedShared: allocation.unallocated,
    policyConfigured: allocation.policyConfigured,
    companyNetProfit,
    salesTotal: DIVISION_IDS.reduce((sum, division) => sum + divisions[division].sales, 0),
    netSalesTotal: DIVISION_IDS.reduce((sum, division) => sum + divisions[division].netSales, 0),
    cogsTotal: DIVISION_IDS.reduce((sum, division) => sum + divisions[division].cogs, 0),
    grossProfitTotal: DIVISION_IDS.reduce((sum, division) => sum + divisions[division].grossProfit, 0),
  };
}

/** True when the profit identity holds: sum of division nets equals the company net. */
export function profitIdentityHolds(profit) {
  const sum = DIVISION_IDS.reduce((acc, division) => acc + profit.divisions[division].netProfit, 0);
  return sum === profit.companyNetProfit && profit.unallocatedShared === 0;
}

/** Monthly income statement for one division. */
export function incomeStatement({ division, documents, docCosts, expenses, policies, range }) {
  const profit = computeProfit({ documents, docCosts, expenses, policies, range });
  const figures = profit.divisions[division];
  const rows = [
    { key: 'sales', amount: figures.sales },
    { key: 'discounts', amount: -figures.discounts },
    { key: 'saleReturns', amount: -figures.saleReturns },
    { key: 'compensations', amount: -figures.compensations },
    { key: 'netSales', amount: figures.netSales, total: true },
    { key: 'cogs', amount: -figures.cogs },
    { key: 'grossProfit', amount: figures.grossProfit, total: true },
    { key: 'directExpenses', amount: -figures.directExpenses },
    { key: 'contributionMargin', amount: figures.contributionMargin, total: true },
  ];
  const allocationRows = profit.allocation.byCategory
    .filter((row) => row.allocated && row.shares && row.shares[division])
    .map((row) => ({ key: 'allocatedShared', amount: -row.shares[division], label: row.category, month: row.month }));
  return {
    division,
    rows,
    allocationRows,
    allocatedShared: figures.allocatedShared,
    netProfit: figures.netProfit,
    allocationConfigured: profit.policyConfigured,
  };
}
