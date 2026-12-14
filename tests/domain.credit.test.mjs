// Credit terms: defaults, per-party overrides, due dates, overdue FIFO and the new
// aging buckets (not due / 1-7 / 8-30 / 31-60 / 61+).

import test from 'node:test';
import assert from 'node:assert/strict';
import { creditDaysFor, dueDateFor, overdueCustomers, supplierDues, DEFAULT_CREDIT_DAYS } from '../js/domain/credit.js';
import { computeAging, bucketFor, AGING_BUCKETS, computeOverdueList } from '../js/domain/ledger.js';

const settings = { private: { creditDaysCustomer: 35, creditDaysSupplier: 30 } };

test('credit days: party override, then settings, then the built-in default', () => {
  assert.equal(creditDaysFor({ creditDays: 40 }, 'customer', settings), 40);
  assert.equal(creditDaysFor({ creditDays: null }, 'customer', settings), 35);
  assert.equal(creditDaysFor({}, 'supplier', settings), 30);
  assert.equal(creditDaysFor({}, 'customer', { private: {} }), DEFAULT_CREDIT_DAYS.customer);
  assert.equal(creditDaysFor({}, 'supplier', { private: {} }), DEFAULT_CREDIT_DAYS.supplier);
  assert.equal(creditDaysFor({ creditDays: 0 }, 'customer', settings), 35, 'zero is not a usable override');
});

test('a due date is the invoice date plus the credit days', () => {
  assert.equal(dueDateFor('2026-01-01', 35), '2026-02-05');
  assert.equal(dueDateFor('2026-01-01', 30), '2026-01-31');
  assert.equal(dueDateFor('2026-12-20', 35), '2027-01-24');
});

test('aging buckets follow the M3 thresholds', () => {
  assert.equal(bucketFor(-3), 'notDue');
  assert.equal(bucketFor(0), 'notDue');
  assert.equal(bucketFor(1), 'd1_7');
  assert.equal(bucketFor(7), 'd1_7');
  assert.equal(bucketFor(8), 'd8_30');
  assert.equal(bucketFor(30), 'd8_30');
  assert.equal(bucketFor(31), 'd31_60');
  assert.equal(bucketFor(60), 'd31_60');
  assert.equal(bucketFor(61), 'd61plus');
  assert.deepEqual(AGING_BUCKETS, ['notDue', 'd1_7', 'd8_30', 'd31_60', 'd61plus']);
});

function sale(id, partyId, date, dueDate, qty3, unitPrice) {
  return {
    id,
    type: 'sale',
    division: 'feed',
    partyId,
    date,
    dueDate,
    createdAt: `${date}T00:00:00.000Z`,
    number: id,
    status: 'posted',
    paidNow: 0,
    invoiceDiscount: { type: 'amount', value: 0 },
    lines: [{ itemId: 'i1', qty3, unitPrice, unit: 'شيكارة', index: 0 }],
  };
}

test('an invoice is overdue only after its due date; an unallocated payment is credit', () => {
  const documents = [
    sale('s1', 'c1', '2026-01-01', '2026-01-10', 100000, 1000),
    sale('s2', 'c1', '2026-01-05', '2026-01-20', 100000, 1000),
  ];
  const payments = [{ id: 'p1', partyId: 'c1', role: 'customer', direction: 'in', amount: 50000, discount: 0, method: 'cash', accountId: 'cash', date: '2026-01-11' }];
  const aging = computeAging({ partyId: 'c1', role: 'customer', documents, payments, openingBalances: [], asOf: '2026-01-25' });
  // nothing was pointed at an invoice, so both keep their own remaining and the 50000 is credit
  assert.equal(aging.total, 200000);
  assert.equal(aging.creditRemaining, 50000);
  const first = aging.items.find((row) => row.number === 's1');
  assert.equal(first.remaining, 100000);
  assert.equal(first.daysOverdue, 15);
  assert.equal(first.bucket, 'd8_30');
  const second = aging.items.find((row) => row.number === 's2');
  assert.equal(second.remaining, 100000);
  assert.equal(second.daysOverdue, 5);
  assert.equal(second.bucket, 'd1_7');
});

test('the overdue list carries the party, days late and amount', () => {
  const parties = [
    { id: 'c1', division: 'feed', name: 'أحمد', isCustomer: true },
    { id: 'c2', division: 'feed', name: 'محمد', isCustomer: true },
  ];
  const documents = [
    sale('s1', 'c1', '2026-01-01', '2026-01-10', 100000, 1000),
    sale('s2', 'c2', '2026-01-01', '2026-01-28', 100000, 1000),
  ];
  const rows = overdueCustomers({ parties, documents, payments: [], openingBalances: [] }, '2026-02-15');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].partyId, 'c1');
  assert.equal(rows[0].daysLate, 36);
  assert.equal(rows[0].amount, 100000);
  assert.equal(rows[1].daysLate, 18);
});

test('supplier dues split into due within 7 days and overdue', () => {
  const parties = [{ id: 's1', division: 'feed', name: 'مورد', isSupplier: true }];
  const documents = [
    { ...sale('p1', 's1', '2026-01-01', '2026-01-15', 100000, 1000), type: 'purchase' },
    { ...sale('p2', 's1', '2026-01-05', '2026-02-20', 100000, 1000), type: 'purchase' },
    { ...sale('p3', 's1', '2026-01-06', '2026-01-25', 100000, 1000), type: 'purchase' },
  ];
  const dues = supplierDues({ parties, documents, payments: [], openingBalances: [] }, '2026-01-20');
  assert.equal(dues.overdue.length, 1);
  assert.equal(dues.overdue[0].number, 'p1');
  assert.equal(dues.soon.length, 1);
  assert.equal(dues.soon[0].number, 'p3');
  assert.equal(dues.soon[0].daysLeft, 5);
});

test('computeOverdueList ignores a party with nothing overdue', () => {
  const parties = [{ id: 'c1', division: 'feed', name: 'أحمد', isCustomer: true }];
  const documents = [sale('s1', 'c1', '2026-01-01', '2026-03-01', 100000, 1000)];
  assert.deepEqual(computeOverdueList({ parties, documents, payments: [], openingBalances: [], role: 'customer', asOf: '2026-01-10' }), []);
});
