// Document totals, balances, aging FIFO, accounts and the transfer invariant.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeDocumentTotals, computePartyBalances, computeAging, computeAccountBalances, buildStatement,
  documentRemaining, autoAllocate, planAllocationRepair,
} from '../js/domain/ledger.js';

const base = { deletedAt: null, status: 'posted' };

function doc(overrides) {
  return { ...base, id: overrides.id || `d-${Math.random().toString(36).slice(2, 8)}`, createdAt: '2026-01-01T00:00:00Z', ...overrides };
}

test('document totals: line discounts, invoice discount and proportional spread', () => {
  const document = doc({
    type: 'sale',
    lines: [
      { itemId: 'i1', qty3: 1000, unit: 'كيلو', unitPrice: 10000, discountType: 'amount', discountValue: 0 },
      { itemId: 'i2', qty3: 2000, unit: 'كيلو', unitPrice: 5000, discountType: 'percent', discountValue: 1000 },
    ],
    invoiceDiscount: { type: 'amount', value: 1000 },
  });
  const totals = computeDocumentTotals(document);
  assert.equal(totals.lines[0].gross, 10000);
  assert.equal(totals.lines[1].gross, 10000);
  assert.equal(totals.lines[1].discountAmount, 1000); // 10%
  assert.equal(totals.subtotal, 19000);
  assert.equal(totals.invoiceDiscountAmount, 1000);
  assert.equal(totals.total, 18000);
  const spread = totals.lines.reduce((sum, line) => sum + line.allocatedInvoiceDiscount, 0);
  assert.equal(spread, 1000);
  assert.equal(totals.lines.reduce((sum, line) => sum + line.netAfterInvoiceDiscount, 0), 18000);
});

test('invoice discount never exceeds the subtotal', () => {
  const totals = computeDocumentTotals(doc({
    type: 'sale',
    lines: [{ itemId: 'i1', qty3: 1000, unit: 'كيلو', unitPrice: 1000, discountType: 'amount', discountValue: 0 }],
    invoiceDiscount: { type: 'amount', value: 5000 },
  }));
  assert.equal(totals.total, 0);
});

test('customer balance: opening + sales - returns - compensations - paidNow + refunds - collections - discount', () => {
  const parties = [{ id: 'p1', division: 'feed' }];
  const openingBalances = [{ id: 'o1', partyId: 'p1', role: 'customer', amount: 10000 }];
  const documents = [
    doc({ id: 's1', type: 'sale', partyId: 'p1', division: 'feed', date: '2026-01-02', paidNow: 2000, paidAccountId: 'a1', lines: [{ itemId: 'i1', qty3: 1000, unit: 'كيلو', unitPrice: 10000, discountType: 'amount', discountValue: 0 }] }),
    doc({ id: 'r1', type: 'saleReturn', partyId: 'p1', division: 'feed', date: '2026-01-03', paidNow: 1000, paidAccountId: 'a1', lines: [{ itemId: 'i1', qty3: 500, unit: 'كيلو', unitPrice: 10000, discountType: 'amount', discountValue: 0 }] }),
    doc({ id: 'c1', type: 'compensation', partyId: 'p1', division: 'feed', date: '2026-01-04', lines: [{ itemId: 'i1', qty3: 200, unit: 'كيلو', unitPrice: 10000, discountType: 'amount', discountValue: 0 }] }),
  ];
  const payments = [
    { id: 'pay1', partyId: 'p1', role: 'customer', direction: 'in', amount: 3000, discount: 500, date: '2026-01-05' },
  ];
  const balances = computePartyBalances({ parties, openingBalances, documents, payments });
  const entry = balances.get('p1');
  // 10000 + 10000 - 5000 - 2000 - 2000 + 1000 - 3500 = 8500
  assert.equal(entry.customer, 8500);
  assert.equal(entry.supplier, 0);
});

test('supplier balance: opening + purchases - returns - credits - paidNow - payments', () => {
  const parties = [{ id: 's1', division: 'meds' }];
  const documents = [
    doc({ id: 'p1', type: 'purchase', partyId: 's1', division: 'meds', date: '2026-01-02', paidNow: 1000, paidAccountId: 'a1', lines: [{ itemId: 'i1', qty3: 1000, unit: 'عبوة', unitPrice: 5000, discountType: 'amount', discountValue: 0 }] }),
    doc({ id: 'pr1', type: 'purchaseReturn', partyId: 's1', division: 'meds', date: '2026-01-03', lines: [{ itemId: 'i1', qty3: 200, unit: 'عبوة', unitPrice: 5000, discountType: 'amount', discountValue: 0 }] }),
    doc({ id: 'pc1', type: 'purchaseCredit', partyId: 's1', division: 'meds', date: '2026-01-04', lines: [{ itemId: 'i1', qty3: 100, unit: 'عبوة', unitPrice: 5000, discountType: 'amount', discountValue: 0 }] }),
  ];
  const payments = [{ id: 'pay1', partyId: 's1', role: 'supplier', direction: 'out', amount: 2000, discount: 0, date: '2026-01-05' }];
  const balances = computePartyBalances({ parties, openingBalances: [], documents, payments });
  const entry = balances.get('s1');
  // 5000 - 1000 - 1000 - 500 - 2000 = 500
  assert.equal(entry.supplier, 500);
});

test('the two sides of one party are never netted', () => {
  const parties = [{ id: 'p1', division: 'feed', isCustomer: true, isSupplier: true }];
  const documents = [
    doc({ id: 's1', type: 'sale', partyId: 'p1', division: 'feed', date: '2026-01-02', lines: [{ itemId: 'i1', qty3: 1000, unit: 'كيلو', unitPrice: 10000, discountType: 'amount', discountValue: 0 }] }),
    doc({ id: 'p2', type: 'purchase', partyId: 'p1', division: 'feed', date: '2026-01-03', lines: [{ itemId: 'i1', qty3: 1000, unit: 'كيلو', unitPrice: 4000, discountType: 'amount', discountValue: 0 }] }),
  ];
  const entry = computePartyBalances({ parties, openingBalances: [], documents, payments: [] }).get('p1');
  assert.equal(entry.customer, 10000);
  assert.equal(entry.supplier, 4000);
});

test('an unallocated payment is party credit, not a settled invoice', () => {
  const documents = [
    doc({ id: 's1', type: 'sale', partyId: 'p1', division: 'feed', date: '2026-01-01', dueDate: '2026-01-01', number: 'FD-S-A-0001', lines: [{ itemId: 'i1', qty3: 1000, unit: 'كيلو', unitPrice: 10000, discountType: 'amount', discountValue: 0 }] }),
    doc({ id: 's2', type: 'sale', partyId: 'p1', division: 'feed', date: '2026-02-01', dueDate: '2026-03-01', number: 'FD-S-A-0002', lines: [{ itemId: 'i1', qty3: 1000, unit: 'كيلو', unitPrice: 5000, discountType: 'amount', discountValue: 0 }] }),
  ];
  const payments = [{ id: 'pay1', partyId: 'p1', role: 'customer', direction: 'in', amount: 10000, discount: 0, date: '2026-02-10' }];
  const aging = computeAging({ partyId: 'p1', role: 'customer', documents, payments, openingBalances: [], asOf: '2026-02-15' });
  // the invoice keeps its own remaining: only money pointed at it settles it
  assert.equal(aging.total, 15000);
  assert.equal(aging.items.length, 2);
  assert.equal(aging.items.find((row) => row.documentId === 's1').remaining, 10000);
  assert.equal(aging.items.find((row) => row.documentId === 's2').remaining, 5000);
  // the money shows once, as the party's unallocated credit
  assert.equal(aging.creditRemaining, 10000);
});

test('one formula: total − paidNow − allocations, and an allocation settles its invoice', () => {
  const documents = [
    doc({ id: 's1', type: 'sale', partyId: 'p1', division: 'feed', date: '2026-01-01', paidNow: 2000, lines: [{ itemId: 'i1', qty3: 1000, unit: 'كيلو', unitPrice: 10000, discountType: 'amount', discountValue: 0 }] }),
    doc({ id: 's2', type: 'sale', partyId: 'p1', division: 'feed', date: '2026-02-01', lines: [{ itemId: 'i1', qty3: 1000, unit: 'كيلو', unitPrice: 5000, discountType: 'amount', discountValue: 0 }] }),
  ];
  const payments = [{ id: 'pay1', partyId: 'p1', role: 'customer', direction: 'in', amount: 3000, discount: 0, date: '2026-02-10', allocations: [{ documentId: 's2', amount: 3000 }] }];
  const first = documentRemaining(documents[0], payments);
  const second = documentRemaining(documents[1], payments);
  assert.equal(first.remaining, 8000);   // 10000 − 2000 paidNow, no allocation
  assert.equal(second.remaining, 2000);  // 5000 − 3000 allocated
  const aging = computeAging({ partyId: 'p1', role: 'customer', documents, payments, openingBalances: [], asOf: '2026-02-15' });
  assert.equal(aging.items.find((row) => row.documentId === 's1').remaining, first.remaining);
  assert.equal(aging.items.find((row) => row.documentId === 's2').remaining, second.remaining);
  assert.equal(aging.creditRemaining, 0);  // every piaster of the voucher is pointed at an invoice
});

test('auto-allocation fills oldest first and never exceeds the amount or an invoice', () => {
  const open = [{ documentId: 'a', remaining: 24000 }, { documentId: 'b', remaining: 10000 }];
  assert.deepEqual(autoAllocate(open, 10000), [{ documentId: 'a', amount: 10000 }]);
  assert.deepEqual(autoAllocate(open, 30000), [{ documentId: 'a', amount: 24000 }, { documentId: 'b', amount: 6000 }]);
  assert.deepEqual(autoAllocate(open, 50000), [{ documentId: 'a', amount: 24000 }, { documentId: 'b', amount: 10000 }]);
  assert.deepEqual(autoAllocate(open, 0), []);
  assert.deepEqual(autoAllocate([{ documentId: 'c', remaining: 0 }], 5000), []);
});

test('auto-allocation starts at the oldest invoice, then its own number, never the record id', () => {
  const open = [
    { documentId: 'zzz-written-last', number: 'FD-S-A-0003', date: '2026-11-01', remaining: 30000 },
    { documentId: 'aaa-written-first', number: 'FD-S-A-0001', date: '2026-11-01', remaining: 10000 },
    { documentId: 'mmm', number: 'FD-S-A-0002', date: '2026-11-01', remaining: 20000 },
  ];
  assert.deepEqual(autoAllocate(open, 25000), [
    { documentId: 'aaa-written-first', amount: 10000 },
    { documentId: 'mmm', amount: 15000 },
  ]);
  // an earlier date wins even when its number is larger
  const mixed = [
    { documentId: 'newer', number: 'FD-S-A-0001', date: '2026-12-01', remaining: 10000 },
    { documentId: 'older', number: 'FD-S-A-0009', date: '2026-11-01', remaining: 10000 },
  ];
  assert.deepEqual(autoAllocate(mixed, 10000), [{ documentId: 'older', amount: 10000 }]);
});

test('a voucher larger than the open invoices settles all of them and the rest stays party credit', () => {
  const documents = [doc({
    id: 's1', type: 'sale', partyId: 'p1', division: 'feed', date: '2026-11-01', number: 'FD-S-A-0001',
    lines: [{ itemId: 'i1', qty3: 1000, unit: 'كيلو', unitPrice: 33049, discountType: 'amount', discountValue: 0 }],
  })];
  const credit = { id: 'pay0', partyId: 'p1', role: 'customer', direction: 'in', amount: 30000, discount: 0, date: '2026-10-01', allocations: [] };
  const voucher = { id: 'pay1', partyId: 'p1', role: 'customer', direction: 'in', amount: 70000, discount: 0, date: '2026-11-10', allocations: [] };
  const before = computeAging({ partyId: 'p1', role: 'customer', documents, payments: [credit], openingBalances: [], asOf: '2026-11-15' });
  assert.equal(before.total, 33049);
  assert.equal(before.creditRemaining, 30000);
  const open = before.items.filter((item) => item.kind === 'document');
  const allocations = autoAllocate(open, 70000);
  assert.deepEqual(allocations, [{ documentId: 's1', amount: 33049 }]);
  const after = computeAging({
    partyId: 'p1', role: 'customer', documents,
    payments: [credit, { ...voucher, allocations }], openingBalances: [], asOf: '2026-11-15',
  });
  assert.equal(after.total, 0);
  assert.equal(after.creditRemaining, 66951); // 30000 old credit + 70000 − 33049
});

test('repair spreads unallocated money onto open invoices oldest first and leaves the balance alone', () => {
  const documents = [
    doc({
      id: 's1', type: 'sale', partyId: 'p1', division: 'feed', date: '2026-11-01', number: 'FD-S-A-0001',
      lines: [{ itemId: 'i1', qty3: 1000, unit: 'كيلو', unitPrice: 10000, discountType: 'amount', discountValue: 0 }],
    }),
    doc({
      id: 's2', type: 'sale', partyId: 'p1', division: 'feed', date: '2026-11-05', number: 'FD-S-A-0002',
      lines: [{ itemId: 'i1', qty3: 1000, unit: 'كيلو', unitPrice: 20000, discountType: 'amount', discountValue: 0 }],
    }),
  ];
  const payments = [{ id: 'pay1', partyId: 'p1', role: 'customer', direction: 'in', amount: 12000, discount: 0, date: '2026-11-10', allocations: [] }];
  const plan = planAllocationRepair({ partyId: 'p1', role: 'customer', documents, payments, openingBalances: [], asOf: '2026-11-15' });
  assert.equal(plan.totalToApply, 12000);
  assert.deepEqual(plan.rows[0].allocations.map((row) => [row.documentId, row.amount]), [['s1', 10000], ['s2', 2000]]);
  assert.equal(plan.openBefore, 30000);
  assert.equal(plan.openAfter, 18000);
  assert.equal(plan.unallocatedBefore, 12000);
  assert.equal(plan.unallocatedAfter, 0);
  const balance = (list) => computePartyBalances({ parties: [{ id: 'p1' }], openingBalances: [], documents, payments: list }).get('p1').customer;
  const applied = [{ ...payments[0], allocations: plan.rows[0].allocations.map((row) => ({ documentId: row.documentId, amount: row.amount })) }];
  assert.equal(balance(applied), balance(payments));
  // nothing to do when every invoice is already settled
  const none = planAllocationRepair({ partyId: 'p1', role: 'customer', documents: [], payments, openingBalances: [], asOf: '2026-11-15' });
  assert.equal(none.rows.length, 0);
  assert.equal(none.totalToApply, 0);
});

test('an opening balance is due from the day it was struck, never from 1970', () => {
  const documents = [];
  const payments = [];
  // written down last month
  const lastMonth = computeAging({
    partyId: 'p1', role: 'customer', documents, payments,
    openingBalances: [{ id: 'o1', partyId: 'p1', role: 'customer', amount: 100000, date: '2026-11-15' }],
    asOf: '2026-12-14',
  });
  assert.equal(lastMonth.total, 100000);
  assert.equal(lastMonth.items[0].daysOverdue, 29);
  assert.equal(lastMonth.buckets.d8_30, 100000);
  // a year back is overdue by a real number of days, not five digits
  const lastYear = computeAging({
    partyId: 'p1', role: 'customer', documents, payments,
    openingBalances: [{ id: 'o1', partyId: 'p1', role: 'customer', amount: 50000, date: '2025-12-01' }],
    asOf: '2026-12-14',
  });
  assert.equal(lastYear.items[0].daysOverdue, 378);
  assert.equal(lastYear.buckets.d61plus, 50000);
  assert.ok(lastYear.maxDaysOverdue < 1000);
  // no date on the row: the day he entered it, not 1970
  const stamped = computeAging({
    partyId: 'p1', role: 'customer', documents, payments,
    openingBalances: [{ id: 'o2', partyId: 'p1', role: 'customer', amount: 20000, createdAt: '2026-12-10T09:00:00Z' }],
    asOf: '2026-12-14',
  });
  assert.equal(stamped.items[0].daysOverdue, 4);
  assert.equal(stamped.buckets.d1_7, 20000);
  // an opening balance entered today is not overdue at all
  const today = computeAging({
    partyId: 'p1', role: 'customer', documents, payments,
    openingBalances: [{ id: 'o3', partyId: 'p1', role: 'customer', amount: 30000, createdAt: '2026-12-14T08:00:00Z' }],
    asOf: '2026-12-14',
  });
  assert.equal(today.items[0].daysOverdue, 0);
  assert.equal(today.buckets.notDue, 30000);
  // and the statement row carries the same date
  const rows = buildStatement({
    partyId: 'p1', role: 'customer', documents, payments: [],
    openingBalances: [{ id: 'o1', partyId: 'p1', role: 'customer', amount: 100000, date: '2026-11-15' }],
  });
  assert.equal(rows[0].date, '2026-11-15');
});

test('aging buckets follow due dates', () => {
  const documents = [doc({ id: 's1', type: 'sale', partyId: 'p1', division: 'feed', date: '2026-01-01', dueDate: '2026-01-01', lines: [{ itemId: 'i1', qty3: 1000, unit: 'k', unitPrice: 10000, discountType: 'amount', discountValue: 0 }] })];
  const aging = computeAging({ partyId: 'p1', role: 'customer', documents, payments: [], openingBalances: [], asOf: '2026-02-20' });
  assert.equal(aging.buckets.d31_60, 10000);
});

test('account balances: inflows, outflows and the transfer invariant', () => {
  const accounts = [
    { id: 'cash', openingBalance: 100000, kind: 'cash' },
    { id: 'bank', openingBalance: 500000, kind: 'bank' },
  ];
  const documents = [
    doc({ id: 's1', type: 'sale', partyId: 'p1', division: 'feed', date: '2026-01-02', paidNow: 20000, paidAccountId: 'cash', lines: [{ itemId: 'i1', qty3: 1000, unit: 'k', unitPrice: 20000, discountType: 'amount', discountValue: 0 }] }),
    doc({ id: 'p1', type: 'purchase', partyId: 's1', division: 'feed', date: '2026-01-03', paidNow: 30000, paidAccountId: 'bank', lines: [{ itemId: 'i1', qty3: 1000, unit: 'k', unitPrice: 30000, discountType: 'amount', discountValue: 0 }] }),
  ];
  const payments = [{ id: 'pay1', partyId: 'p1', role: 'customer', direction: 'in', amount: 5000, discount: 0, date: '2026-01-04', accountId: 'cash' }];
  const expenses = [{ id: 'e1', scope: 'feed', amount: 4000, date: '2026-01-05', accountId: 'cash' }];
  const transfers = [{ id: 't1', fromAccountId: 'cash', toAccountId: 'bank', amount: 10000, date: '2026-01-06' }];
  const before = computeAccountBalances({ accounts, documents, payments, expenses, transfers: [] });
  const after = computeAccountBalances({ accounts, documents, payments, expenses, transfers });
  assert.equal(after.accounts.get('cash').balance, 100000 + 20000 + 5000 - 4000 - 10000);
  assert.equal(after.accounts.get('bank').balance, 500000 - 30000 + 10000);
  assert.equal(after.treasuryTotal, before.treasuryTotal);
});

test('statement rows keep a running balance', () => {
  const documents = [
    doc({ id: 's1', type: 'sale', partyId: 'p1', division: 'feed', date: '2026-01-02', number: 'FD-S-A-0001', paidNow: 2000, lines: [{ itemId: 'i1', qty3: 1000, unit: 'k', unitPrice: 10000, discountType: 'amount', discountValue: 0 }] }),
  ];
  const rows = buildStatement({ partyId: 'p1', role: 'customer', documents, payments: [], openingBalances: [] });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].balanceAfter, 10000);
  assert.equal(rows[1].balanceAfter, 8000);
});
