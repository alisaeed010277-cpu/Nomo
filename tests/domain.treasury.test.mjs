// Treasury: today's collections and payments, account totals, and the transfer rule.

import test from 'node:test';
import assert from 'node:assert/strict';
import { todayFigures, accountTotals, cashTotal, documentPaidNowFlows } from '../js/domain/treasury.js';
import { computeAccountBalances } from '../js/domain/ledger.js';

const accounts = [
  { id: 'cash', name: 'الخزنة (نقدي)', kind: 'cash', division: 'shared', openingBalance: 0, active: true },
  { id: 'bank', name: 'بنك مصر', kind: 'bank', division: 'shared', openingBalance: 0, active: true },
  { id: 'post', name: 'حساب بريد', kind: 'postal', division: 'shared', openingBalance: 0, active: true },
];

function payment(overrides = {}) {
  return {
    id: 'p1',
    division: 'feed',
    partyId: 'c1',
    role: 'customer',
    direction: 'in',
    amount: 100000,
    discount: 0,
    accountId: 'cash',
    method: 'cash',
    date: '2026-01-10',
    ...overrides,
  };
}

function sale(overrides = {}) {
  return {
    id: 's1',
    type: 'sale',
    division: 'feed',
    partyId: 'c1',
    date: '2026-01-10',
    createdAt: '2026-01-10T00:00:00.000Z',
    number: 's1',
    status: 'posted',
    paidNow: 0,
    paidAccountId: null,
    paidMethod: 'cash',
    invoiceDiscount: { type: 'amount', value: 0 },
    lines: [{ itemId: 'i1', qty3: 100000, unitPrice: 1000, unit: 'شيكارة', index: 0 }],
    ...overrides,
  };
}

test("today's collections count cash, bank and postal receipts dated today", () => {
  const payments = [
    payment({ id: 'a', amount: 50000, method: 'cash' }),
    payment({ id: 'b', amount: 70000, method: 'transfer', accountId: 'bank' }),
    payment({ id: 'c', amount: 30000, method: 'postal', accountId: 'post' }),
    payment({ id: 'd', amount: 90000, date: '2026-01-09' }),
  ];
  const figures = todayFigures({ documents: [], payments, asOf: '2026-01-10' });
  assert.equal(figures.collected, 150000);
  assert.equal(figures.paid, 0);
});

test('a pending cheque is not cash today, but a cheque cleared today is', () => {
  const pending = payment({
    id: 'ch1',
    amount: 200000,
    accountId: null,
    method: 'cheque',
    cheque: { number: '1', bankName: 'بنك مصر', dueDate: '2026-02-10', status: 'pending', statusDate: null, clearedAccountId: null },
  });
  const first = todayFigures({ documents: [], payments: [pending], asOf: '2026-01-10' });
  assert.equal(first.collected, 0);
  assert.equal(first.chequesReceivedToday, 200000);

  const cleared = { ...pending, cheque: { ...pending.cheque, status: 'cleared', statusDate: '2026-01-12', clearedAccountId: 'bank' } };
  const second = todayFigures({ documents: [], payments: [cleared], asOf: '2026-01-12' });
  assert.equal(second.collected, 200000);
  assert.equal(second.chequesClearedIn, 200000);
});

test("'مدفوع الآن' on a sale counts as a collection on the invoice date", () => {
  const documents = [sale({ paidNow: 40000, paidAccountId: 'cash' })];
  const figures = todayFigures({ documents, payments: [], asOf: '2026-01-10' });
  assert.equal(figures.collected, 40000);
  assert.equal(documentPaidNowFlows(documents[0]), 40000);
});

test('a purchase paid now counts as a payment, and a sale return refund the same', () => {
  const documents = [
    sale({ id: 'p1', type: 'purchase', paidNow: 60000, paidAccountId: 'bank', paidMethod: 'transfer' }),
    sale({ id: 'r1', type: 'saleReturn', paidNow: 20000, paidAccountId: 'cash' }),
  ];
  const figures = todayFigures({ documents, payments: [], asOf: '2026-01-10' });
  assert.equal(figures.paid, 80000);
  assert.equal(figures.collected, 0);
});

test('the net of the day is collections minus payments', () => {
  const payments = [payment({ id: 'a', amount: 100000 }), payment({ id: 'b', direction: 'out', role: 'supplier', partyId: 's1', amount: 40000 })];
  const figures = todayFigures({ documents: [], payments, asOf: '2026-01-10' });
  assert.equal(figures.collected, 100000);
  assert.equal(figures.paid, 40000);
  assert.equal(figures.net, 60000);
});

test('account totals add the three kinds and the cash total only counts cash', () => {
  const balances = computeAccountBalances({
    accounts,
    documents: [sale({ paidNow: 100000, paidAccountId: 'cash' })],
    payments: [payment({ amount: 50000, method: 'transfer', accountId: 'bank' })],
    transfers: [{ id: 't1', fromAccountId: 'bank', toAccountId: 'cash', amount: 20000, date: '2026-01-11' }],
    expenses: [],
  });
  const totals = accountTotals(balances, accounts);
  assert.equal(totals.rows.length, 3);
  assert.equal(totals.total, 150000);
  assert.equal(cashTotal(balances, accounts), 100000 + 20000);
});

test('a transfer moves money between accounts and never changes the total', () => {
  const before = computeAccountBalances({ accounts, documents: [], payments: [payment({ amount: 100000 })], transfers: [], expenses: [] });
  const after = computeAccountBalances({
    accounts,
    documents: [],
    payments: [payment({ amount: 100000 })],
    transfers: [{ id: 't1', fromAccountId: 'cash', toAccountId: 'bank', amount: 30000, date: '2026-01-11' }],
    expenses: [],
  });
  assert.equal(before.treasuryTotal, after.treasuryTotal);
  assert.equal(after.accounts.get('cash').balance, 70000);
  assert.equal(after.accounts.get('bank').balance, 30000);
});
