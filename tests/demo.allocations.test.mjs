// The demo book must not contradict itself.
//
// Seeded payments were saved with `allocations: []`, so aging counted every invoice as
// unpaid while the party balance (which nets the payments) was right. On the demo — the
// thing the owner shows a client — that read as «مديونيات العملاء 253,843» with
// «متأخر 1,754,419» underneath it, and parties who owed nothing listed as overdue.
//
// allocateDemoPayments points the seeded vouchers at the invoices they settle, using the
// same plan the «توزيع المبالغ غير الموزعة» button uses.

import test from 'node:test';
import assert from 'node:assert/strict';
import { allocateDemoPayments } from '../js/demo.js';
import { computeAging, computePartyBalances } from '../js/domain/ledger.js';

const items = [{ id: 'i1', division: 'chicks', name: 'كتكوت', baseUnit: 'كتكوت', tracksStock: true, defaultCost: 1500, altUnits: [] }];

function doc(id, type, date, qty3, unitPrice) {
  return {
    id,
    type,
    division: 'chicks',
    partyId: 'p1',
    date,
    dueDate: date,
    createdAt: `${date}T00:00:00.000Z`,
    number: id,
    status: 'posted',
    paidNow: 0,
    invoiceDiscount: { type: 'amount', value: 0 },
    lines: [{ itemId: 'i1', qty3, unitPrice, unit: 'كتكوت', discountType: 'amount', discountValue: 0 }],
  };
}

const parties = [
  { id: 'p1', name: 'عميل اختبار', division: 'chicks', isCustomer: true, isSupplier: false },
  { id: 'p2', name: 'مورد اختبار', division: 'chicks', isCustomer: false, isSupplier: true },
];

// 100.00 due long ago, 50.00 due today; one cash collection of 120.00 with no allocations,
// and a cheque still pending, which must not be spread.
const documents = [
  doc('s1', 'sale', '2026-10-01', 10000, 1000),
  doc('s2', 'sale', '2026-12-15', 5000, 1000),
];
const payments = [
  {
    id: 'pay1', division: 'chicks', partyId: 'p1', role: 'customer', direction: 'in',
    amount: 12000, discount: 0, method: 'cash', date: '2026-12-01', allocations: [],
  },
  {
    id: 'pay2', division: 'chicks', partyId: 'p1', role: 'customer', direction: 'in',
    amount: 30000, discount: 0, method: 'cheque', date: '2026-12-10', allocations: [],
    cheque: { number: '1', bankName: 'بنك', dueDate: '2027-01-10', status: 'pending', statusDate: null, clearedAccountId: null },
  },
];

function apply(updates) {
  return payments.map((payment) => {
    const update = updates.find((row) => row.paymentId === payment.id);
    return update ? { ...payment, allocations: [...(payment.allocations || []), ...update.allocations] } : payment;
  });
}

test('seeded vouchers get pointed at the invoices they settle', () => {
  const updates = allocateDemoPayments({ documents, payments, openingBalances: [], parties, asOf: '2026-12-15' });
  const cash = updates.find((row) => row.paymentId === 'pay1');
  assert.ok(cash, 'the cash collection is spread');
  const total = cash.allocations.reduce((sum, row) => sum + row.amount, 0);
  assert.equal(total, 12000, 'the whole collection is used');
  assert.equal(cash.allocations[0].documentId, 's1', 'oldest invoice first');
  assert.equal(cash.allocations[0].amount, 10000, 'the old invoice is settled in full');
});

test('a pending cheque is spread on «عند الاستلام» and left alone on «عند التحصيل»', () => {
  const receipt = allocateDemoPayments({ documents, payments, openingBalances: [], parties, asOf: '2026-12-15' });
  assert.ok(receipt.some((row) => row.paymentId === 'pay2'), 'counted at receipt, so it settles invoices');

  const clearing = allocateDemoPayments({
    documents, payments, openingBalances: [], parties, asOf: '2026-12-15',
    chequeOptions: { chequeBalanceAt: 'clearing' },
  });
  assert.ok(!clearing.some((row) => row.paymentId === 'pay2'), 'not counted until cleared, so nothing to spread');
});

test('after allocation the aging no longer exceeds what the party owes', () => {
  const before = computeAging({ partyId: 'p1', role: 'customer', documents, payments, openingBalances: [], asOf: '2026-12-15' });
  assert.equal(before.total, 15000, 'both invoices read open before allocation');

  const allocated = apply(allocateDemoPayments({ documents, payments, openingBalances: [], parties, asOf: '2026-12-15' }));
  const after = computeAging({ partyId: 'p1', role: 'customer', documents, payments: allocated, openingBalances: [], asOf: '2026-12-15' });
  const balances = computePartyBalances({ parties, documents, payments: allocated, openingBalances: [] });
  const balance = Math.max(0, balances.get('p1').customer);

  assert.equal(after.overdueTotal, 0, 'nothing is left overdue');
  assert.ok(after.overdueTotal <= balance, 'overdue can never exceed the party balance');
  assert.equal(Math.max(0, after.total - after.creditRemaining), balance, 'the open items and the balance agree');
});

test('nothing is allocated twice and no voucher is over-allocated', () => {
  const updates = allocateDemoPayments({ documents, payments, openingBalances: [], parties, asOf: '2026-12-15' });
  const allocated = apply(updates);
  for (const payment of allocated) {
    const pointed = (payment.allocations || []).reduce((sum, row) => sum + row.amount, 0);
    assert.ok(pointed <= payment.amount, `${payment.id} never allocates more than it collected`);
  }
  const perInvoice = {};
  for (const payment of allocated) {
    for (const row of payment.allocations || []) {
      perInvoice[row.documentId] = (perInvoice[row.documentId] || 0) + row.amount;
    }
  }
  assert.ok(perInvoice.s1 <= 10000, 'invoice s1 is not over-paid');
  assert.ok(perInvoice.s2 <= 5000, 'invoice s2 is not over-paid');
});

test('running it again changes nothing', () => {
  const first = apply(allocateDemoPayments({ documents, payments, openingBalances: [], parties, asOf: '2026-12-15' }));
  const again = allocateDemoPayments({ documents, payments: first, openingBalances: [], parties, asOf: '2026-12-15' });
  assert.deepEqual(again, [], 'a second pass finds no free money left');
});
