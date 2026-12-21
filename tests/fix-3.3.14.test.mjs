// 3.3.14: the five verified claims — integrity arithmetic, atomic backup
// snapshot, logo sync ceiling, first-seed stock-check performance shape, and
// edit-during-push protection + push protocol guard.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeIndexedDB } from './fixtures/fake-idb.mjs';
import { openDatabase, createDbAccess, SYNCED_STORES } from '../js/db.js';
import { checkIntegrity } from '../js/domain/integrity.js';
import { markSent, markRejected, listPending, listRejected } from '../js/sync/outbox.js';
import { LOGO_SYNC_MAX_CHARS, logoFitsSync } from '../js/docs/logo.js';
import { SYNC_LIMITS } from '../js/sync/rules.js';
import { startDevServer, call } from './fixtures/dev-server.mjs';

/* ---------------------------------------------------------- ١ integrity */

const item = { id: 'i1', division: 'feed', name: 'علف', baseUnit: 'شيكارة', cost: 8000, active: true, tracksStock: false };
const party = { id: 'p1', division: 'feed', name: 'حسن', isCustomer: true, isSupplier: false };
const account = { id: 'a1', division: 'shared', name: 'خزنة', kind: 'cash', active: true };

function integrityDataset(payments, documentOverrides = {}) {
  return {
    items: [item], parties: [party], accounts: [account],
    documents: [{
      id: 'd1', rev: 1, type: 'sale', division: 'feed', number: 'FD-S-A-0001', date: '2026-12-01', partyId: 'p1',
      lines: [{ itemId: 'i1', qty3: 1000, unitPrice: 10000, unit: 'شيكارة', index: 0 }],
      invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, ...documentOverrides,
    }],
    payments, expenses: [], transfers: [], openingBalances: [],
    settingsPrivate: { chequeBalanceAt: 'receipt' },
  };
}
const overFindings = (data) => checkIntegrity(data).findings.filter((f) => f.code === 'overAllocation');
const chequeAlloc = (status, amount) => ({
  id: `pay-${status}`, number: 'RC-9', partyId: 'p1', method: 'cheque', amount, accountId: 'a1',
  cheque: { number: '99', status, statusDate: '2026-12-05', clearedAccountId: status === 'cleared' ? 'a1' : null, dueDate: '2026-12-20' },
  allocations: [{ documentId: 'd1', amount }],
});

test('integrity: a bounced/cancelled cheque allocation raises no false alarm', () => {
  for (const status of ['bounced', 'cancelled']) {
    const data = integrityDataset([
      chequeAlloc(status, 9500),
      { id: 'pay-cash', number: 'RC-10', partyId: 'p1', method: 'cash', amount: 2000, accountId: 'a1', allocations: [{ documentId: 'd1', amount: 2000 }] },
    ]);
    assert.deepEqual(overFindings(data), [], status);
  }
});

test('integrity: a real excess hidden by line+percent discounts is caught', () => {
  // 100.00 gross, line discount 5.00, invoice discount 10% -> net 85.50.
  const data = integrityDataset(
    [{ id: 'pay-cash', number: 'RC-11', partyId: 'p1', method: 'cash', amount: 9000, accountId: 'a1', allocations: [{ documentId: 'd1', amount: 9000 }] }],
    {
      lines: [{ itemId: 'i1', qty3: 1000, unitPrice: 10000, unit: 'شيكارة', index: 0, discountType: 'amount', discountValue: 500 }],
      invoiceDiscount: { type: 'percent', value: 1000 },
    },
  );
  const found = overFindings(data);
  assert.equal(found.length, 1);
  assert.match(found[0].samples[0], /تخصيص 9000 > المتبقي 8550/);
});

test('integrity: allocation on a missing invoice is still reported', () => {
  const data = integrityDataset([
    { id: 'pay-x', number: 'RC-12', partyId: 'p1', method: 'cash', amount: 100, accountId: 'a1', allocations: [{ documentId: 'ghost', amount: 100 }] },
  ]);
  assert.equal(overFindings(data).length, 1);
});

/* ------------------------------------------------- ٢ atomic snapshot */

test('readSnapshot reads every store in one moment; a later write is not half-in', async () => {
  const factory = createFakeIndexedDB();
  const raw = await openDatabase({ factory, name: 'snapshot-314' });
  const db = createDbAccess(raw, { factory, name: 'snapshot-314' });
  await db.put('parties', { id: 'p-before', name: 'قبل' });
  const snapshotPromise = db.readSnapshot(SYNCED_STORES);
  // A write started after the snapshot transaction must not leak into it.
  const writePromise = db.put('parties', { id: 'p-after', name: 'بعد' });
  const snapshot = await snapshotPromise;
  await writePromise;
  for (const storeName of SYNCED_STORES) assert.ok(Array.isArray(snapshot[storeName]), storeName);
  assert.deepEqual(snapshot.parties.map((row) => row.id), ['p-before']);
  assert.equal((await db.getAll('parties')).length, 2);
});

/* ---------------------------------------------------------- ٣ logo */

test('logo ceiling sits safely under the server text limit', () => {
  assert.ok(LOGO_SYNC_MAX_CHARS < SYNC_LIMITS.maxTextLength);
  assert.equal(logoFitsSync('x'.repeat(LOGO_SYNC_MAX_CHARS)), true);
  assert.equal(logoFitsSync('x'.repeat(LOGO_SYNC_MAX_CHARS + 1)), false);
  assert.equal(logoFitsSync(''), true);
  // The old 150KB/300KB local allowance is gone from the encoder.
  const source = readFileSync(new URL('../js/docs/logo.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /150 \* 1024|LOGO_TARGET_BYTES \* 2/);
  assert.match(source, /shrinkLogoDataUrl/);
});

/* ------------------------------------------- ٥ edit during push (outbox) */

async function outboxDb(name) {
  const factory = createFakeIndexedDB();
  const raw = await openDatabase({ factory, name });
  return createDbAccess(raw, { factory, name });
}
const queueRow = (rev) => ({
  id: 'parties\u0000p1', store: 'parties', recordId: 'p1', rev, op: 'put',
  at: `2026-12-21T00:00:0${rev}.000Z`, body: { id: 'p1', rev },
});

test('markSent never deletes a newer edit made while the batch was in flight', async () => {
  const db = await outboxDb('outbox-sent-314');
  await db.put('outbox', queueRow(2)); // rev 2 replaced rev 1 during flight
  await markSent(db, [queueRow(1)]); // server acknowledged rev 1 only
  const pending = await listPending(db);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].rev, 2);
  await markSent(db, [queueRow(2)]);
  assert.equal((await listPending(db)).length, 0);
});

test('markRejected never traps a newer edit made while the batch was in flight', async () => {
  const db = await outboxDb('outbox-rejected-314');
  await db.put('outbox', queueRow(2));
  await markRejected(db, queueRow(1), 'insufficient-stock');
  assert.equal((await listRejected(db)).length, 0);
  assert.equal((await listPending(db)).length, 1);
  await markRejected(db, queueRow(2), 'insufficient-stock');
  assert.equal((await listRejected(db)).length, 1);
});

/* ------------------------------- ٤+٥ worker: protocol guard + stock rule */

let server;
let owner = null;
const CREATED_AT = new Date().toISOString();
const stamp = () => new Date().toISOString();

before(async () => { server = await startDevServer({ iterations: 10000 }); });
after(async () => { if (server) await server.stop(); });

function documentBody(id, number, overrides = {}) {
  return {
    id, division: 'feed', type: 'sale', number, date: '2026-12-13', dueDate: '', partyId: 'party-x',
    lines: [{ itemId: 'item-314', index: 0, qty3: 1000, unit: 'شيكارة', unitPrice: 1050, discountType: 'amount', discountValue: 0, lotNo: '', expiry: '' }],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '',
    sourceDocumentId: null, status: 'posted', createdAt: CREATED_AT, updatedAt: stamp(),
    createdBy: 'user_owner', updatedBy: 'user_owner', deviceId: 'device-a', deletedAt: null, rev: 1,
    ...overrides,
  };
}
const line = (qty3, unit = 'شيكارة') => [{ itemId: 'item-314', index: 0, qty3, unit, unitPrice: 1050, discountType: 'amount', discountValue: 0, lotNo: '', expiry: '' }];

async function push(changes, protocolVersion = 4) {
  return call(server.base, '/sync/push', {
    method: 'POST', token: owner.token,
    body: { protocolVersion, batchId: `b314-${Math.random().toString(16).slice(2)}`, workspaceId: owner.workspaceId, changes },
  });
}
const change = (body, extra = {}) => ({ store: 'documents', id: body.id, baseSeq: 0, deleted: false, body, ...extra });

test('worker 3.3.14: setup, old-protocol push refused 426, stock timeline decisions unchanged', async () => {
  const setup = await call(server.base, '/setup', {
    method: 'POST',
    body: { setupKey: server.setupKey, username: 'ali', displayName: 'علي', pin: '123456', deviceId: 'device-a', deviceLabel: 'الموبايل' },
  });
  assert.equal(setup.status, 200);
  owner = { token: setup.body.token, workspaceId: setup.body.workspaceId };

  // ٥: an old client may no longer WRITE.
  const oldPush = await push([], 3);
  assert.equal(oldPush.status, 426);
  assert.equal(oldPush.body.error, 'client-too-old');
  const noProtocol = await call(server.base, '/sync/push', {
    method: 'POST', token: owner.token,
    body: { batchId: 'b314-noproto', workspaceId: owner.workspaceId, changes: [] },
  });
  assert.equal(noProtocol.status, 426);

  const itemBody = {
    id: 'item-314', division: 'feed', name: 'علف', nameNormalized: 'علف', baseUnit: 'شيكارة',
    altUnits: [{ name: 'طن', factor: 20.5 }], defaultSalePrice: 1050, defaultCost: 975,
    minStock: 0, tracksStock: true, active: true, attrs: { bagsPerTon: 20.5, packWeightKg: 48.78 },
    createdAt: CREATED_AT, updatedAt: stamp(), createdBy: 'user_owner', updatedBy: 'user_owner',
    deviceId: 'device-a', deletedAt: null, rev: 1,
  };
  // Purchase 1 ton = 20.5 sacks on 2026-12-10; sale of 20 on 2026-12-12 lands.
  const seed = await push([
    { store: 'items', id: 'item-314', baseSeq: 0, deleted: false, body: itemBody },
    change(documentBody('buy-314', 'FD-P-A-3141', { type: 'purchase', date: '2026-12-10', lines: line(1000, 'طن') })),
    change(documentBody('sell-314', 'FD-S-A-3141', { date: '2026-12-12', lines: line(20000) })),
  ]);
  assert.deepEqual(seed.body.results.map((row) => row.status), ['applied', 'applied', 'applied']);
  const buySeq = seed.body.results[1].seq;

  // Sale BEFORE the purchase date is refused even though final balance covers it.
  const early = await push([change(documentBody('sell-early', 'FD-S-A-3142', { date: '2026-12-09', lines: line(1000) }))]);
  assert.equal(early.body.results[0].status, 'rejected');
  assert.equal(early.body.results[0].reason, 'insufficient-stock');

  // A sale return puts stock back; then the remaining 1.5 sacks can sell.
  const returned = await push([change(documentBody('ret-314', 'FD-SR-A-3141', { type: 'saleReturn', date: '2026-12-13', lines: line(1000) }))]);
  assert.equal(returned.body.results[0].status, 'applied');
  const lastSale = await push([change(documentBody('sell-last', 'FD-S-A-3143', { date: '2026-12-14', lines: line(1500) }))]);
  assert.equal(lastSale.body.results[0].status, 'applied');
  const over = await push([change(documentBody('sell-over', 'FD-S-A-3144', { date: '2026-12-15', lines: line(1000) }))]);
  assert.equal(over.body.results[0].reason, 'insufficient-stock');

  // Moving the purchase after the sales starves them: refused without override,
  // applied with the explicit timeline override the local warning produces.
  const moved = documentBody('buy-314', 'FD-P-A-3141', {
    type: 'purchase', date: '2026-12-20', lines: line(1000, 'طن'), rev: 2,
    updatedAt: new Date(Date.now() + 5000).toISOString(),
  });
  const refusedMove = await push([{ ...change(moved), baseSeq: buySeq }]);
  assert.equal(refusedMove.body.results[0].status, 'rejected');
  assert.equal(refusedMove.body.results[0].reason, 'insufficient-stock');
  const overrideMove = await push([{ ...change(moved), baseSeq: buySeq, stockTimelineOverride: true }]);
  assert.equal(overrideMove.body.results[0].status, 'applied');
});
