// Cheques: the state machine, the party-balance setting, the treasury effect and alerts.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyChequeAction, chequeCountsForParty, paymentAccountEffect, isChequePayment,
  chequeAlerts, chequeUrgentCount,
} from '../js/domain/cheques.js';
import { computePartyBalances, computeAccountBalances, buildStatement, computeAging, documentRemaining } from '../js/domain/ledger.js';

function chequePayment(overrides = {}) {
  return {
    id: 'pay1',
    division: 'feed',
    partyId: 'c1',
    role: 'customer',
    direction: 'in',
    amount: 100000,
    discount: 0,
    accountId: null,
    method: 'cheque',
    date: '2026-01-10',
    cheque: {
      number: '123',
      bankName: 'بنك مصر',
      dueDate: '2026-02-10',
      status: 'pending',
      statusDate: null,
      clearedAccountId: null,
    },
    ...overrides,
  };
}

const accounts = [
  { id: 'cash', name: 'الخزنة', kind: 'cash', division: 'shared', openingBalance: 0 },
  { id: 'bank', name: 'بنك مصر', kind: 'bank', division: 'shared', openingBalance: 0 },
];

test('a cheque payment is recognised and a cash payment is not', () => {
  assert.equal(isChequePayment(chequePayment()), true);
  assert.equal(isChequePayment({ id: 'p', method: 'cash', accountId: 'cash', amount: 1 }), false);
});

test('the state machine allows only the documented transitions', () => {
  const pending = chequePayment();
  assert.equal(applyChequeAction(pending, { action: 'clear', date: '2026-01-20', accountId: 'bank' }).ok, true);
  assert.equal(applyChequeAction(pending, { action: 'clear', date: '2026-01-20' }).ok, false);
  assert.equal(applyChequeAction(pending, { action: 'bounce', date: '2026-01-20' }).patch.cheque.status, 'bounced');
  assert.equal(applyChequeAction(pending, { action: 'cancel', date: '2026-01-20' }).patch.cheque.status, 'cancelled');

  const cleared = chequePayment({ cheque: { ...pending.cheque, status: 'cleared', statusDate: '2026-01-20', clearedAccountId: 'bank' } });
  // a collected cheque bounces in one step: no detour through pending
  const directBounce = applyChequeAction(cleared, { action: 'bounce', date: '2026-02-01' });
  assert.equal(directBounce.ok, true);
  assert.equal(directBounce.patch.cheque.status, 'bounced');
  assert.equal(directBounce.patch.cheque.clearedAccountId, 'bank', '3.3.15: clearing account kept so the bank statement shows entry + reversal');
  assert.equal(directBounce.patch.cheque.wasCleared, true);
  assert.equal(directBounce.patch.cheque.statusDate, '2026-02-01');
  // and once it bounced the same paper is never collected again
  const bounced = chequePayment({ cheque: directBounce.patch.cheque });
  assert.equal(applyChequeAction(bounced, { action: 'clear', date: '2026-02-02', accountId: 'bank' }).ok, false);
  assert.equal(applyChequeAction(bounced, { action: 'undo' }).ok, false);
  assert.equal(applyChequeAction(bounced, { action: 'undo' }).error, 'cheque.bouncedFinal');
  assert.equal(applyChequeAction(bounced, { action: 'bounce' }).ok, false);
  const undone = applyChequeAction(cleared, { action: 'undo' });
  assert.equal(undone.ok, true);
  assert.equal(undone.patch.cheque.status, 'pending');
  assert.equal(undone.patch.cheque.statusDate, null);
  assert.equal(undone.patch.cheque.clearedAccountId, null);
  assert.equal(applyChequeAction(cleared, { action: 'unknown' }).ok, false);
});

test('clearing writes the status date and the account, and only clearing moves treasury money', () => {
  const pending = chequePayment();
  assert.equal(paymentAccountEffect(pending), null);
  const cleared = chequePayment({ cheque: { ...pending.cheque, status: 'cleared', statusDate: '2026-01-20', clearedAccountId: 'bank' } });
  assert.deepEqual(paymentAccountEffect(cleared), { accountId: 'bank', date: '2026-01-20', amount: 100000 });
  const bounced = chequePayment({ cheque: { ...pending.cheque, status: 'bounced', statusDate: '2026-01-20' } });
  assert.equal(paymentAccountEffect(bounced), null);
});

test('party balance: receipt mode counts a pending cheque, clearing mode does not', () => {
  const payments = [chequePayment()];
  assert.equal(chequeCountsForParty(payments[0], 'receipt'), true);
  assert.equal(chequeCountsForParty(payments[0], 'clearing'), false);
  const documents = [{ id: 's1', type: 'sale', division: 'feed', partyId: 'c1', date: '2026-01-01', createdAt: '2026-01-01T00:00:00.000Z', status: 'posted', paidNow: 0, invoiceDiscount: { type: 'amount', value: 0 }, lines: [{ itemId: 'i1', qty3: 200000, unitPrice: 1000, unit: 'شيكارة', index: 0 }] }];
  const dataset = { parties: [{ id: 'c1', division: 'feed', name: 'عميل', isCustomer: true }], openingBalances: [], documents, payments };
  const receipt = computePartyBalances(dataset, { chequeBalanceAt: 'receipt' });
  const clearing = computePartyBalances(dataset, { chequeBalanceAt: 'clearing' });
  assert.equal(receipt.get('c1').customer, 200000 - 100000);
  assert.equal(clearing.get('c1').customer, 200000);

  const cleared = [{ ...chequePayment(), cheque: { ...payments[0].cheque, status: 'cleared', statusDate: '2026-01-20', clearedAccountId: 'bank' } }];
  const clearedDataset = { ...dataset, payments: cleared };
  assert.equal(computePartyBalances(clearedDataset, { chequeBalanceAt: 'receipt' }).get('c1').customer, 100000);
  assert.equal(computePartyBalances(clearedDataset, { chequeBalanceAt: 'clearing' }).get('c1').customer, 100000);
});

test('bouncing a collected cheque reverses the collection in one write: treasury, party and invoice agree', () => {
  const document = { id: 's1', type: 'sale', division: 'feed', partyId: 'c1', date: '2026-01-01', createdAt: '2026-01-01T00:00:00.000Z', status: 'posted', paidNow: 0, invoiceDiscount: { type: 'amount', value: 0 }, lines: [{ itemId: 'i1', qty3: 200000, unitPrice: 1000, unit: 'شيكارة', index: 0 }] };
  const parties = [{ id: 'c1', division: 'feed', name: 'عميل', isCustomer: true }];
  const allocate = (payment) => ({ ...payment, allocations: [{ documentId: 's1', amount: 100000 }] });
  const pending = allocate(chequePayment());
  const cleared = allocate(chequePayment({ cheque: { ...pending.cheque, status: 'cleared', statusDate: '2026-01-20', clearedAccountId: 'bank' } }));
  const bouncePatch = applyChequeAction(cleared, { action: 'bounce', date: '2026-02-01' });
  assert.equal(bouncePatch.ok, true);
  const bounced = allocate({ ...cleared, cheque: bouncePatch.patch.cheque });

  const view = (payment) => {
    const dataset = { parties, openingBalances: [], documents: [document], payments: [payment] };
    return {
      treasury: computeAccountBalances({ accounts, documents: [document], payments: [payment], transfers: [], expenses: [] }).accounts.get('bank').balance,
      party: computePartyBalances(dataset, { chequeBalanceAt: 'receipt' }).get('c1').customer,
      remaining: documentRemaining(document, [payment], { chequeBalanceAt: 'receipt' }).remaining,
    };
  };

  // the invoice is 2,000.00 and the cheque settles 1,000.00 of it
  assert.deepEqual(view(pending), { treasury: 0, party: 100000, remaining: 100000 });
  assert.deepEqual(view(cleared), { treasury: 100000, party: 100000, remaining: 100000 });
  // the bounce takes the money out of the treasury and puts the debt back, and the invoice reopens
  assert.deepEqual(view(bounced), { treasury: 0, party: 200000, remaining: 200000 });
  // nothing half-way exists: the bounced record moves no money at all
  assert.equal(paymentAccountEffect(bounced), null);
  assert.equal(chequeCountsForParty(bounced, 'receipt'), false);
  assert.equal(chequeCountsForParty(bounced, 'clearing'), false);
});

test('a bounced or cancelled cheque brings the debt back in both modes', () => {
  const documents = [{ id: 's1', type: 'sale', division: 'feed', partyId: 'c1', date: '2026-01-01', createdAt: '2026-01-01T00:00:00.000Z', status: 'posted', paidNow: 0, invoiceDiscount: { type: 'amount', value: 0 }, lines: [{ itemId: 'i1', qty3: 200000, unitPrice: 1000, unit: 'شيكارة', index: 0 }] }];
  for (const status of ['bounced', 'cancelled']) {
    const payments = [{ ...chequePayment(), cheque: { ...chequePayment().cheque, status, statusDate: '2026-01-20' } }];
    const dataset = { parties: [{ id: 'c1', division: 'feed', name: 'عميل', isCustomer: true }], openingBalances: [], documents, payments };
    assert.equal(computePartyBalances(dataset, { chequeBalanceAt: 'receipt' }).get('c1').customer, 200000);
    assert.equal(computePartyBalances(dataset, { chequeBalanceAt: 'clearing' }).get('c1').customer, 200000);
  }
});

test('account balances take the cheque on its clearing date and never before', () => {
  const pending = chequePayment();
  const first = computeAccountBalances({ accounts, documents: [], payments: [pending], transfers: [], expenses: [] });
  assert.equal(first.accounts.get('bank').balance, 0);
  const cleared = chequePayment({ cheque: { ...pending.cheque, status: 'cleared', statusDate: '2026-01-20', clearedAccountId: 'bank' } });
  const second = computeAccountBalances({ accounts, documents: [], payments: [cleared], transfers: [], expenses: [] });
  assert.equal(second.accounts.get('bank').balance, 100000);
  assert.equal(second.accounts.get('bank').movements[0].date, '2026-01-20');
  assert.equal(second.accounts.get('bank').movements[0].kind, 'chequeIn');
  assert.equal(second.treasuryTotal, 100000);
});

test('a cheque appears on the statement and a void cheque moves nothing', () => {
  const cleared = chequePayment({ cheque: { ...chequePayment().cheque, status: 'cleared', statusDate: '2026-01-20', clearedAccountId: 'bank' } });
  const rows = buildStatement({ partyId: 'c1', role: 'customer', documents: [], payments: [cleared], openingBalances: [] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].credit, 100000);
  assert.equal(rows[0].balanceAfter, -100000);
  const bounced = chequePayment({ cheque: { ...chequePayment().cheque, status: 'bounced', statusDate: '2026-01-20' } });
  const voidRows = buildStatement({ partyId: 'c1', role: 'customer', documents: [], payments: [bounced], openingBalances: [] });
  assert.equal(voidRows.length, 1);
  assert.equal(voidRows[0].balanceAfter, 0);
  assert.equal(voidRows[0].kind, 'chequeVoid');
});

test('aging ignores a cheque the chosen mode does not count', () => {
  const documents = [{ id: 's1', type: 'sale', division: 'feed', partyId: 'c1', date: '2026-01-01', dueDate: '2026-01-05', createdAt: '2026-01-01T00:00:00.000Z', status: 'posted', paidNow: 0, invoiceDiscount: { type: 'amount', value: 0 }, lines: [{ itemId: 'i1', qty3: 200000, unitPrice: 1000, unit: 'شيكارة', index: 0 }] }];
  const payments = [chequePayment()];
  const base = { partyId: 'c1', role: 'customer', documents, payments, openingBalances: [], asOf: '2026-02-01' };
  // the invoice's own remaining does not depend on the cheque mode: the cheque is credit
  assert.equal(computeAging(base, { chequeBalanceAt: 'receipt' }).total, 200000);
  assert.equal(computeAging(base, { chequeBalanceAt: 'clearing' }).total, 200000);
  // and the cheque shows once, as the party's credit, only in the mode that counts it
  assert.equal(computeAging(base, { chequeBalanceAt: 'receipt' }).creditRemaining, 100000);
  assert.equal(computeAging(base, { chequeBalanceAt: 'clearing' }).creditRemaining, 0);
});

test('cheque alerts separate received from issued and count the urgent ones', () => {
  const payments = [
    chequePayment({ cheque: { ...chequePayment().cheque, dueDate: '2026-01-15' } }),
    chequePayment({ id: 'pay2', direction: 'out', role: 'supplier', partyId: 's1', cheque: { ...chequePayment().cheque, dueDate: '2026-01-05' } }),
    chequePayment({ id: 'pay3', cheque: { ...chequePayment().cheque, dueDate: '2026-04-01' } }),
    chequePayment({ id: 'pay4', cheque: { ...chequePayment().cheque, status: 'cleared', statusDate: '2026-01-05', clearedAccountId: 'bank' } }),
  ];
  const alerts = chequeAlerts(payments, '2026-01-10');
  assert.equal(alerts.received.overdue.length, 0);
  assert.equal(alerts.received.dueSoon.length, 1);
  assert.equal(alerts.issued.overdue.length, 1);
  assert.equal(alerts.issued.dueSoon.length, 0);
  assert.equal(chequeUrgentCount(payments, '2026-01-10'), 2);
});
