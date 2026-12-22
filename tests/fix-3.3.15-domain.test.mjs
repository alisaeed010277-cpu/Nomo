// 3.3.15 domain fixes (accounting group): regression tests for the verified
// external-audit items 1.2, 1.4-1.10 and performance items 3.2-3.4.
// Item 1.1 (compensation cost policy) is deliberately untouched.

import test from 'node:test';
import assert from 'node:assert/strict';
import { replayStock, stockShortages, expiryReport, lastPurchasePrice } from '../js/domain/stock.js';
import {
  computeAging, computePartyBalances, computeAccountBalances, documentRemaining,
  allocationsByDocument, planAllocationRepair, bucketFor,
} from '../js/domain/ledger.js';
import { applyChequeAction } from '../js/domain/cheques.js';
import { todayFigures } from '../js/domain/treasury.js';
import { computeProfit } from '../js/domain/profit.js';
import {
  salesAndPurchasesReport, chequesReport, partySummaryReport, slowMovingReport,
  stockValuationReport, itemProfitabilityReport, nearExpiryReport,
  treasuryMovementReport, monthlyNetSales,
} from '../js/domain/reports.js';

const feedItem = { id: 'feed1', division: 'feed', name: 'علف بادي', baseUnit: 'شيكارة', altUnits: [], tracksStock: true, defaultCost: 0, attrs: {} };
const medItem = { id: 'med1', division: 'meds', name: 'دواء', baseUnit: 'عبوة', altUnits: [], tracksStock: true, defaultCost: 0, attrs: { packSize: 100, packUnit: 'مل' } };
const chickItem = { id: 'chick1', division: 'chicks', name: 'كتكوت', baseUnit: 'كتكوت', altUnits: [], tracksStock: true, defaultCost: 0, attrs: {} };

function doc(overrides) {
  return {
    id: overrides.id,
    type: overrides.type,
    division: overrides.division || 'feed',
    date: overrides.date,
    createdAt: overrides.createdAt || `${overrides.date}T00:00:00.000Z`,
    number: overrides.number || overrides.id,
    status: 'posted',
    partyId: 'p1',
    lines: overrides.lines || [],
    paidNow: 0,
    invoiceDiscount: { type: 'amount', value: 0 },
    ...overrides,
  };
}

function line(itemId, qty3, unitPrice, extra = {}) {
  return { itemId, qty3, unit: extra.unit || 'شيكارة', unitPrice, discountType: 'amount', discountValue: 0, ...extra };
}

const accounts = [
  { id: 'cash', name: 'الخزنة', kind: 'cash', division: 'shared', openingBalance: 0 },
  { id: 'bank', name: 'البنك', kind: 'bank', division: 'shared', openingBalance: 0 },
];

/* --------------------------------------------------------------- 1.2 */

test('1.2 sale return with sourceLineIndex null keeps the original sale cost', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', date: '2026-01-01', lines: [line('feed1', 10000, 5000)] }),
    doc({ id: 's1', type: 'sale', date: '2026-01-02', lines: [line('feed1', 2000, 8000)] }),
    doc({ id: 'p2', type: 'purchase', date: '2026-01-03', lines: [line('feed1', 10000, 9000)] }),
    doc({
      id: 'r1', type: 'saleReturn', date: '2026-01-04', sourceDocumentId: 's1',
      lines: [line('feed1', 2000, 8000, { sourceLineIndex: null })],
    }),
  ];
  const result = replayStock({ documents, items: [feedItem] });
  // Original cost 2 x 50.00, not the current average (~72.22 x 2).
  assert.equal(result.docCosts.get('r1').totalCost, 10000);
});

test('1.2 sale return with sourceLineIndex null returns to the original expiry bucket', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', division: 'meds', date: '2026-01-01', lines: [line('med1', 10000, 9000, { unit: 'عبوة', expiry: '2027-06-30' })] }),
    doc({ id: 's1', type: 'sale', division: 'meds', date: '2026-01-02', lines: [line('med1', 4000, 12000, { unit: 'عبوة' })] }),
    doc({
      id: 'r1', type: 'saleReturn', division: 'meds', date: '2026-01-03', sourceDocumentId: 's1',
      lines: [line('med1', 4000, 12000, { unit: 'عبوة', sourceLineIndex: null })],
    }),
  ];
  const result = replayStock({ documents, items: [medItem] });
  assert.equal(result.expiry.get('med1').dated.get('2027-06-30'), 10000);
  assert.equal(result.expiry.get('med1').undated, 0);
});

test('1.2 purchase return with sourceLineIndex null keeps the original purchase cost', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', date: '2026-01-01', lines: [line('feed1', 10000, 5000)] }),
    doc({ id: 'p2', type: 'purchase', date: '2026-01-02', lines: [line('feed1', 10000, 9000)] }),
    doc({
      id: 'pr1', type: 'purchaseReturn', date: '2026-01-03', sourceDocumentId: 'p1',
      lines: [line('feed1', 2000, 5000, { sourceLineIndex: null })],
    }),
  ];
  const result = replayStock({ documents, items: [feedItem] });
  // Source cost 2 x 50.00, not the 70.00 average.
  assert.equal(result.docCosts.get('pr1').totalCost, 10000);
});

/* --------------------------------------------------------------- 1.4 */

test('1.4 sales report row: subtotal - discount = total with a legacy line discount', () => {
  const documents = [
    doc({
      id: 's1', type: 'sale', date: '2026-01-05',
      invoiceDiscount: { type: 'amount', value: 5000 },
      lines: [line('feed1', 10000, 10000, { discountType: 'amount', discountValue: 10000 })],
    }),
  ];
  const report = salesAndPurchasesReport({ documents, type: 'sale', division: 'feed', parties: [] });
  const row = report.rows[0];
  assert.equal(row.subtotal, 100000);
  assert.equal(row.discount, 15000);
  assert.equal(row.total, 85000);
  assert.equal(row.subtotal - row.discount, row.total);
  assert.equal(report.totals.subtotal - report.totals.discount, report.totals.total);
});

/* --------------------------------------------------------------- 1.5 */

test('1.5 cheques report money total excludes bounced and cancelled, rows still print', () => {
  const cheque = (id, status, amount) => ({
    id, division: 'feed', partyId: 'p1', role: 'customer', direction: 'in',
    amount, discount: 0, method: 'cheque', date: '2026-01-10',
    cheque: { number: id, bankName: 'بنك', dueDate: '2026-02-10', status, statusDate: null, clearedAccountId: null },
  });
  const payments = [
    cheque('c1', 'pending', 10000),
    cheque('c2', 'cleared', 20000),
    cheque('c3', 'bounced', 30000),
    cheque('c4', 'cancelled', 40000),
  ];
  const report = chequesReport({ payments, parties: [], division: 'consolidated' });
  assert.equal(report.rows.length, 4);
  assert.equal(report.totals.amount, 30000);
});

/* --------------------------------------------------------------- 1.6 */

function chequePayment(chequeOverrides = {}, overrides = {}) {
  return {
    id: 'pay1', division: 'feed', partyId: 'c1', role: 'customer', direction: 'in',
    amount: 100000, discount: 0, accountId: null, method: 'cheque', date: '2026-01-10',
    cheque: {
      number: '123', bankName: 'بنك مصر', dueDate: '2026-02-10',
      status: 'pending', statusDate: null, clearedAccountId: null,
      ...chequeOverrides,
    },
    ...overrides,
  };
}

test('1.6 bouncing a cleared cheque keeps clearedDate/clearedAccountId and wasCleared', () => {
  const cleared = chequePayment({ status: 'cleared', statusDate: '2026-01-20', clearedAccountId: 'bank' });
  const result = applyChequeAction(cleared, { action: 'bounce', date: '2026-02-01' });
  assert.equal(result.ok, true);
  assert.equal(result.patch.cheque.status, 'bounced');
  assert.equal(result.patch.cheque.statusDate, '2026-02-01');
  assert.equal(result.patch.cheque.clearedAccountId, 'bank');
  // Legacy cleared rows have no clearedDate: it is recovered from statusDate.
  assert.equal(result.patch.cheque.clearedDate, '2026-01-20');
  assert.equal(result.patch.cheque.wasCleared, true);
});

test('1.6 bouncing a cleared cheque without a date is refused; clearing records clearedDate', () => {
  const cleared = chequePayment({ status: 'cleared', statusDate: '2026-01-20', clearedDate: '2026-01-20', clearedAccountId: 'bank' });
  const refused = applyChequeAction(cleared, { action: 'bounce' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'validation.dateRequired');

  const pending = chequePayment();
  const clearResult = applyChequeAction(pending, { action: 'clear', date: '2026-01-20', accountId: 'bank' });
  assert.equal(clearResult.patch.cheque.clearedDate, '2026-01-20');

  // Bouncing a never-cleared cheque still needs no date and clears the fields.
  const bouncePending = applyChequeAction(pending, { action: 'bounce' });
  assert.equal(bouncePending.ok, true);
  assert.equal(bouncePending.patch.cheque.wasCleared, false);
  assert.equal(bouncePending.patch.cheque.clearedAccountId, null);
});

test('1.6 account statement shows arrival and reversal for a bounced-after-clearing cheque', () => {
  const bounced = chequePayment({
    status: 'bounced', statusDate: '2026-02-01', clearedDate: '2026-01-20',
    clearedAccountId: 'bank', wasCleared: true,
  });
  const balances = computeAccountBalances({ accounts, documents: [], payments: [bounced], transfers: [], expenses: [] });
  const bank = balances.accounts.get('bank');
  assert.equal(bank.movements.length, 2);
  assert.deepEqual(bank.movements.map((row) => [row.date, row.amount]), [
    ['2026-01-20', 100000],
    ['2026-02-01', -100000],
  ]);
  assert.equal(bank.movements[1].bounced, true);
  assert.equal(bank.balance, 0);
  assert.equal(bank.inflows, 100000);
  assert.equal(bank.outflows, -100000);

  // A February-only treasury report opens with the January arrival carried in.
  const report = treasuryMovementReport({
    accounts, accountBalances: balances.accounts,
    range: { from: '2026-02-01', to: '2026-02-28' }, division: 'consolidated',
  });
  assert.equal(report.meta.opening, 100000);
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].amount, -100000);
  assert.equal(report.meta.closing, 0);
});

test('1.6 issued cheque bounced after clearing reverses the other way; never-cleared bounce moves nothing', () => {
  const issued = chequePayment(
    { status: 'bounced', statusDate: '2026-02-01', clearedDate: '2026-01-20', clearedAccountId: 'bank', wasCleared: true },
    { direction: 'out', role: 'supplier', amount: 50000 },
  );
  const balances = computeAccountBalances({ accounts, documents: [], payments: [issued], transfers: [], expenses: [] });
  assert.deepEqual(balances.accounts.get('bank').movements.map((row) => row.amount), [-50000, 50000]);
  assert.equal(balances.accounts.get('bank').balance, 0);

  const neverCleared = chequePayment({ status: 'bounced', statusDate: '2026-02-01', wasCleared: false });
  const empty = computeAccountBalances({ accounts, documents: [], payments: [neverCleared], transfers: [], expenses: [] });
  assert.equal(empty.accounts.get('bank').movements.length, 0);
  assert.equal(empty.treasuryTotal, 0);
});

test('1.6 legacy bounced-after-clearing row without clearedDate still nets to zero visibly', () => {
  const legacy = chequePayment({
    status: 'bounced', statusDate: '2026-02-01', clearedAccountId: 'bank', wasCleared: true,
  });
  const balances = computeAccountBalances({ accounts, documents: [], payments: [legacy], transfers: [], expenses: [] });
  const bank = balances.accounts.get('bank');
  assert.equal(bank.movements.length, 2);
  assert.equal(bank.balance, 0);
});

test('1.6 day figures still show the bounce-day reversal', () => {
  const bounced = chequePayment({
    status: 'bounced', statusDate: '2026-02-01', clearedDate: '2026-01-20',
    clearedAccountId: 'bank', wasCleared: true,
  });
  const figures = todayFigures({ documents: [], payments: [bounced], asOf: '2026-02-01' });
  assert.equal(figures.chequesClearedIn, -100000);
  assert.equal(figures.collected, -100000);
});

/* --------------------------------------------------------------- 1.7 + 3.3 */

test('1.7 stockShortages breaks a same-millisecond tie by id, like the replay', () => {
  const at = '2026-01-10T10:00:00.000Z';
  const purchase = doc({ id: 'b-purchase', type: 'purchase', date: '2026-01-10', createdAt: at, lines: [line('feed1', 10000, 5000)] });
  const candidate = doc({ id: 'a-sale', type: 'sale', date: '2026-01-10', createdAt: at, lines: [line('feed1', 10000, 8000)] });
  // Replay order puts a-sale before b-purchase: the sale is uncovered.
  const shortages = stockShortages({ documents: [purchase], items: [feedItem], candidate });
  assert.equal(shortages.length, 1);
  assert.equal(shortages[0].availableQty3, 0);

  const earlyPurchase = doc({ id: 'a-purchase', type: 'purchase', date: '2026-01-10', createdAt: at, lines: [line('feed1', 10000, 5000)] });
  const lateCandidate = doc({ id: 'b-sale', type: 'sale', date: '2026-01-10', createdAt: at, lines: [line('feed1', 10000, 8000)] });
  assert.equal(stockShortages({ documents: [earlyPurchase], items: [feedItem], candidate: lateCandidate }).length, 0);
});

test('3.3 stockShortages checks every line of a multi-item candidate', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', date: '2026-01-01', lines: [line('feed1', 10000, 5000), line('chick1', 5000, 1000, { unit: 'كتكوت' })] }),
  ];
  const candidate = doc({
    id: 's1', type: 'sale', date: '2026-01-05',
    lines: [line('feed1', 10000, 8000), line('chick1', 9000, 2000, { unit: 'كتكوت' })],
  });
  const shortages = stockShortages({ documents, items: [feedItem, chickItem], candidate });
  assert.equal(shortages.length, 1);
  assert.equal(shortages[0].itemId, 'chick1');
  assert.equal(shortages[0].availableQty3, 5000);
});

/* --------------------------------------------------------------- 1.8 */

test('1.8 aging ignores a discount on a refund voucher, like the party balance', () => {
  const documents = [doc({ id: 's1', type: 'sale', date: '2026-01-01', lines: [line('feed1', 10000, 10000)] })];
  const payments = [{
    id: 'pay1', partyId: 'p1', role: 'customer', direction: 'out', amount: 20000,
    discount: 5000, method: 'cash', accountId: 'cash', date: '2026-01-05', allocations: [],
  }];
  const parties = [{ id: 'p1', division: 'feed', name: 'عميل', isCustomer: true }];
  const balance = computePartyBalances({ parties, openingBalances: [], documents, payments }).get('p1').customer;
  assert.equal(balance, 120000);
  const aging = computeAging({ partyId: 'p1', role: 'customer', documents, payments, openingBalances: [], asOf: '2026-01-31' });
  assert.equal(aging.total - aging.creditRemaining, balance);
});

test('1.8 aging still counts a settlement discount on the credit side', () => {
  const documents = [doc({ id: 's1', type: 'sale', date: '2026-01-01', lines: [line('feed1', 10000, 10000)] })];
  const payments = [{
    id: 'pay1', partyId: 'p1', role: 'customer', direction: 'in', amount: 90000,
    discount: 10000, method: 'cash', accountId: 'cash', date: '2026-01-05', allocations: [],
  }];
  const aging = computeAging({ partyId: 'p1', role: 'customer', documents, payments, openingBalances: [], asOf: '2026-01-31' });
  assert.equal(aging.total - aging.creditRemaining, 0);
});

test('1.8 a future opening balance stays out of a historical aging reading', () => {
  const openingBalances = [{ id: 'o1', partyId: 'p1', role: 'customer', amount: 50000, date: '2026-02-01' }];
  const before = computeAging({ partyId: 'p1', role: 'customer', documents: [], payments: [], openingBalances, asOf: '2026-01-15' });
  assert.equal(before.total, 0);
  const after = computeAging({ partyId: 'p1', role: 'customer', documents: [], payments: [], openingBalances, asOf: '2026-02-15' });
  assert.equal(after.total, 50000);

  const negative = [{ id: 'o2', partyId: 'p1', role: 'customer', amount: -50000, date: '2026-02-01' }];
  const creditBefore = computeAging({ partyId: 'p1', role: 'customer', documents: [], payments: [], openingBalances: negative, asOf: '2026-01-15' });
  assert.equal(creditBefore.creditRemaining, 0);
});

test('1.8 a corrupt dueDate does not land in the 61+ bucket', () => {
  const documents = [doc({ id: 's1', type: 'sale', date: '2026-01-01', dueDate: 'not-a-date', lines: [line('feed1', 10000, 10000)] })];
  const aging = computeAging({ partyId: 'p1', role: 'customer', documents, payments: [], openingBalances: [], asOf: '2026-01-31' });
  assert.equal(aging.buckets.d61plus, 0);
  assert.equal(aging.buckets.d8_30, 100000);
  assert.equal(aging.items[0].daysOverdue, 30);
  assert.equal(bucketFor(Number.NaN), 'notDue');
});

/* --------------------------------------------------------------- 1.9 */

test('1.9 paidNow by cheque never enters the account statement', () => {
  const byCheque = doc({
    id: 's1', type: 'sale', date: '2026-01-05', paidNow: 50000,
    paidMethod: 'cheque', paidAccountId: 'bank', lines: [line('feed1', 10000, 10000)],
  });
  const balances = computeAccountBalances({ accounts, documents: [byCheque], payments: [], transfers: [], expenses: [] });
  assert.equal(balances.accounts.get('bank').balance, 0);
  assert.equal(balances.accounts.get('bank').movements.length, 0);

  const byCash = { ...byCheque, id: 's2', paidMethod: 'cash' };
  const cashBalances = computeAccountBalances({ accounts, documents: [byCash], payments: [], transfers: [], expenses: [] });
  assert.equal(cashBalances.accounts.get('bank').balance, 50000);

  const noMethod = { ...byCheque, id: 's3', paidMethod: undefined };
  const legacyBalances = computeAccountBalances({ accounts, documents: [noMethod], payments: [], transfers: [], expenses: [] });
  assert.equal(legacyBalances.accounts.get('bank').balance, 50000);
});

/* --------------------------------------------------------------- 1.10 */

test('1.10 party summary: compensation/purchase-credit paidNow is not cash out', () => {
  const parties = [{ id: 'p1', division: 'feed', name: 'عميل', isCustomer: true, isSupplier: true }];
  const range = { from: '2026-01-01', to: '2026-01-31' };
  const customerDocs = [
    doc({ id: 's1', type: 'sale', date: '2026-01-02', lines: [line('feed1', 10000, 10000)] }),
    doc({ id: 'c1', type: 'compensation', date: '2026-01-03', paidNow: 30000, lines: [line('feed1', 3000, 10000)] }),
  ];
  const customer = partySummaryReport({
    parties, documents: customerDocs, payments: [], openingBalances: [], range, division: 'feed', role: 'customer',
  });
  assert.equal(customer.rows[0].collections, 0);
  assert.equal(customer.rows[0].ending, 70000);

  const supplierDocs = [
    doc({ id: 'p1d', type: 'purchase', date: '2026-01-02', lines: [line('feed1', 10000, 10000)] }),
    doc({ id: 'pc1', type: 'purchaseCredit', date: '2026-01-03', paidNow: 30000, lines: [line('feed1', 3000, 10000)] }),
  ];
  const supplier = partySummaryReport({
    parties, documents: supplierDocs, payments: [], openingBalances: [], range, division: 'feed', role: 'supplier',
  });
  assert.equal(supplier.rows[0].paid, 0);
  assert.equal(supplier.rows[0].ending, 70000);

  // A real return refund still counts as cash handed back.
  const returnDocs = [
    doc({ id: 's1', type: 'sale', date: '2026-01-02', lines: [line('feed1', 10000, 10000)] }),
    doc({ id: 'r1', type: 'saleReturn', date: '2026-01-03', paidNow: 20000, lines: [line('feed1', 2000, 10000)] }),
  ];
  const withReturn = partySummaryReport({
    parties, documents: returnDocs, payments: [], openingBalances: [], range, division: 'feed', role: 'customer',
  });
  assert.equal(withReturn.rows[0].collections, -20000);
  assert.equal(withReturn.rows[0].ending, 100000);
});

test('1.10 expiry report names carry the pack size', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', division: 'meds', date: '2026-01-01', lines: [line('med1', 10000, 9000, { unit: 'عبوة', expiry: '2026-02-01' })] }),
    doc({ id: 'p2', type: 'purchase', division: 'meds', date: '2026-01-01', lines: [line('med1', 5000, 9000, { unit: 'عبوة' })] }),
  ];
  const { expiry } = replayStock({ documents, items: [medItem] });
  const report = expiryReport({ items: [medItem], expiry, asOf: '2026-01-15', thresholds: [30, 60, 90] });
  assert.equal(report.near[0].name, 'دواء 100 مل');
  assert.equal(report.undated[0].name, 'دواء 100 مل');
});

test('1.10 slow-moving: draft sales and non-tracked items excluded, never-sold days is null', () => {
  const serviceItem = { id: 'svc1', division: 'feed', name: 'خدمة', baseUnit: 'مرة', altUnits: [], tracksStock: false, defaultCost: 0, attrs: {} };
  const items = [feedItem, medItem, chickItem, serviceItem];
  const itemState = new Map([
    ['feed1', { qty3: 10000, valuePiasters: 50000 }],
    ['med1', { qty3: 5000, valuePiasters: 10000 }],
    ['chick1', { qty3: 20000, valuePiasters: 30000 }],
    ['svc1', { qty3: 5000, valuePiasters: 1000 }],
  ]);
  const documents = [
    // A draft sale two days ago must not make the medicine look recently sold.
    doc({ id: 'd1', type: 'sale', division: 'meds', date: '2026-01-28', status: 'draft', lines: [line('med1', 1000, 12000, { unit: 'عبوة' })] }),
    doc({ id: 's1', type: 'sale', division: 'chicks', date: '2025-11-01', lines: [line('chick1', 1000, 2000, { unit: 'كتكوت' })] }),
  ];
  const report = slowMovingReport({ items, documents, itemState, division: 'consolidated', asOf: '2026-01-30', days: 60 });
  assert.equal(report.rows.some((row) => row.itemId === 'svc1'), false);
  const med = report.rows.find((row) => row.itemId === 'med1');
  assert.equal(med.lastSale, null);
  assert.equal(med.days, null);
  const feed = report.rows.find((row) => row.itemId === 'feed1');
  assert.equal(feed.days, null);
  const chick = report.rows.find((row) => row.itemId === 'chick1');
  assert.equal(chick.days, 90);
  // Never-sold rows sort first (most idle).
  assert.equal(report.rows[report.rows.length - 1].itemId, 'chick1');
  // Mixed units: no quantity total; money total still sums.
  assert.equal(report.totals.qty3, null);
  assert.equal(report.totals.value, 90000);
});

test('1.10 quantity totals: mixed units null, single unit sums', () => {
  const itemState = new Map([
    ['feed1', { qty3: 10000, valuePiasters: 50000, costMilli: 5000000 }],
    ['chick1', { qty3: 20000, valuePiasters: 30000, costMilli: 1500000 }],
  ]);
  const mixed = stockValuationReport({ items: [feedItem, chickItem], itemState, division: 'consolidated', includeCost: true });
  assert.equal(mixed.totals.qty3, null);
  assert.equal(mixed.totals.value, 80000);
  const single = stockValuationReport({ items: [feedItem, chickItem], itemState, division: 'feed', includeCost: true });
  assert.equal(single.totals.qty3, 10000);

  // Item profitability: a zero-quantity row of another unit does not null the total.
  const documents = [
    doc({ id: 's1', type: 'sale', date: '2026-01-05', lines: [line('feed1', 4000, 8000)] }),
  ];
  const profitability = itemProfitabilityReport({
    items: [feedItem, chickItem], documents, docCosts: new Map(),
    range: { from: '2026-01-01', to: '2026-01-31' }, division: 'consolidated',
  });
  assert.equal(profitability.totals.qty3, 4000);
  const bothSold = itemProfitabilityReport({
    items: [feedItem, chickItem],
    documents: [...documents, doc({ id: 's2', type: 'sale', division: 'chicks', date: '2026-01-06', lines: [line('chick1', 3000, 2000, { unit: 'كتكوت' })] })],
    docCosts: new Map(), range: { from: '2026-01-01', to: '2026-01-31' }, division: 'consolidated',
  });
  assert.equal(bothSold.totals.qty3, null);

  // Near-expiry with two different base units.
  const boxItem = { ...medItem, id: 'med2', name: 'دواء آخر', baseUnit: 'علبة', attrs: {} };
  const expiryDocs = [
    doc({ id: 'p1', type: 'purchase', division: 'meds', date: '2026-01-01', lines: [line('med1', 10000, 9000, { unit: 'عبوة', expiry: '2026-02-01' })] }),
    doc({ id: 'p2', type: 'purchase', division: 'meds', date: '2026-01-01', lines: [line('med2', 5000, 9000, { unit: 'علبة', expiry: '2026-02-01' })] }),
  ];
  const { expiry } = replayStock({ documents: expiryDocs, items: [medItem, boxItem] });
  const near = nearExpiryReport({ items: [medItem, boxItem], expiry, asOf: '2026-01-15', division: 'consolidated' });
  assert.equal(near.rows.length, 2);
  assert.equal(near.totals.qty3, null);
});

test('1.10 lastPurchasePrice ignores draft and deleted purchases', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', date: '2026-01-01', lines: [line('feed1', 10000, 5000)] }),
    doc({ id: 'p2', type: 'purchase', date: '2026-01-05', status: 'draft', lines: [line('feed1', 10000, 9000)] }),
    doc({ id: 'p3', type: 'purchase', date: '2026-01-06', deletedAt: '2026-01-07T00:00:00.000Z', lines: [line('feed1', 10000, 9500)] }),
  ];
  const result = lastPurchasePrice(documents, 'feed1', 'شيكارة');
  assert.equal(result.unitPrice, 5000);
  assert.equal(result.date, '2026-01-01');
});

test('1.10 planAllocationRepair spreads same-day vouchers in creation order', () => {
  const documents = [doc({ id: 's1', type: 'sale', date: '2026-01-01', lines: [line('feed1', 10000, 10000)] })];
  const payment = (id, createdAt, amount) => ({
    id, partyId: 'p1', role: 'customer', direction: 'in', amount, discount: 0,
    method: 'cash', accountId: 'cash', date: '2026-01-10', createdAt, allocations: [], rev: 1,
  });
  const payments = [
    payment('pay-late', '2026-01-10T10:00:00.000Z', 60000),
    payment('pay-early', '2026-01-10T09:00:00.000Z', 60000),
  ];
  const plan = planAllocationRepair({ partyId: 'p1', role: 'customer', documents, payments, openingBalances: [], asOf: '2026-01-31' });
  assert.deepEqual(plan.rows.map((row) => row.paymentId), ['pay-early', 'pay-late']);
  assert.equal(plan.rows[0].applied, 60000);
  assert.equal(plan.rows[1].applied, 40000);
});

/* --------------------------------------------------------------- 3.2 */

test('3.2 monthlyNetSales matches computeProfit month by month in one pass', () => {
  const documents = [
    doc({ id: 's1', type: 'sale', date: '2026-01-05', lines: [line('feed1', 10000, 10000, { discountType: 'amount', discountValue: 10000 })] }),
    doc({ id: 's2', type: 'sale', division: 'meds', date: '2026-02-03', invoiceDiscount: { type: 'amount', value: 5000 }, lines: [line('med1', 10000, 10000, { unit: 'عبوة' })] }),
    doc({ id: 'r1', type: 'saleReturn', date: '2026-02-10', lines: [line('feed1', 2000, 10000)] }),
    doc({ id: 'c1', type: 'compensation', date: '2026-03-02', lines: [line('feed1', 1000, 10000)] }),
    doc({ id: 's3', type: 'sale', division: 'chicks', date: '2026-03-04', lines: [line('chick1', 50000, 2000, { unit: 'كتكوت' })] }),
  ];
  for (const division of ['consolidated', 'feed', 'meds', 'chicks']) {
    const points = monthlyNetSales({ documents, expenses: [], docCosts: new Map(), division, months: 3, asOf: '2026-03-15' });
    assert.deepEqual(points.map((point) => point.key), ['2026-01', '2026-02', '2026-03']);
    for (const point of points) {
      const [year, month] = point.key.split('-').map(Number);
      const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
      const range = { from: `${point.key}-01`, to: `${point.key}-${String(lastDay).padStart(2, '0')}` };
      const profit = computeProfit({ documents, docCosts: new Map(), expenses: [], range });
      const expected = division === 'consolidated' ? profit.netSalesTotal : profit.divisions[division].netSales;
      assert.equal(point.value, expected, `${division} ${point.key}`);
    }
  }
  assert.deepEqual(monthlyNetSales({ documents, division: 'feed', months: 0, asOf: '2026-03-15' }), []);
});

/* --------------------------------------------------------------- 3.4 */

test('3.4 documentRemaining accepts a ready allocatedMap', () => {
  const document = doc({ id: 's1', type: 'sale', date: '2026-01-01', paidNow: 10000, lines: [line('feed1', 10000, 10000)] });
  const payments = [{
    id: 'pay1', partyId: 'p1', role: 'customer', direction: 'in', amount: 30000, discount: 0,
    method: 'cash', accountId: 'cash', date: '2026-01-05',
    allocations: [{ documentId: 's1', amount: 30000 }],
  }];
  const allocatedMap = allocationsByDocument(payments);
  assert.equal(documentRemaining(document, payments).remaining, 60000);
  // With the map supplied the payments array is not rescanned.
  assert.equal(documentRemaining(document, [], { allocatedMap }).remaining, 60000);
  assert.equal(documentRemaining(document, []).remaining, 90000);
});
