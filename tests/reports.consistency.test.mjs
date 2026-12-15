// Two surfaces that must agree with the dashboard card.
//
// 1. The on-screen income statement is a table built from report rows. It used to be a
//    second hand-written list that had no «تعويضات» row, so its printed lines added up to
//    2,350.49 under a صافي المبيعات of 2,300.49. It now renders incomeStatement()'s rows.
// 2. «المبيعات آخر ١٢ شهراً» plotted the sum of totals.total, so the December point read
//    2,370.49 under a card reading 2,300.49. It now asks computeProfit for each month.
//
// Both tests assert the agreement, not the implementation.

import test from 'node:test';
import assert from 'node:assert/strict';
import { computeProfit } from '../js/domain/profit.js';
import { incomeStatementReport, monthlyNetSales } from '../js/domain/reports.js';
import { replayStock } from '../js/domain/stock.js';

const items = [
  { id: 'i1', division: 'chicks', name: 'كتكوت', baseUnit: 'كتكوت', tracksStock: true, defaultCost: 1500, altUnits: [] },
];

function doc(id, type, date, qty3, unitPrice, extra = {}) {
  return {
    id,
    type,
    division: 'chicks',
    partyId: 'p1',
    date,
    createdAt: `${date}T00:00:00.000Z`,
    number: id,
    status: 'posted',
    paidNow: 0,
    invoiceDiscount: { type: 'amount', value: 0 },
    lines: [{ itemId: 'i1', qty3, unitPrice, unit: 'كتكوت', discountType: 'amount', discountValue: 0 }],
    ...extra,
  };
}

// A month with everything the card nets out: two sales (one discounted), a return and a
// compensation — the same shape as his December.
const documents = [
  doc('p1', 'purchase', '2026-01-02', 200000, 1000),
  doc('s1', 'sale', '2026-01-05', 100000, 2000),                       // 200,000
  doc('s2', 'sale', '2026-01-06', 100000, 2000, { invoiceDiscount: { type: 'amount', value: 50000 } }),
  doc('r1', 'saleReturn', '2026-01-07', 10000, 2000),                  // 20,000
  doc('c1', 'compensation', '2026-01-08', 25000, 2000),                // 50,000
];
const range = { from: '2026-01-01', to: '2026-01-31' };
const stock = replayStock({ documents, items });
const expenses = [];

test('the on-screen income statement adds up to its own صافي المبيعات line', () => {
  const report = incomeStatementReport({ documents, docCosts: stock.docCosts, expenses, range, division: 'chicks' });
  const amount = (key) => report.rows.find((row) => row.key === key).amount;

  assert.ok(report.rows.some((row) => row.key === 'compensations'), 'the compensations row is printed');

  const above = ['sales', 'discounts', 'saleReturns', 'compensations'].reduce((sum, key) => sum + amount(key), 0);
  assert.equal(above, amount('netSales'), 'the lines above صافي المبيعات sum to it');
  assert.equal(amount('grossProfit'), amount('netSales') + amount('cogs'));
  assert.equal(amount('divisionProfit'), amount('grossProfit') + amount('directExpenses'));

  // and the figure itself: 400,000 gross - 50,000 discount - 20,000 return - 50,000
  assert.equal(amount('netSales'), 280000);
});

test('every row the income statement prints has a label in Arabic', async () => {
  const { hasKey } = await import('../js/i18n/ar.js');
  const report = incomeStatementReport({ documents, docCosts: stock.docCosts, expenses, range, division: 'chicks' });
  for (const row of report.rows) {
    assert.ok(hasKey(row.label), `${row.label} exists`);
  }
});

test('the last point of the 12-month chart equals the dashboard card for that month', () => {
  const points = monthlyNetSales({ documents, expenses, docCosts: stock.docCosts, division: 'chicks', asOf: '2026-01-20' });
  const last = points[points.length - 1];
  assert.equal(last.key, '2026-01');

  const card = computeProfit({ documents, docCosts: stock.docCosts, expenses, range });
  assert.equal(last.value, card.divisions.chicks.netSales, 'the chart and the card read the same figure');
  assert.equal(last.value, 280000, 'net of discounts, returns and compensations — not 400,000 or 350,000');
  assert.equal(points.length, 12);
});
