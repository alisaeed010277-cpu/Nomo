// Report builders. Each returns { id, columns, rows, totals } so one generic
// table renderer can draw it, print it and export it as CSV.

import { DIVISION_IDS, DOCUMENT_TYPE_ROLE, divisionSuffix, itemDisplayName } from '../config/divisions.js';
import { computeDocumentTotals, computeAging, buildStatement, computePartyBalances, balanceEffect, compareChronological } from './ledger.js';
import { inRange, computeProfit, incomeStatement, netSalesByMonth } from './profit.js';
import { divRoundHalfUp } from './money.js';
import { costPerBaseUnit, expiryReport as buildExpiryReport, STOCK_EFFECT, sortDocuments } from './stock.js';
import { toBaseQty3 } from './qty.js';
import { todayFigures } from './treasury.js';
import { chequeAlerts, isChequePayment, chequeCountsForParty, normaliseChequeMode } from './cheques.js';
import { auditActionLabel, auditEntityLabel, auditSummaryLabel } from '../audit.js';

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

/**
 * A quantity total across mixed units (كتكوت + شيكارة + عبوة in المجمّع) is a
 * meaningless number: null it so the screen prints «—» instead. Only rows that
 * actually carry quantity decide; a zero row of another unit changes nothing.
 */
function nullMixedUnitQtyTotal(rows, totals) {
  if (!('qty3' in totals)) return totals;
  const units = new Set(rows.filter((row) => row.qty3).map((row) => row.unit || ''));
  if (units.size > 1) totals.qty3 = null;
  return totals;
}

const DAY_MS = 24 * 60 * 60 * 1000;


export function salesAndPurchasesReport({ documents, range, division, type, parties, mixedDivisions }) {
  const partyById = new Map((parties || []).map((party) => [party.id, party]));
  const columns = [
    { key: 'date', labelKey: 'reports.columns.date', type: 'date' },
    { key: 'number', printAlign: 'right', labelKey: 'reports.columns.number', type: 'text' },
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
      // Gross before every discount, so subtotal - discount = total holds on
      // the printed row even for legacy invoices with a line discount
      // (docTotals.subtotal is already net of the line discount).
      subtotal: docTotals.subtotal + docTotals.lineDiscountTotal,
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
    byItem.set(item.id, { name: itemDisplayName(item), itemId: item.id, division: item.division, unit: item.baseUnit, qty3: 0, revenue: 0, cost: 0, profit: 0, margin: 0 });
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
      row.qty3 += (costLine ? costLine.baseQty3 : line.qty3) * sign;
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
  return { id: 'item-profitability', columns, rows, totals: nullMixedUnitQtyTotal(rows, totals) };
}

function divRoundUpBp(part, whole) {
  if (!whole) return 0;
  return divRoundHalfUp(Math.trunc(part) * 10000, Math.trunc(whole));
}

export function partyProfitabilityReport({ parties, documents, docCosts, range, division, role }) {
  const supplier = role === 'supplier';
  // «حركة الموردين» is purchases movement, not profitability: a purchase's cost is its
  // own total, so revenue/cost/profit columns only ever read revenue = cost, profit 0.
  // The supplier columns name what they are: purchases, returns/credits, and the net.
  const columns = supplier
    ? [
      { key: 'name', labelKey: 'reports.columns.supplier', type: 'text' },
      { key: 'documents', labelKey: 'reports.columns.documents', type: 'number', total: true },
      { key: 'purchases', labelKey: 'reports.columns.summaryPurchases', type: 'money', total: true },
      { key: 'returns', labelKey: 'reports.columns.summaryPurchaseReturns', type: 'money', total: true },
      { key: 'net', labelKey: 'reports.columns.summaryNet', type: 'money', total: true },
    ]
    : [
      { key: 'name', labelKey: 'reports.columns.party', type: 'text' },
      { key: 'documents', labelKey: 'reports.columns.documents', type: 'number', total: true },
      { key: 'revenue', labelKey: 'reports.columns.revenue', type: 'money', total: true },
      { key: 'cost', labelKey: 'reports.columns.cost', type: 'money', total: true },
      { key: 'profit', labelKey: 'reports.columns.profit', type: 'money', total: true },
      { key: 'margin', labelKey: 'reports.columns.marginPercent', type: 'percent' },
    ];
  const wanted = supplier ? ['purchase', 'purchaseReturn', 'purchaseCredit'] : ['sale', 'saleReturn', 'compensation'];
  const byParty = new Map();
  for (const party of parties || []) {
    // Only the side the report is about: a supplier-only party has no place (as a
    // zero row) in customer profitability, and vice versa.
    if (supplier ? !party.isSupplier : !party.isCustomer) continue;
    if (division && division !== 'consolidated' && party.division !== division) continue;
    byParty.set(party.id, {
      partyId: party.id, name: party.name, division: party.division,
      documents: 0, revenue: 0, cost: 0, profit: 0, margin: 0, purchases: 0, returns: 0, net: 0,
    });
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
    if (supplier) {
      if (document.type === 'purchase') row.purchases += totals.total;
      else row.returns += totals.total;
    } else {
      row.revenue += totals.total * sign;
      row.cost += (costs ? costs.totalCost : 0) * sign;
    }
  }
  const rows = [...byParty.values()]
    .filter((row) => row.documents > 0)
    .map((row) => {
      const profit = row.revenue - row.cost;
      return { ...row, profit, net: row.purchases - row.returns, margin: row.revenue ? divRoundUpBp(profit, row.revenue) : 0 };
    });
  rows.sort((a, b) => (supplier ? b.net - a.net : b.profit - a.profit));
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

/**
 * ملخص العملاء / ملخص الموردين: one row per party for the chosen period.
 *
 * Opening balance is the balance brought forward at the period start (the opening row
 * plus every movement before `from`), never the current balance, so for every row
 *   opening + net sales - net collections = ending balance
 * holds for any range, and the supplier row carries the same opening column so that
 *   opening + net purchases - paid = ending balance
 * holds there too. Net collections carry the money paid at invoice time, the
 * discount given on a collection, and the money handed back on a return, because all
 * three move the balance without being a collection record of their own. Cheques follow
 * the same setting as the balance itself: a bounced or cancelled cheque never counts.
 */
export function partySummaryReport({ parties, documents, payments, openingBalances, range, division, role, options }) {
  const supplier = role === 'supplier';
  const mode = normaliseChequeMode(options && options.chequeBalanceAt);
  const from = (range && range.from) || '';
  const to = (range && range.to) || '';
  const primary = supplier ? 'purchase' : 'sale';
  const cashDirection = supplier ? 'out' : 'in';

  const columns = supplier
    ? [
      { key: 'name', labelKey: 'reports.columns.party', type: 'text', printWidth: 1.7 },
      { key: 'scope', labelKey: 'reports.columns.scope', type: 'text', printWidth: 1.1 },
      // The supplier row carries its opening balance first, exactly like the customer row,
      // so a supplier with an old balance ties on screen: opening + net - paid = ending.
      { key: 'opening', labelKey: 'reports.columns.summaryOpening', printLabelKey: 'reports.columns.summaryOpeningShort', type: 'money', total: true, printWidth: 1.35 },
      { key: 'purchases', labelKey: 'reports.columns.summaryPurchases', printLabelKey: 'reports.columns.summaryPurchasesShort', type: 'money', total: true, printWidth: 1.35 },
      { key: 'returns', labelKey: 'reports.columns.summaryPurchaseReturns', printLabelKey: 'reports.columns.summaryReturnsShort', type: 'money', total: true, printWidth: 1.35 },
      { key: 'net', labelKey: 'reports.columns.summaryNet', printLabelKey: 'reports.columns.summaryNetShort', type: 'money', total: true, printWidth: 1.35 },
      { key: 'paid', labelKey: 'reports.columns.summaryPaid', printLabelKey: 'reports.columns.summaryPaidShort', type: 'money', total: true, printWidth: 1.35 },
      { key: 'ending', labelKey: 'reports.columns.summaryEnding', printLabelKey: 'reports.columns.summaryEndingShort', type: 'money', total: true, printWidth: 1.35 },
    ]
    : [
      { key: 'name', labelKey: 'reports.columns.party', type: 'text', printWidth: 2 },
      { key: 'scope', labelKey: 'reports.columns.scope', type: 'text', printWidth: 1.1 },
      { key: 'opening', labelKey: 'reports.columns.summaryOpening', printLabelKey: 'reports.columns.summaryOpeningShort', type: 'money', total: true, printWidth: 1.35 },
      { key: 'sales', labelKey: 'reports.columns.summarySales', printLabelKey: 'reports.columns.summarySalesShort', type: 'money', total: true, printWidth: 1.35 },
      { key: 'returns', labelKey: 'reports.columns.summaryReturns', printLabelKey: 'reports.columns.summaryReturnsShort', type: 'money', total: true, printWidth: 1.35 },
      { key: 'net', labelKey: 'reports.columns.summaryNetSales', printLabelKey: 'reports.columns.summaryNetShort', type: 'money', total: true, printWidth: 1.35 },
      { key: 'collections', labelKey: 'reports.columns.summaryCollections', printLabelKey: 'reports.columns.summaryCollectionsShort', type: 'money', total: true, printWidth: 1.35 },
      { key: 'ending', labelKey: 'reports.columns.summaryEnding', printLabelKey: 'reports.columns.summaryEndingShort', type: 'money', total: true, printWidth: 1.35 },
    ];

  const byParty = new Map();
  const bucket = (partyId) => {
    if (!byParty.has(partyId)) {
      byParty.set(partyId, { before: 0, opening: 0, sales: 0, returns: 0, cashIn: 0, cashOut: 0, collections: 0, refunds: 0 });
    }
    return byParty.get(partyId);
  };

  const inScope = new Set();
  for (const party of parties || []) {
    if (supplier ? !party.isSupplier : !party.isCustomer) continue;
    if (division && division !== 'consolidated' && party.division !== division) continue;
    inScope.add(party.id);
    bucket(party.id);
  }
  for (const opening of openingBalances || []) {
    if (!inScope.has(opening.partyId)) continue;
    if ((opening.role === 'supplier') !== supplier) continue;
    bucket(opening.partyId).opening += Math.trunc(opening.amount || 0);
  }

  for (const document of documents || []) {
    if (!inScope.has(document.partyId)) continue;
    const effect = balanceEffect(document);
    if (effect.side !== (supplier ? 'supplier' : 'customer')) continue;
    const entry = bucket(document.partyId);
    const date = String(document.date || '');
    if (from && date < from) {
      entry.before += effect.amount;
      continue;
    }
    if (to && date > to) continue;
    const total = computeDocumentTotals(document).total;
    const cash = Math.trunc(document.paidNow || 0);
    if (document.type === primary) {
      entry.sales += total;
      entry.cashIn += cash;
    } else {
      entry.returns += total;
      // Only a real return hands cash back. A legacy compensation / purchase
      // credit carrying paidNow never moved the balance (balanceEffect ignores
      // it), so counting it here broke opening + net - settled = ending.
      if (document.type === 'saleReturn' || document.type === 'purchaseReturn') entry.cashOut += cash;
    }
  }

  for (const payment of payments || []) {
    if (!inScope.has(payment.partyId)) continue;
    if ((payment.role === 'supplier') !== supplier) continue;
    if (!chequeCountsForParty(payment, mode)) continue;
    const entry = bucket(payment.partyId);
    const amount = Math.trunc(payment.amount || 0);
    const discount = Math.trunc(payment.discount || 0);
    const settles = payment.direction === cashDirection;
    const effect = settles ? -(amount + discount) : amount;
    const date = String(payment.date || '');
    if (from && date < from) {
      entry.before += effect;
      continue;
    }
    if (to && date > to) continue;
    if (settles) entry.collections += amount + discount;
    else entry.refunds += amount;
  }

  const rows = [];
  for (const party of parties || []) {
    if (!inScope.has(party.id)) continue;
    const entry = byParty.get(party.id);
    const opening = entry.opening + entry.before;
    const net = entry.sales - entry.returns;
    const settled = entry.cashIn + entry.collections - entry.cashOut - entry.refunds;
    const ending = opening + net - settled;
    if (!opening && !entry.sales && !entry.returns && !settled && !ending) continue;
    rows.push(supplier
      ? { partyId: party.id, name: party.name, scope: party.division, opening, purchases: entry.sales,
        returns: entry.returns, net, paid: settled, ending }
      : { partyId: party.id, name: party.name, scope: party.division, opening, sales: entry.sales,
        returns: entry.returns, net, collections: settled, ending });
  }
  rows.sort((a, b) => (b.ending - a.ending) || a.name.localeCompare(b.name));

  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  return { id: `party-summary-${supplier ? 'supplier' : 'customer'}`, columns, rows, totals, totalsRow: true };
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
      const days = Number.isFinite(dueTime) ? Math.floor((dueTime - asOfTime) / DAY_MS) : 0;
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
    { key: 'balanceAfter', labelKey: 'reports.columns.balance', type: 'money' },
  ];
  const rows = [];
  let opening = 0;
  for (const account of accounts || []) {
    if (division && division !== 'consolidated' && account.division !== 'shared' && account.division !== division) continue;
    const entry = accountBalances.get(account.id);
    if (!entry) continue;
    opening += entry.opening;
    for (const movement of entry.movements) {
      // The opening figure is carried forward: everything before the range
      // belongs in it, or a February report opens at January's starting point.
      if (range && range.from && movement.date < range.from) { opening += movement.amount; continue; }
      if (!inRange(movement.date, range)) continue;
      rows.push({
        date: movement.date,
        account: account.name,
        accountId: account.id,
        division: account.division,
        kind: movement.kind,
        refId: movement.refId,
        createdAt: movement.createdAt || '',
        seq: movement.seq || 0,
        amount: movement.amount,
        inflow: movement.amount > 0 ? movement.amount : 0,
        outflow: movement.amount < 0 ? -movement.amount : 0,
      });
    }
  }
  rows.sort(compareChronological);
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  let running = opening;
  for (const row of rows) { running += row.amount; row.balanceAfter = running; }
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
      // A division's category total must equal its income-statement direct
      // expenses: shared expenses live in المجمّع only, exactly as in profit.js.
      // Including them here made the two reports differ by the shared amount.
      if (expense.scope !== division) continue;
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
  return { id: 'stock-valuation', columns: includeCost ? columns : columns.slice(0, 2), rows, totals: nullMixedUnitQtyTotal(rows, totals) };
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
    // A draft (or deleted) sale never sold anything; it must not make a
    // never-sold item look recently sold.
    if (document.type !== 'sale' || document.status === 'draft' || document.deletedAt) continue;
    for (const line of document.lines || []) {
      const current = lastSale.get(line.itemId);
      if (!current || document.date > current) lastSale.set(line.itemId, document.date);
    }
  }
  const rows = [];
  for (const item of items || []) {
    if (division && division !== 'consolidated' && item.division !== division) continue;
    if (item.tracksStock === false) continue;
    const state = itemState.get(item.id);
    if (!state || state.qty3 <= 0) continue;
    const date = lastSale.get(item.id) || null;
    const daysIdle = date ? Math.floor((asOfTime - new Date(`${date}T00:00:00Z`).getTime()) / DAY_MS) : null;
    if (date && daysIdle < days) continue;
    // Never sold: days is null (the table prints «—» beside a «—» last-sale),
    // not a -1 the reader has to decode.
    rows.push({ itemId: item.id, name: itemDisplayName(item), division: item.division, unit: item.baseUnit, qty3: state.qty3, lastSale: date, days: daysIdle, value: state.valuePiasters });
  }
  rows.sort((a, b) => (b.days === null ? 999999 : b.days) - (a.days === null ? 999999 : a.days));
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  return { id: 'slow-moving', columns, rows, totals: nullMixedUnitQtyTotal(rows, totals) };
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
    { key: 'expiry', printAlign: 'right', labelKey: 'reports.columns.expiryMonth', type: 'month' },
    { key: 'daysLeft', labelKey: 'reports.columns.daysLeft', type: 'number' },
    { key: 'qty3', labelKey: 'reports.columns.onHand', type: 'qty', total: true },
    { key: 'group', labelKey: 'reports.columns.group', type: 'text' },
  ];
  const rows = [
    ...data.near.map((row) => ({ ...row, group: 'reports.expiry.near' })),
    ...data.expired.map((row) => ({ ...row, group: 'reports.expiry.expired' })),
    ...data.undated.map((row) => ({ itemId: row.itemId, name: row.name, expiry: null, daysLeft: null, qty3: row.qty3, unit: row.unit, group: 'reports.expiry.undated' })),
    ...data.unallocated.map((row) => ({ itemId: row.itemId, name: row.name, expiry: null, daysLeft: null, qty3: row.qty3, unit: row.unit, group: 'reports.expiry.unallocated' })),
  ];
  const totals = emptyTotals(columns);
  rows.forEach((row) => sumInto(totals, row));
  return { id: 'near-expiry', columns, rows, totals: nullMixedUnitQtyTotal(rows, totals), meta: { thresholds: data.thresholds } };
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
  // One rule everywhere (cheques screen, Excel, this report): the money total
  // counts live cheques only. Bounced/cancelled rows still print for the
  // record, but their amount is not money in hand or owed.
  for (const row of rows) {
    if (row.status === 'cheque.status.bounced' || row.status === 'cheque.status.cancelled') continue;
    sumInto(totals, row);
  }
  return { id: 'cheques', columns, rows, totals };
}

/**
 * «المبيعات آخر ١٢ شهراً» — NET sales per month, by the same definition as the dashboard
 * card: gross, less discounts, less sale returns and compensations. It used to plot the
 * sum of totals.total, so December read 2,370.49 under a card reading 2,300.49.
 * netSalesByMonth is that same definition in one pass (a sale contributes its
 * total — subtotal less invoice discount — which is gross less both discounts;
 * returns and compensations come off), instead of twelve computeProfit calls
 * each rescanning every document and expense. Callers may still pass
 * expenses/docCosts; net sales never read them.
 */
export function monthlyNetSales({ documents, division, months = 12, asOf }) {
  // The caller passes the device's local day; the fallback only keeps the function total.
  const now = new Date(`${asOf || new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  const keys = [];
  for (let index = months - 1; index >= 0; index -= 1) {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - index, 1));
    keys.push(date.toISOString().slice(0, 7));
  }
  if (!keys.length) return [];
  const lastKey = keys[keys.length - 1];
  const lastDay = new Date(Date.UTC(Number(lastKey.slice(0, 4)), Number(lastKey.slice(5, 7)), 0)).getUTCDate();
  const byMonth = netSalesByMonth(documents, {
    from: `${keys[0]}-01`,
    to: `${lastKey}-${String(lastDay).padStart(2, '0')}`,
  });
  return keys.map((key) => {
    const month = byMonth[key] || { chicks: 0, feed: 0, meds: 0 };
    const value = division === 'consolidated'
      ? month.chicks + month.feed + month.meds
      : (month[division] || 0);
    return { key, value };
  });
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
  // Payments are NOT date-filtered here: todayFigures checks each kind's own date,
  // and a cheque received last week but cleared today is today's collection.
  const pays = (payments || []).filter((payment) => scope(payment));
  const figures = todayFigures({ documents: docs, payments: pays, asOf });
  let sales = 0;
  let purchases = 0;
  for (const document of docs) {
    const totals = computeDocumentTotals(document);
    if (document.type === 'sale') sales += totals.total;
    if (document.type === 'saleReturn') sales -= totals.total;
    if (document.type === 'purchase') purchases += totals.total;
    if (document.type === 'purchaseReturn') purchases -= totals.total;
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
    { key: 'chequesClearedIn', label: 'reports.lines.chequesClearedInToday', amount: figures.chequesClearedIn },
    { key: 'chequesClearedOut', label: 'reports.lines.chequesClearedOutToday', amount: figures.chequesClearedOut },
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
      action: auditActionLabel(entry.action),
      entity: auditEntityLabel(entry.entity),
      entityId: entry.entityId,
      summary: auditSummaryLabel(entry.summary),
      division: entry.division,
    });
  }
  rows.sort((a, b) => (a.at < b.at ? 1 : -1));
  return { id: 'audit', columns, rows, totals: {} };
}

export function statementReport({ partyId, role, documents, payments, openingBalances, items, options }) {
  const rows = buildStatement({ partyId, role, documents, payments, openingBalances, items }, options || {});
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

/**
 * «تاريخ الصنف»: every transaction that ever touched one item, from its first
 * movement, one row per document (historical duplicate lines of the same item
 * in one invoice aggregate into that document's single row). Quantity and unit
 * print as transacted (طن/كيلو/شيكارة), signed by the stock effect; the
 * running balance is always in the base unit so it ties to stock valuation.
 * Expiry months on the lines print on the same row. Totals in meta.summary:
 * purchases, sales and what remains, quantity in base unit plus money.
 */
export function itemHistoryReport({ item, documents, parties }) {
  // Print widths are sized (with the smaller item-history print font in
  // reports.js) so every numeric column — above all the last two, expiry and
  // stock balance — fits on the transaction's single line inside the row:
  // «1,000 شيكارة» and the «رصيد المخزون» header both fit the balance column.
  const columns = [
    { key: 'date', labelKey: 'reports.columns.date', type: 'date', printWidth: 1.4 },
    { key: 'docType', printAlign: 'center', labelKey: 'reports.columns.type', type: 'text', printWidth: 1.3 },
    { key: 'number', labelKey: 'reports.columns.number', type: 'text', printWidth: 1.75 },
    { key: 'party', labelKey: 'reports.columns.party', type: 'text', printWidth: 2.6 },
    { key: 'qty3', labelKey: 'reports.columns.qty', type: 'qty', printWidth: 1.7 },
    { key: 'price', labelKey: 'reports.columns.price', type: 'money', printWidth: 1.15 },
    { key: 'total', labelKey: 'reports.columns.total', type: 'money', printWidth: 1.35 },
    { key: 'expiry', printAlign: 'center', labelKey: 'reports.columns.expiryMonth', type: 'text', printWidth: 1.1 },
    { key: 'balanceAfter3', labelKey: 'reports.columns.stockBalance', type: 'qty', unitKey: 'baseUnit', printWidth: 1.71 },
  ];
  if (!item) return { id: 'item-history', columns, rows: [], totals: {}, meta: { summary: [] } };
  const partyById = new Map((parties || []).map((party) => [party.id, party]));
  const rows = [];
  let balance3 = 0;
  const sums = {
    purchase: { qty3: 0, money: 0 },
    sale: { qty3: 0, money: 0 },
    saleReturn: { qty3: 0, money: 0 },
    purchaseReturn: { qty3: 0, money: 0 },
    compensation: { qty3: 0, money: 0 },
  };
  const ordered = sortDocuments((documents || []).filter((document) => document
    && !document.deletedAt && document.status !== 'draft'));
  for (const document of ordered) {
    const totals = computeDocumentTotals(document);
    const lines = totals.lines.filter((line) => line.itemId === item.id);
    if (!lines.length) continue;
    const effect = STOCK_EFFECT[document.type] || 0;
    const baseQty3 = lines.reduce((sum, line) => sum + toBaseQty3(item, line.qty3 || 0, line.unit), 0);
    const total = lines.reduce((sum, line) => sum + line.netAfterInvoiceDiscount, 0);
    const sameUnit = lines.every((line) => line.unit === lines[0].unit);
    const enteredQty3 = sameUnit
      ? lines.reduce((sum, line) => sum + Math.trunc(line.qty3 || 0), 0)
      : baseQty3;
    const unit = sameUnit ? (lines[0].unit || item.baseUnit) : item.baseUnit;
    // purchaseCredit (إشعار خصم) never moves stock: its quantity prints as
    // «—» and its money is negative (a discount off the supplier), never a
    // positive quantity that looks like stock coming in.
    const sign = effect === 0 ? -1 : effect;
    balance3 += effect * baseQty3;
    if (sums[document.type]) {
      sums[document.type].qty3 += baseQty3;
      sums[document.type].money += total;
    }
    const expiries = [...new Set(lines.map((line) => line.expiry).filter(Boolean))]
      .map((expiry) => `${String(expiry).slice(5, 7)}/${String(expiry).slice(0, 4)}`);
    const party = partyById.get(document.partyId);
    rows.push({
      date: document.date,
      docType: `reports.itemHistory.types.${document.type}`,
      number: document.number,
      party: party ? party.name : '',
      partyId: document.partyId,
      division: document.division,
      qty3: effect === 0 ? null : sign * enteredQty3,
      unit,
      price: enteredQty3 ? divRoundHalfUp(total * 1000, enteredQty3) : 0,
      total: sign * total,
      expiry: expiries.join('، '),
      balanceAfter3: balance3,
      baseUnit: item.baseUnit,
    });
  }
  const summary = [
    { labelKey: 'reports.itemHistory.purchases', qty3: sums.purchase.qty3, unit: item.baseUnit, money: sums.purchase.money },
    { labelKey: 'reports.itemHistory.sales', qty3: sums.sale.qty3, unit: item.baseUnit, money: sums.sale.money },
  ];
  if (sums.saleReturn.qty3 || sums.saleReturn.money) {
    summary.push({ labelKey: 'reports.itemHistory.saleReturns', qty3: sums.saleReturn.qty3, unit: item.baseUnit, money: sums.saleReturn.money });
  }
  if (sums.purchaseReturn.qty3 || sums.purchaseReturn.money) {
    summary.push({ labelKey: 'reports.itemHistory.purchaseReturns', qty3: sums.purchaseReturn.qty3, unit: item.baseUnit, money: sums.purchaseReturn.money });
  }
  if (sums.compensation.qty3 || sums.compensation.money) {
    summary.push({ labelKey: 'reports.itemHistory.compensations', qty3: sums.compensation.qty3, unit: item.baseUnit, money: sums.compensation.money });
  }
  summary.push({ labelKey: 'reports.itemHistory.remaining', qty3: balance3, unit: item.baseUnit, money: null });
  return {
    id: 'item-history',
    columns,
    rows,
    totals: {},
    meta: { itemId: item.id, itemName: itemDisplayName(item), summary },
  };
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
