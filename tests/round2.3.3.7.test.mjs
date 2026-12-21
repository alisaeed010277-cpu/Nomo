// Round-2 (3.3.7) regressions: unlinked sale-return costing, aging net of
// returns, net purchases, and the negative-treasury projection.

import test from 'node:test';
import assert from 'node:assert/strict';
import { replayStock, negativeStockAfter } from '../js/domain/stock.js';
import { computeProfit } from '../js/domain/profit.js';
import { computeAging, computePartyBalances } from '../js/domain/ledger.js';
import { todaySummaryReport } from '../js/domain/reports.js';
import { projectedBalance } from '../js/domain/treasury.js';
import { APP_VERSION } from '../js/config/version.js';

const item = {
  id: 'feed1', division: 'feed', name: 'علف', baseUnit: 'شيكارة',
  altUnits: [{ name: 'طن', factor: 20 }], tracksStock: true, defaultCost: 1025,
  defaultSalePrice: 1375, attrs: { bagsPerTon: 20 },
};

function doc(id, type, date, qty3, unitPrice, extra = {}) {
  return {
    id, type, division: 'feed', partyId: 'p1', date,
    createdAt: `${date}T00:00:00.000Z`, number: id, status: 'posted',
    paidNow: 0, invoiceDiscount: { type: 'amount', value: 0 },
    lines: [{ itemId: 'feed1', qty3, unit: 'شيكارة', unitPrice, discountType: 'amount', discountValue: 0 }],
    ...extra,
  };
}

// The live round-1 scenario in piasters: buy 100 @10.25, sell 18 @13.75,
// unlinked sale return 2 @13.75. Correct COGS = 18*1025 - 2*1025 = 16400,
// inventory = 84 * 1025 = 86100. The old code valued the return at its sale
// price, giving COGS 15700 and inventory 86800 (margin 700 invented).
test('unlinked sale return re-enters stock at cost, not at sale price', () => {
  const documents = [
    doc('p1', 'purchase', '2026-12-01', 100000, 1025),
    doc('s1', 'sale', '2026-12-02', 18000, 1375),
    doc('sr1', 'saleReturn', '2026-12-03', 2000, 1375),
  ];
  const stock = replayStock({ documents, items: [item] });
  const state = stock.itemState.get('feed1');
  assert.equal(state.qty3, 84000);
  assert.equal(state.valuePiasters, 86100);
  assert.equal(stock.docCosts.get('sr1').totalCost, 2050);
  const profit = computeProfit({
    documents, docCosts: stock.docCosts, expenses: [],
    range: { from: '2026-12-01', to: '2026-12-31' },
  });
  assert.equal(profit.divisions.feed.netSales, 22000);
  assert.equal(profit.divisions.feed.cogs, 16400);
  assert.equal(profit.divisions.feed.grossProfit, 5600);
});

test('unlinked sale return after a price change uses current average cost', () => {
  const documents = [
    doc('p1', 'purchase', '2026-12-01', 10000, 1000),
    doc('p2', 'purchase', '2026-12-02', 10000, 2000),
    doc('s1', 'sale', '2026-12-03', 10000, 3000),
    doc('sr1', 'saleReturn', '2026-12-04', 5000, 3000),
  ];
  const stock = replayStock({ documents, items: [item] });
  // average cost 1500: return of 5 re-enters at 7500, stock 15 valued 22500
  assert.equal(stock.docCosts.get('sr1').totalCost, 7500);
  assert.equal(stock.itemState.get('feed1').valuePiasters, 22500);
});

test('purchase return leaves stock at average cost and nets the purchases figure', () => {
  const documents = [
    doc('p1', 'purchase', '2026-12-01', 40000, 735),
    doc('pr1', 'purchaseReturn', '2026-12-02', 5000, 735),
  ];
  const stock = replayStock({ documents, items: [item] });
  assert.equal(stock.itemState.get('feed1').qty3, 35000);
  assert.equal(stock.itemState.get('feed1').valuePiasters, 25725);
  const profit = computeProfit({
    documents, docCosts: stock.docCosts, expenses: [],
    range: { from: '2026-12-01', to: '2026-12-31' },
  });
  assert.equal(profit.divisions.feed.purchases, 40000 * 735 / 1000 - 5000 * 735 / 1000);
});

test('aging nets a sale return against the oldest open invoice', () => {
  const documents = [
    doc('s1', 'sale', '2026-12-01', 10000, 1375, { paidNow: 0 }),
    doc('s2', 'sale', '2026-12-02', 8000, 1375, { paidNow: 0 }),
    doc('sr1', 'saleReturn', '2026-12-03', 2000, 1375, { paidNow: 1000 }),
  ];
  const aging = computeAging({
    partyId: 'p1', role: 'customer', documents, payments: [], openingBalances: [], asOf: '2026-12-20',
  });
  // open 13750 + 11000 = 24750, return credit 2750 - 1000 refunded = 1750
  assert.equal(aging.total, 23000);
  const balances = computePartyBalances({
    parties: [{ id: 'p1' }], openingBalances: [], documents, payments: [],
  });
  assert.equal(aging.total - aging.creditRemaining, balances.get('p1').customer);
});

test('aging nets a purchase return and carries excess return as credit', () => {
  const documents = [
    doc('p1', 'purchase', '2026-12-01', 10000, 735, { paidNow: 7000 }),
    doc('pr1', 'purchaseReturn', '2026-12-02', 5000, 735, { paidNow: 1500 }),
  ];
  const aging = computeAging({
    partyId: 'p1', role: 'supplier', documents, payments: [], openingBalances: [], asOf: '2026-12-20',
  });
  // open 7350-7000=350; return credit 3675-1500=2175; excess 1825 stays credit
  assert.equal(aging.total, 0);
  assert.equal(aging.creditRemaining, 1825);
  const balances = computePartyBalances({
    parties: [{ id: 'p1' }], openingBalances: [], documents, payments: [],
  });
  assert.equal(aging.total - aging.creditRemaining, balances.get('p1').supplier);
});

test('today summary nets returns off sales and purchases', () => {
  const documents = [
    doc('s1', 'sale', '2026-12-20', 10000, 1375),
    doc('sr1', 'saleReturn', '2026-12-20', 2000, 1375),
    doc('p1', 'purchase', '2026-12-20', 40000, 735),
    doc('pr1', 'purchaseReturn', '2026-12-20', 5000, 735),
  ];
  const report = todaySummaryReport({
    documents, payments: [], accounts: [], accountBalances: null, asOf: '2026-12-20', division: 'feed',
  });
  const rows = Object.fromEntries(report.rows.map((row) => [row.key, row.amount]));
  assert.equal(rows.sales, 11000);
  assert.equal(rows.purchases, 25725);
});

test('negative treasury projection accounts for the outflow being edited', () => {
  assert.equal(projectedBalance(50000, 60000), -10000);
  assert.equal(projectedBalance(-10000, 60000, 60000), -10000);
  assert.equal(projectedBalance(50000, 40000), 10000);
});

test('app version is the 3.3.12 release', () => {
  assert.equal(APP_VERSION, '3.3.12');
});

test('deleting or shrinking a purchase after the sale warns of negative stock', () => {
  const documents = [
    doc('p1', 'purchase', '2026-12-01', 10000, 1025),
    doc('s1', 'sale', '2026-12-02', 8000, 1375),
  ];
  const deleted = negativeStockAfter({ documents, items: [item], candidate: null, original: documents[0] });
  assert.equal(deleted.length, 1);
  assert.equal(deleted[0].afterQty3, -8000);
  const shrunk = negativeStockAfter({
    documents, items: [item],
    candidate: doc('p1', 'purchase', '2026-12-01', 5000, 1025),
    original: documents[0],
  });
  assert.equal(shrunk.length, 1);
  assert.equal(shrunk[0].afterQty3, -3000);
  const fine = negativeStockAfter({
    documents, items: [item],
    candidate: doc('p1', 'purchase', '2026-12-01', 9000, 1025),
    original: documents[0],
  });
  assert.equal(fine.length, 0);
});

import { stockShortages, saleReturnExcess } from '../js/domain/stock.js';
import { validateDocument, isValidDateText } from '../js/store.js';
import { buildStatement } from '../js/domain/ledger.js';
import { treasuryMovementReport, itemProfitabilityReport } from '../js/domain/reports.js';
import { todayFigures } from '../js/domain/treasury.js';
import { computeAccountBalances } from '../js/domain/ledger.js';


const itemA = { id: 'a', division: 'feed', name: 'علف', baseUnit: 'شيكارة', tracksStock: true, attrs: { bagsPerTon: 20 } };
const mkDoc = (id, type, date, qty, price, extra = {}) => ({
  id, division: 'feed', type, date, partyId: 'p1', paidNow: 0,
  lines: [{ itemId: 'a', qty3: qty * 1000, unit: 'شيكارة', unitPrice: price }], ...extra,
});

test('a sale dated before its covering purchase is refused', () => {
  const shortages = stockShortages({
    documents: [mkDoc('buy', 'purchase', '2026-01-10', 10, 1000)],
    items: [itemA],
    candidate: mkDoc('sell', 'sale', '2026-01-05', 10, 2000),
    original: null,
  });
  assert.equal(shortages.length, 1);
  assert.equal(shortages[0].availableQty3, 0);
});

test('a purchase return above on-hand stock is refused', () => {
  const shortages = stockShortages({
    documents: [mkDoc('buy', 'purchase', '2026-01-01', 10, 1000)],
    items: [itemA],
    candidate: mkDoc('ret', 'purchaseReturn', '2026-01-02', 25, 1000),
    original: null,
  });
  assert.equal(shortages.length, 1);
  assert.equal(shortages[0].availableQty3, 10000);
});

test('aging: settlement discount settles, future and negative opening handled', () => {
  const sale = mkDoc('s1', 'sale', '2026-01-01', 1, 10000);
  const payment = { id: 'pay1', partyId: 'p1', role: 'customer', direction: 'in', date: '2026-01-02', amount: 9000, discount: 1000, method: 'cash', allocations: [{ documentId: 's1', amount: 10000 }] };
  const aging = computeAging({ partyId: 'p1', role: 'customer', documents: [sale], payments: [payment], openingBalances: [], asOf: '2026-01-03' });
  assert.equal(aging.total, 0);
  const future = computeAging({ partyId: 'p1', role: 'customer', documents: [mkDoc('s2', 'sale', '2027-01-01', 1, 10000)], payments: [], openingBalances: [], asOf: '2026-01-03' });
  assert.equal(future.total, 0);
  const negativeOpening = computeAging({
    partyId: 'p1', role: 'customer', documents: [sale], payments: [],
    openingBalances: [{ id: 'o1', partyId: 'p1', role: 'customer', amount: -4000, date: '2025-12-01' }],
    asOf: '2026-01-03',
  });
  assert.equal(negativeOpening.total - negativeOpening.creditRemaining, 6000);
});

test('paidNow on compensation and above total are refused; bad dates too', () => {
  const party = { id: 'p1', division: 'feed', isCustomer: true, isSupplier: true };
  const ctx = { items: [itemA], parties: [party] };
  const comp = validateDocument({ ...mkDoc('c1', 'compensation', '2026-01-01', 1, 1000), paidNow: 1000, paidAccountId: 'acc' }, ctx);
  assert.ok(comp.errors.some((e) => e.code === 'validation.paidNowNotAllowed'));
  const over = validateDocument({ ...mkDoc('s1', 'sale', '2026-01-01', 1, 1000), paidNow: 1300, paidAccountId: 'acc' }, ctx);
  assert.ok(over.warnings.some((e) => e.code === 'validation.paidNowExceedsTotal'));
  assert.equal(isValidDateText('2026-13-45'), false);
  assert.equal(isValidDateText('2026-02-28'), true);
});

test('supplier statement closes at the amount owed to him', () => {
  const rows = buildStatement({
    partyId: 'p1', role: 'supplier',
    documents: [mkDoc('buy', 'purchase', '2026-01-01', 1, 10000, { paidNow: 1000 })],
    payments: [], openingBalances: [],
  });
  assert.equal(rows[rows.length - 1].balanceAfter, 9000);
});

test('today collected is cash only, discount excluded', () => {
  const figures = todayFigures({
    documents: [],
    payments: [{ id: 'pay1', date: '2026-01-02', direction: 'in', amount: 9000, discount: 1000, method: 'cash' }],
    asOf: '2026-01-02',
  });
  assert.equal(figures.collected, 9000);
});

test('treasury movement report carries the opening forward', () => {
  const accounts = [{ id: 'acc', name: 'خزينة', division: 'shared', openingBalance: 10000 }];
  const balances = computeAccountBalances({
    accounts, documents: [], expenses: [], transfers: [],
    payments: [
      { id: 'p1', date: '2026-01-10', direction: 'in', amount: 5000, method: 'cash', accountId: 'acc' },
      { id: 'p2', date: '2026-02-10', direction: 'in', amount: 1000, method: 'cash', accountId: 'acc' },
    ],
  });
  const report = treasuryMovementReport({ accounts, accountBalances: balances.accounts, range: { from: '2026-02-01', to: '2026-02-28' }, division: 'consolidated' });
  assert.equal(report.meta.opening, 15000);
  assert.equal(report.meta.closing, 16000);
});

test('item profitability quantity is in base units', () => {
  const buy = mkDoc('buy', 'purchase', '2026-01-01', 40, 1000);
  const sellTon = { ...mkDoc('s1', 'sale', '2026-01-02', 1, 30000), lines: [{ itemId: 'a', qty3: 1000, unit: 'طن', unitPrice: 30000 }] };
  const sellBags = mkDoc('s2', 'sale', '2026-01-03', 20, 1500);
  const documents = [buy, sellTon, sellBags];
  const { docCosts } = replayStock({ documents, items: [itemA] });
  const report = itemProfitabilityReport({ items: [itemA], documents, docCosts, range: null, division: 'feed' });
  assert.equal(report.rows[0].qty3, 40000);
});

test('ghost sale return excess is detected', () => {
  const excess = saleReturnExcess({
    documents: [mkDoc('s1', 'sale', '2026-01-01', 10, 2000)],
    items: [itemA],
    candidate: mkDoc('r1', 'saleReturn', '2026-01-02', 50, 2000),
    original: null,
  });
  assert.equal(excess.length, 1);
  assert.equal(excess[0].soldQty3, 10000);
});

test('linked partial sale return restores only the returned expiry quantity', () => {
  const med = { id: 'm', division: 'meds', name: 'دواء', baseUnit: 'علبة', tracksStock: true, attrs: {} };
  const buy = { id: 'buy', division: 'meds', type: 'purchase', date: '2026-01-01', partyId: 'p1', paidNow: 0, lines: [{ itemId: 'm', qty3: 100000, unit: 'علبة', unitPrice: 1000, expiry: '2027-01' }] };
  const sell = { id: 'sell', division: 'meds', type: 'sale', date: '2026-01-02', partyId: 'p1', paidNow: 0, lines: [{ itemId: 'm', qty3: 100000, unit: 'علبة', unitPrice: 2000 }] };
  const ret = { id: 'ret', division: 'meds', type: 'saleReturn', date: '2026-01-03', partyId: 'p1', paidNow: 0, sourceDocumentId: 'sell', lines: [{ itemId: 'm', qty3: 10000, unit: 'علبة', unitPrice: 2000 }] };
  const replay = replayStock({ documents: [buy, sell, ret], items: [med] });
  const entry = replay.itemState.get('m');
  assert.equal(entry.qty3, 10000);
  const buckets = replay.expiry.get('m');
  const bucketTotal = [...buckets.dated.values()].reduce((sum, qty) => sum + qty, 0) + buckets.undated;
  assert.equal(bucketTotal, 10000);
});

import { validateBackupFile, buildBackupFile, checksumOf } from '../js/backup.js';
import { validateBody } from '../js/sync/rules.js';
import { permissionsForSession, setPermissions, can } from '../js/auth/permissions.js';
import { checkIntegrity } from '../js/domain/integrity.js';

test('backup validation: checksum mandatory, newer format and bad tables refused', () => {
  const file = buildBackupFile({ data: { parties: [{ id: 'p1', division: 'feed', name: 'عميل', isCustomer: true, isSupplier: false }] } });
  assert.equal(validateBackupFile(file).ok, true);
  assert.equal(validateBackupFile({ ...file, checksum: null }).ok, false);
  assert.equal(validateBackupFile({ ...file, formatVersion: 99 }).ok, false);
  const badData = { documents: { nope: true } };
  const badTable = { format: 'pt-app-backup', formatVersion: 1, data: badData, checksum: checksumOf(badData) };
  assert.equal(validateBackupFile(badTable).ok, false);
});

test('sync rules refuse corrupting values', () => {
  const base = { id: 'd1', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', createdBy: 'u', updatedBy: 'u', deviceId: 'dev', deletedAt: null, rev: 1 };
  const sale = { ...base, division: 'feed', type: 'sale', number: 'FD-S-A-0001', date: '2026-01-01', partyId: 'p1', paidNow: -5, lines: [{ itemId: null, index: 0, qty3: 1000, unitPrice: -100 }] };
  assert.equal(validateBody('documents', sale).ok, false);
  const good = { ...sale, paidNow: 0, lines: [{ itemId: 'i1', index: 0, qty3: 1000, unitPrice: 100 }] };
  assert.equal(validateBody('documents', good).ok, true);
  const payment = { ...base, division: 'feed', partyId: 'p1', role: 'customer', direction: 'in', amount: -100, date: '2026-99-99', method: 'cash', accountId: 'a1', allocations: [{ documentId: 'd1', amount: -5 }] };
  assert.equal(validateBody('payments', payment).ok, false);
  const cheque = { ...base, division: 'feed', partyId: 'p1', role: 'customer', direction: 'in', amount: 100, date: '2026-01-01', method: 'cheque', cheque: { number: '1', dueDate: 'junk', status: 'cleared' } };
  assert.equal(validateBody('payments', cheque).ok, false);
});

test('a linked member keeps full work access but no administration', () => {
  setPermissions(permissionsForSession({ workspaceId: 'w1', role: 'member' }));
  assert.equal(can('createSales', 'feed'), true);
  assert.equal(can('manageUsers'), false);
  assert.equal(can('manageSettings'), false);
  assert.equal(can('exportData'), false);
  setPermissions(permissionsForSession(null));
  assert.equal(can('manageUsers'), true);
});

test('integrity: no false itemWithoutCost, over-allocation vs remaining found', () => {
  const dataset = {
    items: [{ id: 'i1', division: 'feed', name: 'علف', baseUnit: 'شيكارة', defaultCost: 1000, active: true, tracksStock: true }],
    parties: [{ id: 'p1', division: 'feed', name: 'حسن', isCustomer: true }],
    accounts: [],
    documents: [{
      id: 'd1', type: 'sale', division: 'feed', number: 'FD-S-A-0001', date: '2026-01-01', partyId: 'p1',
      lines: [{ itemId: 'i1', qty3: 1000, unitPrice: 10000, unit: 'شيكارة', index: 0 }],
      invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 6000,
    }, {
      id: 'd0', type: 'purchase', division: 'feed', number: 'FD-P-A-0001', date: '2025-12-31', partyId: 'p1',
      lines: [{ itemId: 'i1', qty3: 5000, unitPrice: 1000, unit: 'شيكارة', index: 0 }],
      invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0,
    }],
    payments: [{ id: 'pay1', partyId: 'p1', role: 'customer', direction: 'in', method: 'cash', amount: 9000, date: '2026-01-02', allocations: [{ documentId: 'd1', amount: 9000 }] }],
    expenses: [], transfers: [], openingBalances: [],
  };
  const codes = checkIntegrity(dataset).findings.map((finding) => finding.code);
  assert.ok(!codes.includes('itemWithoutCost'));
  assert.ok(codes.includes('overAllocation'));
});
