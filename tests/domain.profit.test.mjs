// The M3 profit model: no allocation. Shared expenses live only under المجمّع and are
// never split across divisions, so company net = sum of division profits - shared.

import test from 'node:test';
import assert from 'node:assert/strict';
import { computeProfit, computeDivisionRevenue, profitIdentityHolds, incomeStatement, companyIncomeStatement } from '../js/domain/profit.js';
import { replayStock } from '../js/domain/stock.js';
import { computeDocumentTotals } from '../js/domain/ledger.js';

const items = [
  { id: 'i1', division: 'chicks', name: 'كتكوت', baseUnit: 'كتكوت', tracksStock: true, defaultCost: 1500, altUnits: [] },
  { id: 'i2', division: 'feed', name: 'علف', baseUnit: 'شيكارة', tracksStock: true, defaultCost: 95000, altUnits: [] },
  { id: 'i3', division: 'meds', name: 'دواء', baseUnit: 'عبوة', tracksStock: true, defaultCost: 9000, altUnits: [] },
];

function doc(id, type, division, itemId, date, qty3, unitPrice, unit, extra = {}) {
  return {
    id,
    type,
    division,
    partyId: 'p1',
    date,
    createdAt: `${date}T00:00:00.000Z`,
    number: id,
    status: 'posted',
    paidNow: 0,
    invoiceDiscount: { type: 'amount', value: 0 },
    lines: [{ itemId, qty3, unitPrice, unit, discountType: 'amount', discountValue: 0 }],
    ...extra,
  };
}

const documents = [
  doc('p1', 'purchase', 'chicks', 'i1', '2026-01-02', 100000, 1000, 'كتكوت'),
  doc('s1', 'sale', 'chicks', 'i1', '2026-01-05', 100000, 2000, 'كتكوت'),
  doc('p2', 'purchase', 'feed', 'i2', '2026-01-02', 1000, 90000, 'شيكارة'),
  doc('s2', 'sale', 'feed', 'i2', '2026-01-06', 1000, 110000, 'شيكارة'),
  doc('p3', 'purchase', 'meds', 'i3', '2026-01-02', 1000, 9000, 'عبوة'),
  doc('s3', 'sale', 'meds', 'i3', '2026-01-07', 1000, 14000, 'عبوة'),
];

const expenses = [
  { id: 'e1', scope: 'shared', category: 'إيجار', amount: 10000, date: '2026-01-10', accountId: 'a' },
  { id: 'e2', scope: 'shared', category: 'كهرباء', amount: 5000, date: '2026-01-12', accountId: 'a' },
  { id: 'e3', scope: 'feed', category: 'نقل', amount: 2000, date: '2026-01-15', accountId: 'a' },
];

const range = { from: '2026-01-01', to: '2026-01-31' };

function profit() {
  const stock = replayStock({ documents, items });
  return computeProfit({ documents, docCosts: stock.docCosts, expenses, range });
}

test('net sales, gross profit and division profit follow the M3 formulas', () => {
  const result = profit();
  const chicks = result.divisions.chicks;
  assert.equal(chicks.sales, 200000);
  assert.equal(chicks.cogs, 100000);
  assert.equal(chicks.netSales, 200000);
  assert.equal(chicks.grossProfit, 100000);
  assert.equal(chicks.directExpenses, 0);
  assert.equal(chicks.divisionProfit, 100000);

  const feed = result.divisions.feed;
  assert.equal(feed.netSales, 110000);
  assert.equal(feed.cogs, 90000);
  assert.equal(feed.grossProfit, 20000);
  assert.equal(feed.directExpenses, 2000);
  assert.equal(feed.divisionProfit, 18000);
});

test('shared expenses never reach a division and are subtracted once from the company', () => {
  const result = profit();
  assert.equal(result.sharedExpenses, 15000);
  const sumOfDivisions = result.divisions.chicks.divisionProfit
    + result.divisions.feed.divisionProfit
    + result.divisions.meds.divisionProfit;
  assert.equal(result.divisionProfitTotal, sumOfDivisions);
  assert.equal(result.companyNetProfit, sumOfDivisions - 15000);
  assert.equal(profitIdentityHolds(result), true);
});

test('the allocation fields are gone from the profit result', () => {
  const result = profit();
  assert.equal(result.allocation, undefined);
  assert.equal(result.unallocatedShared, undefined);
  assert.equal(result.divisions.chicks.allocatedShared, undefined);
  assert.equal(result.divisions.chicks.netProfit, undefined);
});

test('an invoice discount in EGP reduces net sales and the division profit', () => {
  const discounted = [
    ...documents,
    doc('s4', 'sale', 'chicks', 'i1', '2026-01-09', 100000, 2000, 'كتكوت', { invoiceDiscount: { type: 'amount', value: 50000 } }),
  ];
  const stock = replayStock({ documents: discounted, items });
  const result = computeProfit({ documents: discounted, docCosts: stock.docCosts, expenses, range });
  const totals = computeDocumentTotals(discounted.find((row) => row.id === 's4'));
  assert.equal(totals.total, 150000);
  assert.equal(totals.invoiceDiscountAmount, 50000);
  // sales is gross: the two sales are 200,000 each before the 50,000 discount
  assert.equal(result.divisions.chicks.sales, 400000);
  assert.equal(result.divisions.chicks.discounts, 50000);
  assert.equal(result.divisions.chicks.netSales, 350000);
});

test('the income statement adds up: sales - discounts - returns = net sales', () => {
  const discounted = [
    ...documents,
    doc('s4', 'sale', 'chicks', 'i1', '2026-01-09', 100000, 2000, 'كتكوت', { invoiceDiscount: { type: 'amount', value: 50000 } }),
    doc('r1', 'saleReturn', 'chicks', 'i1', '2026-01-10', 10000, 2000, 'كتكوت'),
  ];
  const stock = replayStock({ documents: discounted, items });
  const result = computeProfit({ documents: discounted, docCosts: stock.docCosts, expenses, range });
  const chicks = result.divisions.chicks;
  assert.equal(chicks.sales - chicks.discounts - chicks.saleReturns - chicks.compensations, chicks.netSales);
  assert.equal(chicks.sales, 400000, 'gross, before the discount');
  assert.equal(chicks.discounts, 50000);
  assert.equal(chicks.saleReturns, 20000);
  assert.equal(chicks.netSales, 330000, 'net of the discount and the return, once each');
});

test('a sale return reduces net sales and gives the cost back', () => {
  const withReturn = [
    ...documents,
    {
      ...doc('r1', 'saleReturn', 'chicks', 'i1', '2026-01-10', 40000, 2000, 'كتكوت', { sourceDocumentId: 's1' }),
      lines: [{ itemId: 'i1', qty3: 40000, unitPrice: 2000, unit: 'كتكوت', discountType: 'amount', discountValue: 0, sourceLineIndex: 0 }],
    },
  ];
  const stock = replayStock({ documents: withReturn, items });
  const result = computeProfit({ documents: withReturn, docCosts: stock.docCosts, expenses, range });
  assert.equal(result.divisions.chicks.saleReturns, 80000);
  assert.equal(result.divisions.chicks.netSales, 120000);
  assert.equal(result.divisions.chicks.cogs, 60000);
  assert.equal(result.divisions.chicks.divisionProfit, 60000);
});

test('the division income statement ends at division profit', () => {
  const statement = incomeStatement({ division: 'feed', documents, docCosts: replayStock({ documents, items }).docCosts, expenses, range });
  const keys = statement.rows.map((row) => row.key);
  assert.deepEqual(keys, ['sales', 'discounts', 'saleReturns', 'compensations', 'netSales', 'cogs', 'grossProfit', 'directExpenses', 'divisionProfit']);
  assert.equal(statement.rows.find((row) => row.key === 'divisionProfit').amount, 18000);
  assert.equal(statement.divisionProfit, 18000);
});

test('the consolidated income statement carries the three divisions, shared and company net', () => {
  const statement = companyIncomeStatement({ documents, docCosts: replayStock({ documents, items }).docCosts, expenses, range });
  assert.equal(statement.divisions.length, 3);
  assert.equal(statement.sharedExpenses, 15000);
  assert.equal(statement.divisionProfitTotal, statement.divisions.reduce((sum, row) => sum + row.divisionProfit, 0));
  assert.equal(statement.companyNetProfit, statement.divisionProfitTotal - statement.sharedExpenses);
});

test('a period with no documents yields zeros, not NaN', () => {
  const empty = computeDivisionRevenue({ division: 'chicks', documents: [], docCosts: new Map(), expenses: [], range });
  assert.equal(empty.netSales, 0);
  assert.equal(empty.divisionProfit, 0);
});
