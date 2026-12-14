// Backup round trip: export, wipe, import, compare every source store.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeIndexedDB } from './fixtures/fake-idb.mjs';
import { openDatabase, createDbAccess, SYNCED_STORES, SCHEMA_VERSION } from '../js/db.js';
import { createAppStore } from '../js/store.js';
import { buildBackupFile, validateBackupFile, importBackup, checksumOf, assertSafeReplace, countRecords, localDayOf, snapshotDay, shouldRunAutoBackup } from '../js/backup.js';

async function seed(store) {
  const cash = await store.create('accounts', { name: 'خزنة', kind: 'cash', scope: 'shared', division: 'shared', openingBalance: 50000, active: true });
  const supplier = await store.create('parties', { division: 'feed', name: 'مورد العلف', isCustomer: false, isSupplier: true });
  const customer = await store.create('parties', { division: 'feed', name: 'مزرعة النور', isCustomer: true, isSupplier: false, phone: '0100' });
  const item = await store.create('items', { division: 'feed', name: 'علف بادي', baseUnit: 'كيلو', altUnits: [], defaultSalePrice: 2500, defaultCost: 2000, tracksStock: true, attrs: {} });
  await store.createDocument({
    type: 'purchase', division: 'feed', partyId: supplier.id, date: '2026-12-01', dueDate: '',
    lines: [{ itemId: item.id, qty3: 10000, unit: 'كيلو', unitPrice: 2000, discountType: 'amount', discountValue: 0 }],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '',
  });
  await store.createDocument({
    type: 'sale', division: 'feed', partyId: customer.id, date: '2026-12-02', dueDate: '2026-12-20',
    lines: [{ itemId: item.id, qty3: 4000, unit: 'كيلو', unitPrice: 2500, discountType: 'amount', discountValue: 0 }],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 1000000, paidAccountId: cash.id, notes: 'دفعة مقدمة',
  });
  await store.create('payments', { division: 'feed', partyId: customer.id, role: 'customer', direction: 'in', amount: 500000, discount: 0, accountId: cash.id, method: 'cash', date: '2026-12-03', note: '', allocations: [] });
  await store.create('expenses', { scope: 'shared', category: 'إيجار', amount: 400000, date: '2026-12-01', accountId: cash.id, note: '', recurringTemplateId: null });
  await store.create('allocationPolicies', { scope: 'default', method: 'equal', basisPoints: null, effectiveFrom: '2026-12-01' });
  return { cash, supplier, customer, item };
}

function normalise(records) {
  return records
    .map((row) => {
      const copy = { ...row };
      delete copy.updatedAt;
      delete copy.updatedBy;
      delete copy.deviceId;
      delete copy.rev;
      return copy;
    })
    .sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1));
}

test('export, wipe and import restore every source store', async () => {
  const factory = createFakeIndexedDB();
  const raw = await openDatabase({ factory, name: 'roundtrip' });
  const db = createDbAccess(raw);
  const store = createAppStore({ db, deviceId: 'dev-1', userId: 'owner-1' });
  await store.ensureMeta();
  await seed(store);

  const before = {};
  for (const storeName of SYNCED_STORES) before[storeName] = await db.getAll(storeName);

  const file = buildBackupFile({ data: before, createdAt: '2026-12-13T00:00:00.000Z', schemaVersion: SCHEMA_VERSION });
  const validation = validateBackupFile(file);
  assert.equal(validation.ok, true);
  assert.ok(validation.counts.documents >= 2);

  for (const storeName of SYNCED_STORES) await db.clear(storeName);
  assert.equal((await store.counts()).documents, 0);

  const result = await importBackup({
    dbAccess: db,
    store,
    backupDatabase: null,
    parsed: JSON.parse(JSON.stringify(file)),
    userId: 'owner-1',
    deviceId: 'dev-1',
    clock: () => '2026-12-13T10:00:00.000Z',
  });
  assert.equal(result.ok, true);

  // M2: a backup must never carry the local quick-unlock PIN, so the settings row comes
  // back without it. Everything else must match exactly.
  assert.ok(file.data.settings.every((row) => row.quickUnlock === undefined), 'no quick-unlock secret in the file');
  const withoutSecret = (rows) => rows.map((row) => {
    const copy = { ...row };
    delete copy.quickUnlock;
    return copy;
  });
  for (const storeName of SYNCED_STORES) {
    const after = await db.getAll(storeName);
    if (storeName === 'auditLog') {
      // The import itself writes one audit row; every other row must match.
      const imported = after.filter((row) => row.action === 'import');
      assert.equal(imported.length, 1);
      assert.deepEqual(normalise(after.filter((row) => row.action !== 'import')), normalise(before[storeName]));
      continue;
    }
    assert.deepEqual(normalise(after), normalise(withoutSecret(before[storeName])), `store ${storeName} must round-trip`);
  }
  const derived = await store.derived();
  assert.equal(derived.stock.itemState.get((await store.list('items'))[0].id).qty3, 6000);
});

test('a corrupted checksum is rejected', () => {
  const data = { parties: [{ id: 'p1', name: 'x' }] };
  const file = buildBackupFile({ data });
  file.data.parties[0].name = 'y';
  const validation = validateBackupFile(file);
  assert.equal(validation.ok, false);
  assert.ok(validation.errors.includes('backup.checksumMismatch'));
});

test('importing an empty payload over existing data is blocked', () => {
  assert.throws(() => assertSafeReplace({ parties: 5, documents: 2 }, { parties: 0, documents: 0 }), /backup.emptyWriteBlocked/);
  assert.equal(assertSafeReplace({ parties: 0 }, { parties: 0 }), true);
});

test('import keeps the outbox so restored data syncs like normal edits', async () => {
  const factory = createFakeIndexedDB();
  const raw = await openDatabase({ factory, name: 'outbox-import' });
  const db = createDbAccess(raw);
  const store = createAppStore({ db, deviceId: 'dev-2', userId: 'owner-1' });
  await store.ensureMeta();
  await seed(store);
  const before = {};
  for (const storeName of SYNCED_STORES) before[storeName] = await db.getAll(storeName);
  const file = buildBackupFile({ data: before });
  for (const storeName of SYNCED_STORES) await db.clear(storeName);
  await db.clear('outbox');
  await importBackup({ dbAccess: db, store, backupDatabase: null, parsed: file, userId: 'owner-1', deviceId: 'dev-2' });
  const pending = await store.pendingChangeCount();
  const counts = countRecords(before);
  // +1 for the import's own audit row, which is queued like every other audit row.
  const expected = Object.values(counts).reduce((sum, value) => sum + value, 0) + 1;
  assert.equal(pending, expected);
});

test('checksum is stable regardless of key order', () => {
  const a = { b: 1, a: [{ y: 2, x: 1 }] };
  const b = { a: [{ x: 1, y: 2 }], b: 1 };
  assert.equal(checksumOf(a), checksumOf(b));
});

test('«once per day» compares local days, not the first ten characters of a UTC stamp', () => {
  // Cairo is UTC+2. A backup taken at 00:30 local is stamped 22:30Z on the PREVIOUS day; the
  // old guard read that as yesterday and fired again on every open until 02:00 local.
  const CAIRO = -120;
  const at0030 = '2026-12-14T22:30:00.000Z';
  assert.equal(localDayOf(at0030, CAIRO), '2026-12-15');
  assert.equal(shouldRunAutoBackup(at0030, '2026-12-15', CAIRO), false, 'already backed up today');
  assert.equal(shouldRunAutoBackup(at0030, '2026-12-16', CAIRO), true, 'a new day runs it again');
  // and the plain evening case still works
  assert.equal(shouldRunAutoBackup('2026-12-14T19:00:00.000Z', '2026-12-15', CAIRO), true);

  // a zone behind UTC has the mirror problem, in the evening
  const NEW_YORK = 300;
  const at2100 = '2026-12-15T02:00:00.000Z';
  assert.equal(localDayOf(at2100, NEW_YORK), '2026-12-14');
  assert.equal(shouldRunAutoBackup(at2100, '2026-12-14', NEW_YORK), false);

  // the day stored on the snapshot wins, and an older snapshot without one still resolves
  assert.equal(snapshotDay({ kind: 'daily', day: '2026-12-15', at: at0030 }), '2026-12-15');
  assert.equal(snapshotDay({ kind: 'daily', at: '2026-12-15T09:00:00.000Z' }), '2026-12-15');
  assert.equal(snapshotDay(null), '');
});
