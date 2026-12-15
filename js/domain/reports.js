// Report builders. Each returns { id, columns, rows, totals } so one generic
// table renderer can draw it, print it and export it as CSV.

import { DIVISION_IDS, DOCUMENT_TYPE_ROLE, divisionSuffix, itemDisplayName } from '../config/divisions.js';
import { computeDocumentTotals, computeAging, buildStatement, computePartyBalances } from './ledger.js';
import { inRange, computeProfit, incomeStatement } from './profit.js';
import { divRoundHalfUp } from './money.js';
import { costPerBaseUnit, expiryReport as buildExpiryReport } from './stock.js';
import { todayFigures } from './treasury.js';
import { chequeAlerts, isChequePayment } from './cheques.js';

function money(value) {
  return Math.trunc(value || 0);
}

function emptyTotals(columns) {
  const totals = {};
  for (const column of columns) if (column.total) totals[column.key] = 0;
  return totals;
}

function sumInto(totals, row) {
  for (const key of Object.keys(totals)) totals[key] += Math.trunc(row[key] || 0);
  return totals;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function salesAndPurchasesReport({ documents, range, division, type, parties, mixedDivisions }) {
  const partyById = new Map((parties || []).map((party) => [party.id, party]));
  const columns = [
    { key: 'date', labelKey: 'reports.columns.date', type: 'date' },
    { key: 'number', labelKey: 'reports.columns.number', type: 'text' },
    { key: 'party', labelKey: 'reports.columns.party', type: 'text' },
    { key: 'items', labelKey: 'reports.columns.items', type: 'number' },
    { key: 'subtotal', labelKey: 'reports.columns.subtotal', type: 'money', total: true },
    { key: 'discount', labelKey: 'reports.columns.discount', type: 'money', total: true },
    { key: 'total', labelKey: 'reports.columns.total', type: 'money', total: true },
    { key: 'paidNow', labelKey: 'reports.columns.paidNow', type: 'money', total: true },
  ];
  const totals = emptyTotals(columns);
  const rows = [];
  for (const document of documents || []) {
    if (division && division !== 'consolidated' && document.division !== division) continue;
    if (type && document.type !== type) continue;
    if (!inRange(document.date, range)) continue;
    const docTotals = computeDocumentTotals(document);
    const party = partyById.get(document.partyId);
    const partyName = party ? party.name : '';
    const row = {
      date: document.date,
      number: document.number,
      party: mixedDivisions ? `${partyName}${divisionSuffix(document.division)}` : partyName,
      partyId: document.partyId,
      division: document.division,
      items: docTotals.lines.length,
      subtotal: docTotals.subtotal,
      discount: docTotals.discountTotal,
      total: docTotals.total,
      paidNow: money(document.paidNow),
    };
    rows.push(row);
    sumInto(totals, row);
  }
  rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return { id: `ledger-${type}`, columns, rows, totals };
}

export function itemProfitabilityReport({ items, documents, docCosts, range, division }) {
  const columns = [
    { key: 'name', labelKey: 'reports.columns.item', type: 'text' },
    { key: 'qty3', labelKey: 'reports.columns.qtySold', type: 'qty', total: true },
    { key: 'revenue', labelKey: 'reports.columns.revenue', type: 'money', total: true },
    { key: 'cost', labelKey: 'reports.columns.cost', type: 'money', total: true },
    { key: 'profit', labelKey: 'reports.columns.profit', type: 'money', total: true },
    { key: 'margin', labelKey: 'reports.columns.marginPercent', type: 'percent' },
  ];
  const byItem = new Map();
  for (const item of items || []) {
    if (division && division !== 'consolidated' && item.division !== division) continue;
    byItem.set(item.id, { name: itemDisplayName(item), itemId: item.id, division: item.division, qty3: 0, revenue: 0, cost: 0, profit: 0, margin: 0 });
  }
  for (const document of documents || []) {
    if (division && division !== 'consolidated' && document.division !== division) continue;
    if (!inRange(document.date, range)) continue;
    const totals = computeDocumentTotals(document);
    const costs = docCosts && docCosts.get(document.id) ? docCosts.get(document.id) : null;
    const sign = document.type === 'sale' ? 1 : document.type === 'saleReturn' ? -1 : 0;
    if (!sign) continue;
    for (const line of totals.lines) {
      const row = byItem.get(line.itemId);
      if (!row) continue;
      const costLine = costs ? costs.lines.find((entry) => entry.index === line.index) : null;
      row.qty3 += line.qty3 * sign;
      row.revenue += line.netAfterInvoiceDiscount * sign;
      row.cost += (costLine ? costLine.costPiasters : 0) * sign;
    }
  }
  const rows = [...byItem.values()].map((row) => {
    const profit = row.revenue - row.cost;
    return { ...row, profit, margin: row.revenue ? divRoundUpBp(profit, row.revenue) : 0 };
  });
  rows.sort((a, b) => b.profit - a.profit);
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  return { id: 'item-profitability', columns, rows, totals };
}

function divRoundUpBp(part, whole) {
  if (!whole) return 0;
  return divRoundHalfUp(Math.trunc(part) * 10000, Math.trunc(whole));
}

export function partyProfitabilityReport({ parties, documents, docCosts, range, division, role }) {
  const columns = [
    { key: 'name', labelKey: 'reports.columns.party', type: 'text' },
    { key: 'documents', labelKey: 'reports.columns.documents', type: 'number', total: true },
    { key: 'revenue', labelKey: 'reports.columns.revenue', type: 'money', total: true },
    { key: 'cost', labelKey: 'reports.columns.cost', type: 'money', total: true },
    { key: 'profit', labelKey: 'reports.columns.profit', type: 'money', total: true },
    { key: 'margin', labelKey: 'reports.columns.marginPercent', type: 'percent' },
  ];
  const wanted = role === 'supplier' ? ['purchase', 'purchaseReturn', 'purchaseCredit'] : ['sale', 'saleReturn', 'compensation'];
  const byParty = new Map();
  for (const party of parties || []) {
    if (division && division !== 'consolidated' && party.division !== division) continue;
    byParty.set(party.id, { partyId: party.id, name: party.name, division: party.division, documents: 0, revenue: 0, cost: 0, profit: 0, margin: 0 });
  }
  for (const document of documents || []) {
    if (!wanted.includes(document.type)) continue;
    if (division && division !== 'consolidated' && document.division !== division) continue;
    if (!inRange(document.date, range)) continue;
    const row = byParty.get(document.partyId);
    if (!row) continue;
    const totals = computeDocumentTotals(document);
    const costs = docCosts && docCosts.get(document.id) ? docCosts.get(document.id) : null;
    const sign = document.type === 'sale' || document.type === 'purchase' ? 1 : -1;
    row.documents += 1;
    row.revenue += totals.total * sign;
    row.cost += (costs ? costs.totalCost : 0) * sign;
  }
  const rows = [...byParty.values()].map((row) => {
    const profit = row.revenue - row.cost;
    return { ...row, profit, margin: row.revenue ? divRoundUpBp(profit, row.revenue) : 0 };
  });
  rows.sort((a, b) => b.profit - a.profit);
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  return { id: `party-profitability-${role}`, columns, rows, totals };
}

export function agingReport({ parties, documents, payments, openingBalances, role, asOf, division, options }) {
  const columns = [
    { key: 'name', labelKey: 'reports.columns.party', type: 'text' },
    { key: 'notDue', labelKey: 'reports.aging.notDue', type: 'money', total: true },
    { key: 'd1_7', labelKey: 'reports.aging.d1_7', type: 'money', total: true },
    { key: 'd8_30', labelKey: 'reports.aging.d8_30', type: 'money', total: true },
    { key: 'd31_60', labelKey: 'reports.aging.d31_60', type: 'money', total: true },
    { key: 'd61plus', labelKey: 'reports.aging.d61plus', type: 'money', total: true },
    { key: 'total', labelKey: 'reports.columns.total', type: 'money', total: true },
  ];
  const rows = [];
  for (const party of parties || []) {
    if (division && division !== 'consolidated' && party.division !== division) continue;
    if (role === 'supplier' && !party.isSupplier) continue;
    if (role === 'customer' && !party.isCustomer) continue;
    const aging = computeAging({ partyId: party.id, role, documents, payments, openingBalances, asOf }, options || {});
    if (aging.total === 0) continue;
    rows.push({
      partyId: party.id,
      name: party.name,
      division: party.division,
      notDue: aging.buckets.notDue,
      d1_7: aging.buckets.d1_7,
      d8_30: aging.buckets.d8_30,
      d31_60: aging.buckets.d31_60,
      d61plus: aging.buckets.d61plus,
      total: aging.total,
      credit: aging.creditRemaining,
    });
  }
  rows.sort((a, b) => b.total - a.total);
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  return { id: `aging-${role}`, columns, rows, totals };
}

export function supplierDuesReport({ parties, documents, payments, openingBalances, asOf, division, options }) {
  const columns = [
    { key: 'number', labelKey: 'reports.columns.number', type: 'text' },
    { key: 'party', labelKey: 'reports.columns.supplier', type: 'text' },
    { key: 'dueDate', labelKey: 'reports.columns.dueDate', type: 'date' },
    { key: 'days', labelKey: 'reports.columns.daysLeft', type: 'number' },
    { key: 'remaining', labelKey: 'reports.columns.remaining', type: 'money', total: true },
  ];
  const asOfTime = new Date(`${asOf}T00:00:00Z`).getTime();
  const rows = [];
  for (const party of parties || []) {
    if (!party.isSupplier) continue;
    if (division && division !== 'consolidated' && party.division !== division) continue;
    const aging = computeAging({ partyId: party.id, role: 'supplier', documents, payments, openingBalances, asOf }, options || {});
    for (const item of aging.items) {
      if (item.kind !== 'document') continue;
      const dueTime = new Date(`${item.dueDate}T00:00:00Z`).getTime();
      const days = Math.floor((dueTime - asOfTime) / DAY_MS);
      rows.push({ number: item.number, party: party.name, partyId: party.id, division: party.division, dueDate: item.dueDate, days, remaining: item.remaining });
    }
  }
  rows.sort((a, b) => a.days - b.days);
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  return { id: 'supplier-dues', columns, rows, totals };
}

export function treasuryMovementReport({ accounts, accountBalances, range, division }) {
  const columns = [
    { key: 'date', labelKey: 'reports.columns.date', type: 'date' },
    { key: 'account', labelKey: 'reports.columns.account', type: 'text' },
    { key: 'kind', labelKey: 'reports.columns.type', type: 'text' },
    { key: 'inflow', labelKey: 'reports.columns.inflow', type: 'money', total: true },
    { key: 'outflow', labelKey: 'reports.columns.outflow', type: 'money', total: true },
  ];
  const rows = [];
  let opening = 0;
  for (const account of accounts || []) {
    if (division && division !== 'consolidated' && account.division !== 'shared' && account.division !== division) continue;
    const entry = accountBalances.get(account.id);
    if (!entry) continue;
    opening += entry.opening;
    for (const movement of entry.movements) {
      if (!inRange(movement.date, range)) continue;
      rows.push({
        date: movement.date,
        account: account.name,
        accountId: account.id,
        division: account.division,
        kind: movement.kind,
        refId: movement.refId,
        inflow: movement.amount > 0 ? movement.amount : 0,
        outflow: movement.amount < 0 ? -movement.amount : 0,
      });
    }
  }
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  const closing = opening + totals.inflow - totals.outflow;
  return { id: 'treasury', columns, rows, totals, meta: { opening, closing, basis: 'cash' } };
}

export function expensesByCategoryReport({ expenses, range, division }) {
  const columns = [
    { key: 'category', labelKey: 'reports.columns.category', type: 'text' },
    { key: 'scope', labelKey: 'reports.columns.scope', type: 'text' },
    { key: 'count', labelKey: 'reports.columns.count', type: 'number', total: true },
    { key: 'amount', labelKey: 'reports.columns.amount', type: 'money', total: true },
  ];
  const map = new Map();
  for (const expense of expenses || []) {
    if (division && division !== 'consolidated') {
      if (expense.scope !== 'shared' && expense.scope !== division) continue;
    }
    if (!inRange(expense.date, range)) continue;
    const key = `${expense.scope}|${expense.category}`;
    const row = map.get(key) || { category: expense.category, scope: expense.scope, count: 0, amount: 0 };
    row.count += 1;
    row.amount += Math.trunc(expense.amount || 0);
    map.set(key, row);
  }
  const rows = [...map.values()].sort((a, b) => b.amount - a.amount);
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  return { id: 'expenses-by-category', columns, rows, totals };
}

export function stockValuationReport({ items, itemState, division, includeCost }) {
  const columns = [
    { key: 'name', labelKey: 'reports.columns.item', type: 'text' },
    { key: 'qty3', labelKey: 'reports.columns.onHand', type: 'qty', total: true },
    { key: 'avgCost', labelKey: 'reports.columns.avgCost', type: 'money' },
    { key: 'value', labelKey: 'reports.columns.value', type: 'money', total: true },
  ];
  const rows = [];
  for (const item of items || []) {
    if (division && division !== 'consolidated' && item.division !== division) continue;
    if (!item.tracksStock) continue;
    const state = itemState.get(item.id);
    if (!state) continue;
    if (state.qty3 === 0 && state.valuePiasters === 0) continue;
    rows.push({
      itemId: item.id,
      name: itemDisplayName(item),
      division: item.division,
      qty3: state.qty3,
      avgCost: includeCost ? costPerBaseUnit(state) : null,
      value: includeCost ? state.valuePiasters : null,
      unit: item.baseUnit,
    });
  }
  rows.sort((a, b) => (b.value || 0) - (a.value || 0));
  const totals = includeCost ? emptyTotals(columns) : {};
  if (includeCost) rows.forEach((row) => sumInto(totals, row));
  return { id: 'stock-valuation', columns: includeCost ? columns : columns.slice(0, 2), rows, totals };
}

export function slowMovingReport({ items, documents, itemState, division, asOf, days = 60 }) {
  const columns = [
    { key: 'name', labelKey: 'reports.columns.item', type: 'text' },
    { key: 'qty3', labelKey: 'reports.columns.onHand', type: 'qty', total: true },
    { key: 'lastSale', labelKey: 'reports.columns.lastSale', type: 'date' },
    { key: 'days', labelKey: 'reports.columns.daysIdle', type: 'number' },
    { key: 'value', labelKey: 'reports.columns.value', type: 'money', total: true },
  ];
  const asOfTime = new Date(`${asOf}T00:00:00Z`).getTime();
  const lastSale = new Map();
  for (const document of documents || []) {
    if (document.type !== 'sale') continue;
    for (const line of document.lines || []) {
      const current = lastSale.get(line.itemId);
      if (!current || document.date > current) lastSale.set(line.itemId, document.date);
    }
  }
  const rows = [];
  for (const item of items || []) {
    if (division && division !== 'consolidated' && item.division !== division) continue;
    const state = itemState.get(item.id);
    if (!state || state.qty3 <= 0) continue;
    const date = lastSale.get(item.id) || null;
    const daysIdle = date ? Math.floor((asOfTime - new Date(`${date}T00:00:00Z`).getTime()) / DAY_MS) : null;
    if (date && daysIdle < days) continue;
    rows.push({ itemId: item.id, name: itemDisplayName(item), division: item.division, qty3: state.qty3, lastSale: date, days: daysIdle === null ? -1 : daysIdle, value: state.valuePiasters });
  }
  rows.sort((a, b) => (b.days === -1 ? 9999 : b.days) - (a.days === -1 ? 9999 : a.days));
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  return { id: 'slow-moving', columns, rows, totals };
}

/**
 * Expiry report (medicines, no lots): what is close to expiring, what has expired with
 * quantity still on hand, and the two groups that must never be dropped silently:
 * stock with no expiry entered ('غير محدد') and sales that had nothing to charge
 * ('بدون تاريخ صلاحية').
 */
export function nearExpiryReport({ items, expiry, asOf, division, thresholds }) {
  if (division && division !== 'consolidated' && division !== 'meds') {
    return { id: 'near-expiry', columns: [], rows: [], totals: {} };
  }
  const data = buildExpiryReport({ items, expiry, asOf, thresholds });
  const columns = [
    { key: 'name', labelKey: 'reports.columns.item', type: 'text' },
    { key: 'expiry', labelKey: 'reports.columns.expiryMonth', type: 'month' },
    { key: 'daysLeft', labelKey: 'reports.columns.daysLeft', type: 'number' },
    { key: 'qty3', labelKey: 'reports.columns.onHand', type: 'qty', total: true },
    { key: 'group', labelKey: 'reports.columns.group', type: 'text' },
  ];
  const rows = [
    ...data.near.map((row) => ({ ...row, group: 'reports.expiry.near' })),
    ...data.expired.map((row) => ({ ...row, group: 'reports.expiry.expired' })),
    ...data.undated.map((row) => ({ itemId: row.itemId, name: row.name, expiry: null, daysLeft: null, qty3: row.qty3, group: 'reports.expiry.undated' })),
    ...data.unallocated.map((row) => ({ itemId: row.itemId, name: row.name, expiry: null, daysLeft: null, qty3: row.qty3, group: 'reports.expiry.unallocated' })),
  ];
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  return { id: 'near-expiry', columns, rows, totals, meta: { thresholds: data.thresholds } };
}

/** Received and issued cheques by status, with due dates. */
export function chequesReport({ payments, parties, division, direction, status }) {
  const partyById = new Map((parties || []).map((party) => [party.id, party]));
  const columns = [
    { key: 'date', labelKey: 'reports.columns.date', type: 'date' },
    { key: 'party', labelKey: 'reports.columns.party', type: 'text' },
    { key: 'number', labelKey: 'reports.columns.chequeNumber', type: 'text' },
    { key: 'bankName', labelKey: 'reports.columns.bank', type: 'text' },
    { key: 'dueDate', labelKey: 'reports.columns.dueDate', type: 'date' },
    { key: 'status', labelKey: 'reports.columns.status', type: 'text' },
    { key: 'amount', labelKey: 'reports.columns.amount', type: 'money', total: true },
  ];
  const rows = [];
  for (const payment of payments || []) {
    if (!isChequePayment(payment)) continue;
    if (division && division !== 'consolidated' && payment.division !== division) continue;
    if (direction && payment.direction !== direction) continue;
    if (status && payment.cheque.status !== status) continue;
    const party = partyById.get(payment.partyId);
    rows.push({
      date: payment.date,
      party: party ? party.name : '',
      partyId: payment.partyId,
      division: payment.division,
      number: payment.cheque.number || '',
      bankName: payment.cheque.bankName || '',
      dueDate: payment.cheque.dueDate || '',
      status: `cheque.status.${payment.cheque.status}`,
      amount: Math.trunc(payment.amount || 0),
      paymentId: payment.id,
    });
  }
  rows.sort((a, b) => (a.dueDate === b.dueDate ? 0 : a.dueDate < b.dueDate ? -1 : 1));
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  return { id: 'cheques', columns, rows, totals };
}

/**
 * «المبيعات آخر ١٢ شهراً» — NET sales per month, by the same definition as the dashboard
 * card: gross, less discounts, less sale returns and compensations. It used to plot the
 * sum of totals.total, so December read 2,370.49 under a card reading 2,300.49. Asking
 * computeProfit for each month keeps the last point and the card on one definition.
 */
export function monthlyNetSales({ documents, expenses, docCosts, division, months = 12, asOf }) {
  const points = [];
  // The caller passes the device's local day; the fallback only keeps the function total.
  const now = new Date(`${asOf || new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  for (let index = months - 1; index >= 0; index -= 1) {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - index, 1));
    const key = date.toISOString().slice(0, 7);
    const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    const range = { from: `${key}-01`, to: `${key}-${String(lastDay).padStart(2, '0')}` };
    const profit = computeProfit({ documents, docCosts, expenses, range });
    const value = division === 'consolidated' ? profit.netSalesTotal : profit.divisions[division].netSales;
    points.push({ key, value });
  }
  return points;
}

/** Income statement: one division, or the three side by side plus shared and company net. */
export function incomeStatementReport({ documents, docCosts, expenses, range, division }) {
  const profit = computeProfit({ documents, docCosts, expenses, range });
  if (division && division !== 'consolidated') {
    // One list, built by incomeStatement() and rendered here. A second hand-built list
    // drifted: it had no «تعويضات» row, so the printed lines added to 2,350.49 under a
    // صافي المبيعات of 2,300.49. The rows below are that function's rows, nothing else.
    const statement = incomeStatement({ division, documents, docCosts, expenses, range });
    const columns = [
      { key: 'label', labelKey: 'reports.columns.line', type: 'text' },
      { key: 'amount', labelKey: 'reports.columns.amount', type: 'money', total: false },
    ];
    const rows = statement.rows.map((row) => ({
      key: row.key,
      label: `reports.lines.${row.key}`,
      amount: row.amount,
      strong: Boolean(row.total),
    }));
    return { id: 'income-statement', columns, rows, totals: {}, meta: { basis: 'accrual' } };
  }
  const columns = [
    { key: 'label', labelKey: 'reports.columns.line', type: 'text' },
    ...DIVISION_IDS.map((id) => ({ key: id, labelKey: `divisions.${id}`, type: 'money', total: false })),
    { key: 'total', labelKey: 'reports.columns.total', type: 'money', total: false },
  ];
  const rows = [
    { label: 'reports.lines.netSales', ...pick(profit, 'netSales'), total: profit.netSalesTotal },
    { label: 'reports.lines.cogs', ...pick(profit, 'cogs', -1), total: -profit.cogsTotal },
    { label: 'reports.lines.grossProfit', ...pick(profit, 'grossProfit'), total: profit.grossProfitTotal },
    { label: 'reports.lines.directExpenses', ...pick(profit, 'directExpenses', -1), total: -profit.directExpensesTotal },
    { label: 'reports.lines.divisionProfit', ...pick(profit, 'divisionProfit'), total: profit.divisionProfitTotal, strong: true },
    { label: 'reports.lines.sharedExpenses', chicks: 0, feed: 0, meds: 0, total: -profit.sharedExpenses },
    { label: 'reports.lines.companyNetProfit', chicks: null, feed: null, meds: null, total: profit.companyNetProfit, strong: true },
  ];
  return { id: 'income-statement', columns, rows, totals: {}, meta: { basis: 'accrual' } };
}

function pick(profit, field, sign = 1) {
  const out = {};
  for (const id of DIVISION_IDS) out[id] = profit.divisions[id][field] * sign;
  return out;
}

/** One page: the day's sales, purchases, cash movements and cheque movements. */
export function todaySummaryReport({ documents, payments, accounts, accountBalances, asOf, division }) {
  const scope = (row) => !division || division === 'consolidated' || row.division === division || row.division === 'shared';
  const docs = (documents || []).filter((document) => scope(document) && document.date === asOf);
  const pays = (payments || []).filter((payment) => scope(payment) && payment.date === asOf);
  const figures = todayFigures({ documents: docs, payments: pays, asOf });
  let sales = 0;
  let purchases = 0;
  for (const document of docs) {
    const totals = computeDocumentTotals(document);
    if (document.type === 'sale') sales += totals.total;
    if (document.type === 'purchase') purchases += totals.total;
  }
  const columns = [
    { key: 'label', labelKey: 'reports.columns.line', type: 'text' },
    { key: 'amount', labelKey: 'reports.columns.amount', type: 'money', total: false },
  ];
  const rows = [
    { key: 'sales', label: 'reports.lines.salesToday', amount: sales },
    { key: 'purchases', label: 'reports.lines.purchasesToday', amount: purchases },
    { key: 'collected', label: 'reports.lines.collectedToday', amount: figures.collected },
    { key: 'paid', label: 'reports.lines.paidToday', amount: figures.paid },
    { key: 'chequesReceived', label: 'reports.lines.chequesReceivedToday', amount: figures.chequesReceivedToday },
    { key: 'chequesIssued', label: 'reports.lines.chequesIssuedToday', amount: figures.chequesIssuedToday },
  ];
  if (!division || division === 'consolidated') {
    let treasury = 0;
    for (const account of accounts || []) {
      const entry = accountBalances && accountBalances.accounts ? accountBalances.accounts.get(account.id) : null;
      treasury += entry ? entry.balance : Math.trunc(account.openingBalance || 0);
    }
    rows.push({ key: 'treasury', label: 'reports.lines.treasuryTotal', amount: treasury });
  }
  return { id: 'today-summary', columns, rows, totals: {}, meta: { basis: 'cash', date: asOf } };
}

export function itemsWithoutCostReport({ items, division }) {
  const columns = [
    { key: 'name', labelKey: 'reports.columns.item', type: 'text' },
    { key: 'baseUnit', labelKey: 'reports.columns.unit', type: 'text' },
    { key: 'tracksStock', labelKey: 'reports.columns.tracksStock', type: 'bool' },
    { key: 'defaultCost', labelKey: 'reports.columns.defaultCost', type: 'money' },
  ];
  const rows = [];
  for (const item of items || []) {
    if (division && division !== 'consolidated' && item.division !== division) continue;
    if (Math.trunc(item.defaultCost || 0) > 0) continue;
    rows.push({ itemId: item.id, name: itemDisplayName(item), division: item.division, baseUnit: item.baseUnit, tracksStock: item.tracksStock !== false, defaultCost: Math.trunc(item.defaultCost || 0) });
  }
  return { id: 'items-without-cost', columns, rows, totals: {} };
}

export function auditReport({ auditLog, range, division, userNames }) {
  const columns = [
    { key: 'at', labelKey: 'reports.columns.at', type: 'datetime' },
    { key: 'user', labelKey: 'reports.columns.user', type: 'text' },
    { key: 'action', labelKey: 'reports.columns.action', type: 'text' },
    { key: 'entity', labelKey: 'reports.columns.entity', type: 'text' },
    { key: 'summary', labelKey: 'reports.columns.summary', type: 'text' },
  ];
  const rows = [];
  for (const entry of auditLog || []) {
    if (division && division !== 'consolidated' && entry.division && entry.division !== division) continue;
    if (range && !inRange(String(entry.at).slice(0, 10), range)) continue;
    const name = userNames && entry.userId ? userNames[entry.userId] : '';
    rows.push({
      at: entry.at,
      user: name || entry.userId,
      action: entry.action,
      entity: entry.entity,
      entityId: entry.entityId,
      summary: entry.summary,
      division: entry.division,
    });
  }
  rows.sort((a, b) => (a.at < b.at ? 1 : -1));
  return { id: 'audit', columns, rows, totals: {} };
}

export function statementReport({ partyId, role, documents, payments, openingBalances, options }) {
  const rows = buildStatement({ partyId, role, documents, payments, openingBalances }, options || {});
  const columns = [
    { key: 'date', labelKey: 'reports.columns.date', type: 'date' },
    { key: 'number', labelKey: 'reports.columns.number', type: 'text' },
    { key: 'debit', labelKey: 'reports.columns.debit', type: 'money', total: true },
    { key: 'credit', labelKey: 'reports.columns.credit', type: 'money', total: true },
    { key: 'balanceAfter', labelKey: 'reports.columns.balance', type: 'money' },
  ];
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  return { id: 'statement', columns, rows, totals };
}

/** Documents whose party or item no longer exists are surfaced instead of hidden. */
export function integrityReport({ documents, parties, items }) {
  const partyIds = new Set((parties || []).map((party) => party.id));
  const itemIds = new Set((items || []).map((item) => item.id));
  const rows = [];
  for (const document of documents || []) {
    if (!partyIds.has(document.partyId)) {
      rows.push({ kind: 'missingParty', documentId: document.id, number: document.number, division: document.division, date: document.date });
    }
    for (const line of document.lines || []) {
      if (!itemIds.has(line.itemId)) {
        rows.push({ kind: 'missingItem', documentId: document.id, number: document.number, division: document.division, date: document.date });
      }
    }
  }
  return { id: 'integrity', columns: [], rows, totals: {} };
}

export const REPORT_TYPES = [
  'todaySummary',
  'sales',
  'purchases',
  'itemProfitability',
  'customerProfitability',
  'supplierProfitability',
  'customerAging',
  'supplierAging',
  'supplierDues',
  'treasury',
  'expenses',
  'stockValuation',
  'slowMoving',
  'nearExpiry',
  'itemsWithoutCost',
  'incomeStatement',
  'cheques',
  'audit',
];

export function reportAllowedForDivision(reportId, division) {
  if (reportId === 'nearExpiry') return division === 'meds' || division === 'consolidated';
  if (reportId === 'treasury') return division === 'consolidated';
  if (reportId === 'audit') return true;
  return true;
}

export function roleForDocumentType(type) {
  return DOCUMENT_TYPE_ROLE[type] || 'customer';
}

export function divisionsInScope(division) {
  return division && division !== 'consolidated' ? [division] : DIVISION_IDS.slice();
}
