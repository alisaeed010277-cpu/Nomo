// Profit figures. Always derived from documents and expenses, never stored.
// Accrual basis for profit, cash basis for treasury (see reports.js).
//
// M3 profit model (the allocation idea is gone; js/domain/allocation.js stays on disk
// but is imported by no screen, and no allocationPolicies row is read here):
//   netSales(division)      = sales - invoice discounts - sale returns
//   grossProfit(division)   = netSales - COGS
//   divisionProfit(division)= grossProfit - direct expenses of that division
//   companyNetProfit        = sum of the three divisionProfit values - shared expenses
// Shared expenses live only under المجمّع; a division holds only its own direct expenses.

import { DIVISION_IDS } from '../config/divisions.js';
import { computeDocumentTotals } from './ledger.js';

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

/** Revenue, cost of goods sold, direct expenses and division profit for one period. */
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
      // `sales` is the GROSS line value, before any discount: the income statement prints
      // sales, then discounts as a negative line, then net sales, and the three have to
      // add up. Totals.total is already net of the invoice discount, so adding it here and
      // subtracting discounts below took the discount off twice — the dashboard showed
      // 2,230.98 of net sales where the month's own report totalled 2,370.49 net.
      sales += totals.subtotal + totals.lineDiscountTotal;
      discounts += totals.discountTotal;
      cogs += cost;
    } else if (document.type === 'saleReturn') {
      saleReturns += totals.total;
      cogs -= cost;
    } else if (document.type === 'compensation') {
      // Hidden from the menus since M3; old records still count, exactly as before.
      compensations += totals.total;
      cogs += cost;
    } else if (document.type === 'purchase') {
      purchases += totals.total;
    } else if (document.type === 'purchaseReturn') {
      // Net purchases: the dashboard card sits beside net sales, so a purchase
      // return must come off it instead of leaving the gross figure standing.
      purchases -= totals.total;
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
  const divisionProfit = grossProfit - directExpenses;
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
    divisionProfit,
    // kept under its old name so older callers keep working
    contributionMargin: divisionProfit,
  };
}

/** Net sales per division per month, computed from documents. */
export function netSalesByMonth(documents, range) {
  const out = {};
  for (const document of documents || []) {
    if (!DIVISION_IDS.includes(document.division)) continue;
    if (!inRange(document.date, range)) continue;
    const month = String(document.date || '').slice(0, 7);
    if (!out[month]) out[month] = { chicks: 0, feed: 0, meds: 0 };
    if (document.type === 'sale') {
      const totals = computeDocumentTotals(document);
      out[month][document.division] += totals.total;
    } else if (document.type === 'saleReturn' || document.type === 'compensation') {
      const totals = computeDocumentTotals(document);
      out[month][document.division] -= totals.total;
    }
  }
  return out;
}

/** Full profit picture for a period: every division plus the company. */
export function computeProfit({ documents, docCosts, expenses, range }) {
  const divisions = {};
  for (const division of DIVISION_IDS) {
    divisions[division] = computeDivisionRevenue({ division, documents, docCosts, expenses, range });
  }
  const periodExpenses = filterByRange(expenses, range);
  const sharedExpenses = periodExpenses
    .filter((expense) => expense.scope === 'shared')
    .reduce((sum, expense) => sum + Math.trunc(expense.amount || 0), 0);
  const divisionProfitTotal = DIVISION_IDS.reduce((sum, division) => sum + divisions[division].divisionProfit, 0);
  const directExpensesTotal = DIVISION_IDS.reduce((sum, division) => sum + divisions[division].directExpenses, 0);
  return {
    range,
    divisions,
    sharedExpenses,
    directExpensesTotal,
    divisionProfitTotal,
    contributionTotal: divisionProfitTotal,
    companyNetProfit: divisionProfitTotal - sharedExpenses,
    salesTotal: DIVISION_IDS.reduce((sum, division) => sum + divisions[division].sales, 0),
    netSalesTotal: DIVISION_IDS.reduce((sum, division) => sum + divisions[division].netSales, 0),
    cogsTotal: DIVISION_IDS.reduce((sum, division) => sum + divisions[division].cogs, 0),
    grossProfitTotal: DIVISION_IDS.reduce((sum, division) => sum + divisions[division].grossProfit, 0),
  };
}

/** True when the profit identity holds: sum of division profits minus shared = company net. */
export function profitIdentityHolds(profit) {
  const sum = DIVISION_IDS.reduce((acc, division) => acc + profit.divisions[division].divisionProfit, 0);
  return sum - profit.sharedExpenses === profit.companyNetProfit;
}

/** Income statement for one division. */
export function incomeStatement({ division, documents, docCosts, expenses, range }) {
  const profit = computeProfit({ documents, docCosts, expenses, range });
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
    { key: 'divisionProfit', amount: figures.divisionProfit, total: true },
  ];
  return { division, rows, divisionProfit: figures.divisionProfit };
}

/** Consolidated income statement: the three divisions side by side, shared, company net. */
export function companyIncomeStatement({ documents, docCosts, expenses, range }) {
  const profit = computeProfit({ documents, docCosts, expenses, range });
  return {
    range,
    divisions: DIVISION_IDS.map((division) => ({
      division,
      netSales: profit.divisions[division].netSales,
      cogs: profit.divisions[division].cogs,
      grossProfit: profit.divisions[division].grossProfit,
      directExpenses: profit.divisions[division].directExpenses,
      divisionProfit: profit.divisions[division].divisionProfit,
    })),
    netSalesTotal: profit.netSalesTotal,
    cogsTotal: profit.cogsTotal,
    grossProfitTotal: profit.grossProfitTotal,
    directExpensesTotal: profit.directExpensesTotal,
    divisionProfitTotal: profit.divisionProfitTotal,
    sharedExpenses: profit.sharedExpenses,
    companyNetProfit: profit.companyNetProfit,
  };
}
