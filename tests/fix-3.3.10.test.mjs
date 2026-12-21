// 3.3.10: live restore died on a closing IndexedDB connection, and an invoice
// remaining did not name the return credit standing next to it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeIndexedDB } from './fixtures/fake-idb.mjs';
import { openDatabase, createDbAccess, SYNCED_STORES, SCHEMA_VERSION, isConnectionClosingError } from '../js/db.js';
import { createAppStore } from '../js/store.js';
import { buildBackupFile, importBackup } from '../js/backup.js';
import { documentRemaining, documentReturnCredit } from '../js/domain/ledger.js';
import { buildInvoicePlan } from '../js/docs/documents.js';

const line = (unitPrice) => [{ itemId: 'i1', qty3: 1000, unit: 'k', unitPrice, discountType: 'amount', discountValue: 0 }];
const doc = (overrides) => ({
  deletedAt: null, status: 'posted', division: 'meds', partyId: 'p1', paidNow: 0, lines: line(10000), ...overrides,
});
const textsOf = (plan) => plan.pages.flatMap((page) => page.ops.filter((op) => op.type === 'text').map((op) => op.text));

async function seededBook(name) {
  const factory = createFakeIndexedDB();
  const raw = await openDatabase({ factory, name });
  const db = createDbAccess(raw, { factory, name });
  const store = createAppStore({ db, deviceId: 'dev-310', userId: 'owner-310' });
  await store.ensureMeta();
  const customer = await store.create('parties', { division: 'meds', name: 'عميل 310', isCustomer: true, isSupplier: false });
  const data = {};
  for (const storeName of SYNCED_STORES) data[storeName] = await db.getAll(storeName);
  const file = buildBackupFile({ data, createdAt: '2026-12-21T00:00:00.000Z', schemaVersion: SCHEMA_VERSION });
  return { factory, raw, db, store, customer, file };
}

test('restore survives the browser closing the app connection underneath it', async () => {
  const { raw, db, store, file } = await seededBook('restore-closing');
  // The live failure: Chrome force-closed the one held connection (SW update /
  // versionchange), and every later transaction threw «connection is closing»
  // until a manual reload. Simulate that close, then restore twice in a row.
  raw.close();
  const first = await importBackup({
    dbAccess: db, store, backupDatabase: null,
    parsed: JSON.parse(JSON.stringify(file)), userId: 'owner-310', deviceId: 'dev-310',
  });
  assert.equal(first.ok, true);
  const second = await importBackup({
    dbAccess: db, store, backupDatabase: null,
    parsed: JSON.parse(JSON.stringify(file)), userId: 'owner-310', deviceId: 'dev-310',
  });
  assert.equal(second.ok, true);
  assert.equal((await db.getAll('parties')).filter((row) => !row.deletedAt).length, 1);
  assert.equal(isConnectionClosingError(new Error("Failed to execute 'transaction' on 'IDBDatabase': The database connection is closing.")), true);
});

test('a corrupt backup is refused and changes nothing, even after a closed connection', async () => {
  const { raw, db, store, file } = await seededBook('restore-corrupt');
  const before = (await db.getAll('parties')).length;
  const corrupt = JSON.parse(JSON.stringify(file));
  delete corrupt.data.documents;
  raw.close();
  const result = await importBackup({
    dbAccess: db, store, backupDatabase: null,
    parsed: corrupt, userId: 'owner-310', deviceId: 'dev-310',
  });
  assert.equal(result.ok, false);
  assert.equal((await db.getAll('parties')).length, before);
});

test('invoice remaining names linked and unallocated return credit, balances untouched', () => {
  // Live numbers: sale 205.00, paidNow 55, collection 40 allocated -> remaining
  // 110.00; unlinked return 51.25 refunded 20 -> credit 31.25; party 78.75.
  const sale = doc({ id: 's1', type: 'sale', number: 'MD-S-A-0002', date: '2026-12-21', lines: line(20500), paidNow: 5500 });
  const unlinked = doc({ id: 'r1', type: 'saleReturn', number: 'MD-SR-A-0002', date: '2026-12-21', lines: line(5125), paidNow: 2000, sourceDocumentId: null });
  const linked = doc({ id: 'r2', type: 'saleReturn', number: 'MD-SR-A-0003', date: '2026-12-21', lines: line(1000), paidNow: 250, sourceDocumentId: 's1' });
  const deleted = doc({ id: 'r3', type: 'saleReturn', date: '2026-12-21', lines: line(9999), deletedAt: '2026-12-21T00:00:00Z' });
  const otherParty = doc({ id: 'r4', type: 'saleReturn', partyId: 'p2', date: '2026-12-21', lines: line(7777) });
  const payments = [{
    id: 'pay1', partyId: 'p1', role: 'customer', direction: 'in', amount: 4000, discount: 0,
    date: '2026-12-21', allocations: [{ documentId: 's1', amount: 4000 }],
  }];
  const documents = [sale, unlinked, linked, deleted, otherParty];
  assert.equal(documentRemaining(sale, payments).remaining, 11000);
  assert.deepEqual(documentReturnCredit(sale, documents, payments), { linked: 750, unallocated: 3125 });

  const plan = buildInvoicePlan({
    document: sale,
    party: { name: 'عميل أدوية' },
    items: [{ id: 'i1', name: 'دواء' }],
    settings: { public: { businessName: 'نمو' } },
    balance: { previous: 0, current: 15000 },
    allocated: 4000,
    returnCredit: documentReturnCredit(sale, documents, payments),
  });
  const texts = textsOf(plan).join('\n');
  assert.match(texts, /المتبقي/);
  assert.match(texts, /مرتجعات مرتبطة بهذه الفاتورة/);
  assert.match(texts, /صافي المستحق بعد المرتجعات المرتبطة/);
  assert.match(texts, /مرتجعات غير مخصصة للعميل/);

  // Purchase side mirrors it with supplier wording.
  const purchase = doc({ id: 'pur1', type: 'purchase', division: 'feed', lines: line(30000), paidNow: 10000 });
  const purchaseReturn = doc({ id: 'pr1', type: 'purchaseReturn', division: 'feed', lines: line(5000), paidNow: 1000 });
  assert.deepEqual(documentReturnCredit(purchase, [purchase, purchaseReturn], []), { linked: 0, unallocated: 4000 });
});
