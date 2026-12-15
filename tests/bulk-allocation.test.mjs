// Bulk allocation across every party — the one button for a book whose vouchers were
// imported with no allocations. The contract the owner approved:
//   * it previews first and writes nothing until he presses «توزيع»;
//   * it never changes a party's balance, only which invoice the money is pointed at;
//   * running it twice cannot allocate the same money again.
//
// The plan function is pure, so "preview writes nothing" is provable by checking that the
// inputs it was handed are untouched afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';
import { planBulkAllocationRepair, computePartyBalances, computeAging } from '../js/domain/ledger.js';

function sale(id, partyId, date, qty3, unitPrice, division = 'chicks') {
  return {
    id, type: 'sale', division, partyId, date, dueDate: date,
    createdAt: `${date}T00:00:00.000Z`, number: id, status: 'posted', paidNow: 0,
    invoiceDiscount: { type: 'amount', value: 0 },
    lines: [{ itemId: 'i1', qty3, unitPrice, unit: 'كتكوت', discountType: 'amount', discountValue: 0 }],
  };
}

function collection(id, partyId, role, direction, date, amount) {
  return {
    id, division: 'chicks', partyId, role, direction, amount, discount: 0,
    method: 'cash', date, allocations: [],
  };
}

const parties = [
  { id: 'c1', name: 'عميل أ', division: 'chicks', isCustomer: true, isSupplier: false },
  { id: 'c2', name: 'عميل ب', division: 'chicks', isCustomer: true, isSupplier: false },
  { id: 's1', name: 'مورد أ', division: 'chicks', isCustomer: false, isSupplier: true },
];

const documents = [
  sale('inv1', 'c1', '2026-10-01', 10000, 1000),   // 100.00, overdue
  sale('inv2', 'c1', '2026-12-10', 5000, 1000),    // 50.00, not yet due
  sale('inv3', 'c2', '2026-11-01', 4000, 1000),    // 40.00, overdue
  { // a purchase for the supplier side
    id: 'pur1', type: 'purchase', division: 'chicks', partyId: 's1', date: '2026-11-05', dueDate: '2026-11-05',
    createdAt: '2026-11-05T00:00:00.000Z', number: 'pur1', status: 'posted', paidNow: 0,
    invoiceDiscount: { type: 'amount', value: 0 },
    lines: [{ itemId: 'i1', qty3: 30000, unitPrice: 500, unit: 'كتكوت', discountType: 'amount', discountValue: 0 }],
  },
];

const payments = [
  collection('pay1', 'c1', 'customer', 'in', '2026-12-01', 12000),  // 120.00
  collection('pay2', 'c2', 'customer', 'in', '2026-12-05', 10000),  // 10.00
  collection('pay3', 's1', 'supplier', 'out', '2026-12-06', 5000),  // 50.00
];

const openingBalances = [];
const asOf = '2026-12-15';

function plan(overrides = {}) {
  return planBulkAllocationRepair({
    parties, documents, payments, openingBalances, asOf, ...overrides,
  });
}

function apply(rows, base = payments) {
  return base.map((payment) => {
    const row = rows.find((entry) => entry.paymentId === payment.id);
    if (!row) return payment;
    return {
      ...payment,
      allocations: [...(payment.allocations || []), ...row.allocations.map((allocation) => ({
        documentId: allocation.documentId, amount: allocation.amount,
      }))],
    };
  });
}

test('the plan covers every party and both roles in one pass', () => {
  const result = plan();
  assert.equal(result.paymentCount, 3, 'three vouchers have money to spread');
  assert.equal(result.byParty.length, 3, 'two customers and one supplier');
  // pay1 120.00 settles inv1 100.00 + 20.00 of inv2; pay2 10.00 settles 40.00 of inv3;
  // pay3 50.00 settles 50.00 of the 150.00 purchase
  assert.equal(result.totalToApply, 12000 + 4000 + 5000);
  assert.equal(result.openAfter, 34000 - 21000, 'the open total drops by exactly what was applied');
});

test('previewing writes nothing — the inputs come back untouched', () => {
  const before = JSON.stringify({ payments, documents, parties });
  const result = plan();
  assert.ok(result.rows.length > 0, 'there is something to preview');
  assert.equal(JSON.stringify({ payments, documents, parties }), before, 'no record was modified by planning');
});

test('applying it leaves every party balance exactly where it was', () => {
  const balancesBefore = computePartyBalances({ parties, documents, payments, openingBalances });
  const allocated = apply(plan().rows);
  const balancesAfter = computePartyBalances({ parties, documents, payments: allocated, openingBalances });
  for (const party of parties) {
    const role = party.isCustomer ? 'customer' : 'supplier';
    assert.equal(balancesAfter.get(party.id)[role], balancesBefore.get(party.id)[role], `${party.name} balance unchanged`);
  }
});

test('applying it settles the invoices and clears the overdue', () => {
  const allocated = apply(plan().rows);
  const c1 = computeAging({ partyId: 'c1', role: 'customer', documents, payments: allocated, openingBalances, asOf });
  // inv1 is fully settled; inv2 (50.00) keeps 30.00 open and is past its due date by 5 days
  assert.equal(c1.overdueTotal, 3000, 'only the 30.00 still open is overdue');
  assert.equal(c1.creditRemaining, 0, 'the whole 120.00 was needed');

  const c2 = computeAging({ partyId: 'c2', role: 'customer', documents, payments: allocated, openingBalances, asOf });
  assert.equal(c2.overdueTotal, 0, 'the 40.00 overdue is settled by the 10.00 plus nothing else open');
  assert.equal(c2.creditRemaining, 6000, 'the rest of that collection stays a party credit');
});

test('a second pass finds nothing to do and cannot double-allocate', () => {
  const first = apply(plan().rows);
  const secondPlan = planBulkAllocationRepair({ parties, documents, payments: first, openingBalances, asOf });
  assert.equal(secondPlan.paymentCount, 0, 'no voucher still holds free money');
  assert.equal(secondPlan.totalToApply, 0);

  const second = apply(secondPlan.rows, first);
  for (const payment of second) {
    const pointed = (payment.allocations || []).reduce((sum, row) => sum + row.amount, 0);
    assert.ok(pointed <= payment.amount, `${payment.id} never allocates more than it collected`);
  }
  const inv1 = second.find((payment) => payment.id === 'pay1').allocations
    .filter((row) => row.documentId === 'inv1')
    .reduce((sum, row) => sum + row.amount, 0);
  assert.equal(inv1, 10000, 'inv1 is settled once, not twice');
});

test('a book with nothing to spread reports an empty plan', () => {
  const allocated = apply(plan().rows);
  const again = planBulkAllocationRepair({ parties, documents, payments: allocated, openingBalances, asOf });
  assert.equal(again.rows.length, 0);
  assert.equal(again.byParty.length, 0);
  assert.equal(again.invoiceCount, 0);
});

test('the cheque setting decides whether a pending cheque is spread', () => {
  // A customer with one big open invoice and one pending cheque, nothing else.
  const chequeParties = [{ id: 'c9', name: 'عميل شيك', division: 'chicks', isCustomer: true, isSupplier: false }];
  const chequeDocuments = [sale('inv9', 'c9', '2026-11-20', 50000, 1000)];   // 500.00 open
  const chequePayments = [{
    id: 'pay9', division: 'chicks', partyId: 'c9', role: 'customer', direction: 'in',
    amount: 30000, discount: 0, method: 'cheque', date: '2026-12-01', allocations: [],
    cheque: { number: '9', bankName: 'بنك', dueDate: '2027-01-01', status: 'pending', statusDate: null, clearedAccountId: null },
  }];
  const receipt = planBulkAllocationRepair({
    parties: chequeParties, documents: chequeDocuments, payments: chequePayments, openingBalances, asOf,
  }, { chequeBalanceAt: 'receipt' });
  const clearing = planBulkAllocationRepair({
    parties: chequeParties, documents: chequeDocuments, payments: chequePayments, openingBalances, asOf,
  }, { chequeBalanceAt: 'clearing' });

  assert.ok(receipt.rows.some((row) => row.paymentId === 'pay9'), 'counted at receipt, so it settles the invoice');
  assert.equal(receipt.totalToApply, 30000);
  assert.ok(!clearing.rows.some((row) => row.paymentId === 'pay9'), 'not counted until cleared, so nothing to spread');
  assert.equal(clearing.totalToApply, 0);
});

// --- applying a plan: one atomic commit -------------------------------------

import { applyBulkAllocations, planFingerprint, bulkCardState } from '../js/domain/bulk-apply.js';

const simplePlan = {
  rows: [
    { paymentId: 'p1', existing: [], allocations: [{ documentId: 'd1', amount: 100 }], applied: 100 },
    { paymentId: 'p2', existing: [{ documentId: 'd0', amount: 50 }], allocations: [{ documentId: 'd2', amount: 200 }], applied: 200 },
  ],
  paymentCount: 2,
  invoiceCount: 2,
  totalToApply: 300,
  openBefore: 1000,
  unallocatedBefore: 300,
};

test('a clean commit applies the whole plan once', async () => {
  let seen = null;
  const result = await applyBulkAllocations({ plan: simplePlan, commit: async (plan) => { seen = plan; return 300; } });
  assert.equal(result.ok, true);
  assert.equal(result.applied, 300);
  assert.equal(result.written, 2);
  assert.equal(seen.rows.length, 2, 'the commit is handed the plan it must re-check');
});

test('a commit that throws leaves nothing applied and says so', async () => {
  const result = await applyBulkAllocations({
    plan: simplePlan,
    commit: async () => { throw new Error('quota exceeded'); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.applied, 0);
  assert.equal(result.written, 0, 'no partial count is reported, because nothing was written');
  assert.match(result.error, /quota/);
});

test('an empty plan commits nothing at all', async () => {
  let called = false;
  const result = await applyBulkAllocations({ plan: { rows: [] }, commit: async () => { called = true; return 0; } });
  assert.equal(result.ok, true);
  assert.equal(called, false, 'the commit is never entered for an empty plan');
});

test('a stale preview is detectable before anything is written', () => {
  const previewed = planFingerprint(simplePlan);
  assert.notEqual(previewed, planFingerprint({ ...simplePlan, totalToApply: 250 }));
  assert.notEqual(previewed, planFingerprint({ ...simplePlan, openBefore: 900 }));
  // Which voucher pays which invoice is part of the fingerprint, not just the totals.
  const moved = { ...simplePlan, rows: [simplePlan.rows[0], { ...simplePlan.rows[1], allocations: [{ documentId: 'd3', amount: 200 }] }] };
  assert.notEqual(previewed, planFingerprint(moved), 'a different invoice for the same money is a different plan');
  assert.equal(planFingerprint({ ...simplePlan }), previewed, 'an unchanged book matches');
});

test('every plan row carries the revision it was built from and the allocations already there', () => {
  const withRev = payments.map((payment) => ({ ...payment, rev: 7 }));
  const planned = planBulkAllocationRepair({ parties, documents, payments: withRev, openingBalances, asOf });
  assert.ok(planned.rows.length > 0);
  assert.ok(planned.rows.every((row) => row.rev === 7), 'the revision is on the row');
  assert.ok(planned.rows.every((row) => Array.isArray(row.existing)), 'the existing allocations are on the row');
});

test('the fingerprint compares revisions and existing allocations, not just totals', () => {
  const one = {
    rows: [{
      paymentId: 'p1', rev: 4, applied: 100,
      existing: [{ documentId: 'd0', amount: 50 }],
      allocations: [{ documentId: 'd1', amount: 100 }],
    }],
    paymentCount: 1, invoiceCount: 1, totalToApply: 100, openBefore: 500, unallocatedBefore: 200,
  };
  const print = planFingerprint(one);

  const revised = { ...one, rows: [{ ...one.rows[0], rev: 5 }] };
  assert.notEqual(print, planFingerprint(revised), 'a revision-only change is a different plan');

  const sameMoneyOtherInvoice = { ...one, rows: [{ ...one.rows[0], existing: [{ documentId: 'd9', amount: 50 }] }] };
  assert.notEqual(print, planFingerprint(sameMoneyOtherInvoice), 'the same money on another invoice is a different plan');

  const sameMoneySplit = {
    ...one,
    rows: [{ ...one.rows[0], existing: [{ documentId: 'd0', amount: 20 }, { documentId: 'd9', amount: 30 }] }],
  };
  assert.notEqual(print, planFingerprint(sameMoneySplit), 'the same total spread differently is a different plan');

  const reordered = {
    ...one,
    rows: [{ ...one.rows[0], existing: [{ amount: 50, documentId: 'd0' }] }],
  };
  assert.equal(print, planFingerprint(reordered), 'the same allocations in another key order are the same plan');

  assert.equal(print, planFingerprint(structuredClone(one)), 'an unchanged book matches');
});

test('the card never tells a user without permission that everything is linked', () => {
  assert.equal(bulkCardState({ permitted: true, paymentCount: 5 }), 'ready');
  assert.equal(bulkCardState({ permitted: true, paymentCount: 0 }), 'none');
  assert.equal(bulkCardState({ permitted: false, paymentCount: 0 }), 'denied', 'no permission is not the same as nothing to do');
  assert.equal(bulkCardState({ permitted: false, paymentCount: 5 }), 'denied');
});
