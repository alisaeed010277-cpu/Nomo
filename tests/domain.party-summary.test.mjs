// ملخص العملاء / ملخص الموردين: the numbers have to tie.
// For every row: opening + net sales - net collections = ending balance, for any range,
// and the totals row is the plain sum of the rows above it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { partySummaryReport } from '../js/domain/reports.js';

function doc(type, id, partyId, date, total, paidNow = 0, division = 'feed') {
  // total is in piasters; qty3 = 100000 units at unitPrice = total / 100
  return {
    id,
    type,
    division,
    partyId,
    date,
    number: id,
    status: 'posted',
    paidNow,
    invoiceDiscount: { type: 'amount', value: 0 },
    lines: [{ itemId: 'i1', qty3: 100000, unitPrice: Math.round(total / 100), unit: 'شيكارة', index: 0 }],
  };
}

const parties = [
  { id: 'a', division: 'feed', name: 'أحمد', isCustomer: true },
  { id: 'b', division: 'chicks', name: 'محمد', isCustomer: true },
  { id: 's', division: 'feed', name: 'المورد', isSupplier: true },
];

const openingBalances = [{ partyId: 'a', role: 'customer', amount: 50000 }];

const documents = [
  doc('sale', 's0', 'a', '2025-12-01', 30000),
  doc('sale', 's1', 'a', '2026-01-10', 100000, 20000),
  doc('saleReturn', 'r1', 'a', '2026-01-20', 10000),
  doc('compensation', 'c1', 'a', '2026-01-25', 5000),
  doc('sale', 's2', 'b', '2026-01-12', 60000, 60000, 'chicks'),
  doc('purchase', 'p1', 's', '2026-01-15', 70000, 10000),
  doc('purchaseReturn', 'pr1', 's', '2026-01-18', 5000),
];

const payments = [
  { id: 'pay1', partyId: 'a', role: 'customer', direction: 'in', amount: 40000, discount: 1000, method: 'cash', accountId: 'cash', date: '2026-01-22' },
  // A bounced cheque is not money: it must never appear in صافي تحصيل.
  { id: 'pay2', partyId: 'a', role: 'customer', direction: 'in', amount: 99999, discount: 0, method: 'cheque', accountId: 'bank', date: '2026-01-23', cheque: { status: 'bounced' } },
  { id: 'pay3', partyId: 's', role: 'supplier', direction: 'out', amount: 20000, discount: 0, method: 'cash', accountId: 'cash', date: '2026-01-19' },
];

const range = { from: '2026-01-01', to: '2026-01-31' };

test('customer summary: opening is brought forward, and every row ties', () => {
  const report = partySummaryReport({ parties, documents, payments, openingBalances, range, division: 'feed', role: 'customer', options: {} });
  const row = report.rows.find((entry) => entry.partyId === 'a');
  assert.ok(row, 'the customer with activity is in the report');
  assert.equal(row.opening, 80000, 'opening = the stored opening row plus the December invoice');
  assert.equal(row.sales, 100000);
  assert.equal(row.returns, 15000, 'returns = sale returns plus compensations');
  assert.equal(row.net, 85000);
  assert.equal(row.collections, 61000, 'net collections = paid at invoice + collection + its discount');
  assert.equal(row.ending, 104000);
  assert.equal(row.opening + row.net - row.collections, row.ending, 'the row adds up');
  assert.equal(report.totals.ending, row.ending);
});

test('a bounced cheque never counts and the division filter holds', () => {
  const withBounced = partySummaryReport({ parties, documents, payments, openingBalances, range, division: 'feed', role: 'customer', options: {} });
  const withoutBounced = partySummaryReport({ parties, documents, payments: payments.filter((payment) => payment.id !== 'pay2'), openingBalances, range, division: 'feed', role: 'customer', options: {} });
  assert.equal(withBounced.rows[0].collections, withoutBounced.rows[0].collections);
  const chicks = partySummaryReport({ parties, documents, payments, openingBalances, range, division: 'chicks', role: 'customer', options: {} });
  assert.deepEqual(chicks.rows.map((row) => row.partyId), ['b']);
  assert.equal(chicks.rows[0].opening, 0);
  assert.equal(chicks.rows[0].ending, 0, 'paid in full, so nothing is owed');
});

test('an earlier period shows the same money as opening, not as sales', () => {
  const december = partySummaryReport({ parties, documents, payments, openingBalances, range: { from: '2025-12-01', to: '2025-12-31' }, division: 'feed', role: 'customer', options: {} });
  const row = december.rows.find((entry) => entry.partyId === 'a');
  assert.equal(row.opening, 50000);
  assert.equal(row.sales, 30000);
  assert.equal(row.ending, 80000);
  assert.equal(row.opening + row.net - row.collections, row.ending);
});

test('supplier summary: purchases, returns, net and paid', () => {
  const report = partySummaryReport({ parties, documents, payments, openingBalances, range, division: 'feed', role: 'supplier', options: {} });
  const row = report.rows.find((entry) => entry.partyId === 's');
  assert.ok(row);
  assert.equal(row.purchases, 70000);
  assert.equal(row.returns, 5000);
  assert.equal(row.net, 65000);
  assert.equal(row.paid, 30000, 'paid at invoice plus the supplier payment');
  assert.equal(row.ending, 35000);
  assert.equal(row.net - row.paid, row.ending, 'with no opening balance the supplier row adds up');
});

test('the totals row is the sum of the rows, for every column', () => {
  const report = partySummaryReport({ parties, documents, payments, openingBalances, range, division: 'consolidated', role: 'customer', options: {} });
  for (const column of report.columns.filter((entry) => entry.total)) {
    const sum = report.rows.reduce((total, row) => total + Math.trunc(row[column.key] || 0), 0);
    assert.equal(report.totals[column.key], sum, `totals.${column.key}`);
  }
  assert.equal(report.totalsRow, true);
});
