// Regression tests for the independent-review findings on the 3.3.7 candidate:
// the payments.amount blocker, the chronological stock lock from the edit/delete
// side, provisional sale returns, aging == balance, backup strictness, legacy
// seeding, and the hidden compensations entry.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { STORE_RULES, BASE_FIELDS, validateBody, normalizeLegacyBody } from '../js/sync/rules.js';
import { negativeStockAfter, replayStock } from '../js/domain/stock.js';
import { computeAging, computePartyBalances } from '../js/domain/ledger.js';
import { buildBackupFile, validateBackupFile, importBackup, checksumOf } from '../js/backup.js';
import { SYNCED_STORES, SCHEMA_VERSION, openDatabase, createDbAccess } from '../js/db.js';
import { createFakeIndexedDB } from './fixtures/fake-idb.mjs';
import { createAppStore } from '../js/store.js';
import { startDevServer, call } from './fixtures/dev-server.mjs';

const BASE = {
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  createdBy: 'u1', updatedBy: 'u1', deviceId: 'dev1', deletedAt: null, rev: 1,
};
const payment = (overrides = {}) => ({
  ...BASE, id: 'pay1', division: 'feed', partyId: 'p1', role: 'customer',
  direction: 'in', amount: 50000, discount: 0, accountId: 'a1', method: 'cash',
  date: '2026-01-05', note: '', allocations: [], cheque: null, ...overrides,
});
const doc = (id, type, date, qty3, unitPrice = 1000, overrides = {}) => ({
  ...BASE, id, division: 'feed', type, number: id.toUpperCase(), date, dueDate: '',
  partyId: 'p1', lines: [{ itemId: 'i1', index: 0, qty3, unit: 'كيلو', unitPrice, discountType: 'amount', discountValue: 0 }],
  invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '',
  sourceDocumentId: null, status: 'posted', ...overrides,
});
const ITEM = { id: 'i1', division: 'feed', name: 'علف', baseUnit: 'كيلو', altUnits: [], tracksStock: true, defaultCost: 0, attrs: {} };

test('blocker: valid collection and payment vouchers are accepted, corrupt ones refused', () => {
  assert.equal(validateBody('payments', payment()).ok, true);
  assert.equal(validateBody('payments', payment({ role: 'supplier', direction: 'out' })).ok, true);
  assert.equal(validateBody('payments', payment({ amount: -1 })).ok, false);
  assert.equal(validateBody('payments', payment({ amount: 0 })).ok, false);
  const noAmount = payment(); delete noAmount.amount;
  assert.equal(validateBody('payments', noAmount).ok, false);
});

test('every required field exists in its rule fields (positive acceptance audit)', () => {
  for (const [store, rule] of Object.entries(STORE_RULES)) {
    for (const field of rule.required || []) {
      assert.ok(field in rule.fields || field in BASE_FIELDS, `${store}.${field} required but undeclared`);
    }
  }
});

test('legacy shapes normalize to acceptable bodies; corrupt values still refuse', () => {
  const cases = [
    ['payments', payment({ createdAt: '2026-01-01', allocations: [{ documentId: 'd1', amount: 0 }] })],
    ['payments', payment({ method: 'cheque', cheque: { number: '1', dueDate: '', status: 'cleared', statusDate: null, clearedAccountId: null } })],
    ['payments', payment({ method: 'cheque', accountId: null, cheque: { number: '1', dueDate: null, status: 'cleared' } })],
    ['items', { ...BASE, id: 'i9', division: 'feed', name: 'x', baseUnit: 'كيلو', tracksStock: null, defaultSalePrice: -5, defaultCost: -1 }],
    ['parties', { ...BASE, id: 'p9', division: 'feed', name: 'x', isCustomer: true, isSupplier: false, creditLimit: -100, creditDays: -3 }],
    ['transfers', { ...BASE, id: 't1', fromAccountId: 'a1', toAccountId: 'a2', amount: 0, date: '2026-01-01', note: '' }],
    ['expenses', { ...BASE, id: 'e1', scope: 'shared', category: 'x', amount: 0, date: '2026-01-01', accountId: 'a1', note: '' }],
    ['recurringExpenseTemplates', { ...BASE, id: 'r1', scope: 'shared', category: 'x', amount: 0, dayOfMonth: 31, accountId: 'a1', active: true }],
    ['documents', doc('d9', 'purchase', '2026-01-01', 1000, 100, { paidNow: -50, lines: [{ itemId: 'i1', index: 0, qty3: 1000, unitPrice: 100, expiry: '2027-03' }] })],
    ['auditLog', { ...BASE, id: 'au1', at: '2026-01-01', action: 'create', entity: 'allocationPolicies', entityId: 'x', division: 'default', summary: '', before: null }],
  ];
  for (const [store, body] of cases) {
    const healed = normalizeLegacyBody(store, body);
    assert.equal(validateBody(store, healed).ok, true, `${store} legacy body must seed: ${validateBody(store, healed).reason}`);
  }
  // The cleared cheque with an account heals to cleared on that account; with
  // nowhere for the money to land it falls back to pending, never invented.
  const healedCheque = normalizeLegacyBody('payments', cases[1][1]);
  assert.equal(healedCheque.cheque.status, 'cleared');
  assert.equal(healedCheque.cheque.clearedAccountId, 'a1');
  assert.equal(normalizeLegacyBody('payments', cases[2][1]).cheque.status, 'pending');
  // Genuinely corrupt stays refused after normalization.
  assert.equal(validateBody('payments', normalizeLegacyBody('payments', payment({ amount: -5 }))).ok, false);
  assert.equal(validateBody('documents', normalizeLegacyBody('documents', doc('dx', 'sale', '2026-99-99', 1000))).ok, false);
});

test('chronological lock: moving/deleting a purchase past its sale warns', () => {
  const purchase = doc('buy1', 'purchase', '2026-01-01', 100000);
  const laterPurchase = doc('buy2', 'purchase', '2026-01-20', 100000);
  const sale = doc('sell1', 'sale', '2026-01-02', 10000, 1500);
  const documents = [purchase, laterPurchase, sale];
  // Date moved after the sale it covered.
  const moved = negativeStockAfter({ documents, items: [ITEM], candidate: { ...purchase, date: '2026-01-10' }, original: purchase });
  assert.equal(moved.length, 1);
  assert.equal(moved[0].afterQty3, -10000);
  // Deleted while a later purchase covers the final total.
  const deleted = negativeStockAfter({ documents, items: [ITEM], candidate: null, original: purchase });
  assert.equal(deleted.length, 1);
  // A harmless edit (price only) does not warn.
  const harmless = negativeStockAfter({ documents, items: [ITEM], candidate: { ...purchase, notes: 'x' }, original: purchase });
  assert.equal(harmless.length, 0);
});

test('store refuses a timeline-breaking purchase edit/delete without explicit override', async () => {
  const factory = createFakeIndexedDB();
  const raw = await openDatabase({ factory, name: 'timeline-guard' });
  const db = createDbAccess(raw);
  const store = createAppStore({ db, deviceId: 'dev-1', userId: 'owner-1' });
  await store.ensureMeta();
  const supplier = await store.create('parties', { division: 'feed', name: 'مورد', isCustomer: false, isSupplier: true });
  const customer = await store.create('parties', { division: 'feed', name: 'عميل', isCustomer: true, isSupplier: false });
  const item = await store.create('items', { division: 'feed', name: 'علف', baseUnit: 'كيلو', altUnits: [], defaultSalePrice: 1500, defaultCost: 1000, tracksStock: true, attrs: {} });
  const line = (qty3, unitPrice) => [{ itemId: item.id, qty3, unit: 'كيلو', unitPrice, discountType: 'amount', discountValue: 0 }];
  const buy = await store.createDocument({ type: 'purchase', division: 'feed', partyId: supplier.id, date: '2026-01-01', dueDate: '', lines: line(100000, 1000), invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '' });
  await store.createDocument({ type: 'purchase', division: 'feed', partyId: supplier.id, date: '2026-01-20', dueDate: '', lines: line(100000, 1000), invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '' });
  await store.createDocument({ type: 'sale', division: 'feed', partyId: customer.id, date: '2026-01-02', dueDate: '', lines: line(10000, 1500), invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '' });
  await assert.rejects(
    () => store.updateDocument(buy.record.id, { date: '2026-01-10' }),
    (error) => error.code === 'validation.negativeStockTimeline',
  );
  await assert.rejects(
    () => store.deleteDocument(buy.record.id, buy.record.number),
    (error) => error.code === 'validation.negativeStockTimeline',
  );
  // The documented correction path: explicit override lands and queues its flag.
  const edited = await store.updateDocument(buy.record.id, { date: '2026-01-10' }, { allowNegativeStockTimeline: true });
  assert.equal(edited.record.date, '2026-01-10');
  const outbox = await db.getAll('outbox');
  assert.ok(outbox.some((row) => row.recordId === buy.record.id && row.stockTimelineOverride === true));
});

test('sale return before any purchase is provisional, and heals with an earlier purchase', () => {
  const ret = doc('ret1', 'saleReturn', '2026-01-05', 5000, 1500);
  const alone = replayStock({ items: [ITEM], documents: [ret] });
  assert.equal(alone.itemState.get('i1').provisional, true);
  assert.equal(alone.docCosts.get('ret1').lines[0].provisionalCost, true);
  assert.equal(alone.movements[0].provisional, true);
  const purchase = doc('buy1', 'purchase', '2026-01-01', 100000, 1000);
  const healed = replayStock({ items: [ITEM], documents: [ret, purchase] });
  assert.equal(healed.itemState.get('i1').provisional, false);
  assert.equal(healed.docCosts.get('ret1').lines[0].costPiasters, 5000);
});

function agingEquation({ documents, payments = [], openingBalances = [], role = 'customer' }) {
  const party = { id: 'p1', division: 'feed', name: 'x', isCustomer: role === 'customer', isSupplier: role === 'supplier' };
  const balances = computePartyBalances({ parties: [party], openingBalances, documents, payments });
  const balance = balances.get('p1')[role];
  const aging = computeAging({ partyId: 'p1', role, documents, payments, openingBalances, asOf: '2026-02-01' });
  const bucketSum = Object.values(aging.buckets).reduce((sum, value) => sum + value, 0);
  assert.equal(bucketSum, aging.total, 'buckets sum to aging total');
  assert.equal(aging.total - aging.creditRemaining, balance, 'aging equals party balance');
  return { aging, balance };
}

test('aging equals balance: refund voucher, paidNow over total, ghost allocation, openings', () => {
  const sale = doc('s1', 'sale', '2026-01-01', 10000, 1000); // 100.00
  const ret = doc('r1', 'saleReturn', '2026-01-03', 3000, 1000); // 30.00
  // Separate cash refund voucher back to the customer.
  agingEquation({ documents: [sale, ret], payments: [payment({ id: 'rf1', direction: 'out', amount: 3000, date: '2026-01-04' })] });
  // paidNow above the return total.
  agingEquation({ documents: [sale, { ...ret, paidNow: 5000 }] });
  // Allocation pointing at a deleted/missing document.
  agingEquation({ documents: [sale], payments: [payment({ id: 'al1', amount: 10000, allocations: [{ documentId: 'gone', amount: 10000 }] })] });
  // Two opening rows, and a negative one beside a positive one.
  agingEquation({
    documents: [sale],
    openingBalances: [
      { id: 'o1', partyId: 'p1', role: 'customer', amount: 4000, date: '2025-12-01' },
      { id: 'o2', partyId: 'p1', role: 'customer', amount: 6000, date: '2025-12-02' },
    ],
  });
  agingEquation({
    documents: [sale],
    openingBalances: [
      { id: 'o1', partyId: 'p1', role: 'customer', amount: 4000, date: '2025-12-01' },
      { id: 'o2', partyId: 'p1', role: 'customer', amount: -2500, date: '2025-12-02' },
    ],
  });
  // Supplier mirror: purchase, purchase return, cash received back.
  const purchase = doc('b1', 'purchase', '2026-01-01', 10000, 1000);
  const purchaseReturn = doc('br1', 'purchaseReturn', '2026-01-03', 3000, 1000);
  agingEquation({
    documents: [purchase, purchaseReturn], role: 'supplier',
    payments: [payment({ id: 'rf2', role: 'supplier', direction: 'in', amount: 3000, date: '2026-01-04' })],
  });
});

test('backup: missing table, corrupt rows and bad version stamps refused; old legitimate passes', async () => {
  const party = { id: 'p1', division: 'feed', name: 'عميل', isCustomer: true, isSupplier: false };
  const good = buildBackupFile({ data: { parties: [party] } });
  assert.equal(validateBackupFile(good).ok, true);
  const missing = JSON.parse(JSON.stringify(good));
  delete missing.data.documents;
  missing.checksum = checksumOf(missing.data);
  assert.equal(validateBackupFile(missing).ok, false, 'missing table refused');
  const corrupt = buildBackupFile({ data: { documents: [{ ...doc('d1', 'sale', '2026-01-01', 1000, -500) }] } });
  assert.equal(validateBackupFile(corrupt).ok, false, 'corrupt row refused');
  const dup = buildBackupFile({ data: { parties: [party, party] } });
  assert.equal(validateBackupFile(dup).ok, false, 'duplicate ids refused');
  assert.equal(validateBackupFile({ ...good, formatVersion: 'x' }).ok, false);
  const noSchema = { ...good }; delete noSchema.schemaVersion;
  assert.equal(validateBackupFile(noSchema).ok, false);
  // An old-schema legitimate backup still validates (migration + healing).
  const legacy = buildBackupFile({
    data: { parties: [{ ...party, createdAt: '2025-01-01' }] },
    schemaVersion: Math.max(1, SCHEMA_VERSION - 1),
  });
  assert.equal(validateBackupFile(legacy).ok, true, 'old legitimate backup restores');
  // A refused import clears nothing.
  const factory = createFakeIndexedDB();
  const raw = await openDatabase({ factory, name: 'backup-refuse' });
  const db = createDbAccess(raw);
  const store = createAppStore({ db, deviceId: 'dev-1', userId: 'owner-1' });
  await store.ensureMeta();
  await store.create('parties', { division: 'feed', name: 'يبقى', isCustomer: true, isSupplier: false });
  const beforeCount = (await db.getAll('parties')).length;
  const refused = await importBackup({ dbAccess: db, store, backupDatabase: null, parsed: missing, userId: 'owner-1', deviceId: 'dev-1' });
  assert.equal(refused.ok, false);
  assert.equal((await db.getAll('parties')).length, beforeCount, 'nothing cleared by a refused backup');
});

test('compensations menu entry hidden, returns visible, route kept', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
  assert.ok(!main.includes("{ view: 'compensations', label:"), 'no compensations nav entry');
  assert.ok(main.includes("{ view: 'returns', label:"), 'returns nav entry present');
  assert.ok(main.includes("'compensations'"), 'compensations route/records still handled');
});

// --- Server side: vouchers, legacy seed, chronological lock -----------------
let server;
let owner = null;
before(async () => {
  server = await startDevServer({ iterations: 10000 });
  const setup = await call(server.base, '/setup', {
    method: 'POST',
    body: { setupKey: server.setupKey, username: 'ali', displayName: 'علي', pin: '123456', deviceId: 'device-a', deviceLabel: 'اللاب' },
  });
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  owner = setup.body;
});
after(async () => { if (server) await server.stop(); });

async function push(changes) {
  const response = await call(server.base, '/sync/push', {
    method: 'POST', token: owner.token,
    body: { protocolVersion: 4, batchId: `b-${Math.random().toString(16).slice(2)}`, workspaceId: owner.workspaceId, changes },
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.results;
}
const change = (store, body, extra = {}) => ({ store, id: body.id, baseSeq: 0, deleted: Boolean(body.deletedAt), body, ...extra });
const itemBody = (id) => ({ ...BASE, id, division: 'feed', name: 'علف', baseUnit: 'كيلو', altUnits: [], tracksStock: true, attrs: {} });
const partyBody = (id) => ({ ...BASE, id, division: 'feed', name: 'عميل', isCustomer: true, isSupplier: false });

test('server accepts collection/payment vouchers and seeds a book containing them', async () => {
  const results = await push([
    change('items', itemBody('srv-item')),
    change('parties', partyBody('srv-party')),
    change('documents', { ...doc('srv-buy', 'purchase', '2026-01-01', 100000), partyId: 'srv-party', lines: [{ itemId: 'srv-item', index: 0, qty3: 100000, unit: 'كيلو', unitPrice: 1000 }] }),
    change('payments', { ...payment({ id: 'srv-collect', partyId: 'srv-party' }) }),
    change('payments', { ...payment({ id: 'srv-pay', partyId: 'srv-party', role: 'supplier', direction: 'out' }) }),
  ]);
  for (const result of results) assert.equal(result.status, 'applied', JSON.stringify(result));
  const corrupt = await push([change('payments', { ...payment({ id: 'srv-bad', amount: -5 }) })]);
  assert.equal(corrupt[0].status, 'rejected');
});

test('server seeds legacy-shaped records instead of stranding them', async () => {
  const results = await push([
    change('items', { ...itemBody('legacy-item'), tracksStock: null, createdAt: '2025-06-01' }),
    change('payments', {
      ...payment({ id: 'legacy-cheque', method: 'cheque' }),
      cheque: { number: '7', dueDate: '', status: 'cleared', statusDate: null, clearedAccountId: null },
    }),
    change('expenses', { ...BASE, id: 'legacy-expense', scope: 'shared', category: 'x', amount: 0, date: '2026-01-01', accountId: 'a1', note: '' }),
    change('recurringExpenseTemplates', { ...BASE, id: 'legacy-template', scope: 'shared', category: 'x', amount: 1000, dayOfMonth: 31, accountId: 'a1', active: true }),
  ]);
  for (const result of results) assert.equal(result.status, 'applied', JSON.stringify(result));
});

test('server chronological lock: starving sale, purchase delete/edit, unknown item', async () => {
  const saleLine = (qty3) => [{ itemId: 'srv-item', index: 0, qty3, unit: 'كيلو', unitPrice: 1500 }];
  // A sale on 2026-01-02 covered by the 2026-01-01 purchase lands.
  let results = await push([change('documents', { ...doc('srv-sale', 'sale', '2026-01-02', 10000, 1500), partyId: 'srv-party', lines: saleLine(10000) })]);
  assert.equal(results[0].status, 'applied', JSON.stringify(results[0]));
  // A back-dated sale that starves the later one is refused.
  results = await push([change('documents', { ...doc('srv-sale-early', 'sale', '2026-01-01', 95000, 1500), partyId: 'srv-party', lines: saleLine(95000) })]);
  assert.equal(results[0].status, 'rejected');
  assert.equal(results[0].reason, 'insufficient-stock');
  // Deleting the covering purchase is refused without the explicit override…
  const buy = { ...doc('srv-buy', 'purchase', '2026-01-01', 100000), partyId: 'srv-party', lines: [{ itemId: 'srv-item', index: 0, qty3: 100000, unit: 'كيلو', unitPrice: 1000 }], deletedAt: '2026-01-25T00:00:00.000Z', updatedAt: '2026-01-25T00:00:00.000Z', rev: 2 };
  results = await push([{ ...change('documents', buy), baseSeq: 1 }]);
  assert.equal(results[0].status, 'rejected', JSON.stringify(results[0]));
  // …and lands with it (documented correction confirmed locally).
  results = await push([{ ...change('documents', buy, { stockTimelineOverride: true }), baseSeq: 1 }]);
  assert.notEqual(results[0].status, 'rejected', JSON.stringify(results[0]));
  // Unknown item is never skipped silently.
  results = await push([change('documents', { ...doc('srv-ghost', 'sale', '2026-01-03', 1000, 1500), partyId: 'srv-party', lines: [{ itemId: 'no-such-item', index: 0, qty3: 1000, unit: 'كيلو', unitPrice: 1500 }] })]);
  assert.equal(results[0].status, 'rejected');
  assert.equal(results[0].reason, 'unknown-item');
});
