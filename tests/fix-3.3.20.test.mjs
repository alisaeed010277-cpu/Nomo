// 3.3.20: one item, one line per document (owner's decision, 2026-12-22).
// The same item may never repeat inside a single invoice — not even with a
// different expiry/lot; the other expiry goes on a separate invoice. Enforced
// in validateDocument (editor create/edit) and again inside the write
// transaction on every store save path, so no caller can bypass it.
import test from 'node:test';
import assert from 'node:assert/strict';

try {
  await import('fake-indexeddb/auto');
} catch {
  test('fix-3.3.20 needs fake-indexeddb', { skip: 'fake-indexeddb is not installed' }, () => {});
}

import { openDatabase, createDbAccess } from '../js/db.js';
import { createAppStore, validateDocument } from '../js/store.js';
import { t } from '../js/i18n/ar.js';

let counter = 0;
async function freshStore() {
  counter += 1;
  const raw = await openDatabase({ name: `ptTest-3320-${counter}` });
  const db = createDbAccess(raw);
  const store = createAppStore({ db, deviceId: 'dev-1', userId: 'user-1', clock: () => '2026-12-22T09:00:00.000Z' });
  for (const [id, name] of [['med1', 'مضاد حيوي'], ['med2', 'فيتامين']]) {
    await db.put('items', {
      id, division: 'meds', name, baseUnit: 'عبوة', rev: 1,
      altUnits: [], tracksStock: true, attrs: {},
    });
  }
  await db.put('parties', { id: 'sup1', division: 'meds', name: 'مورد أدوية', isSupplier: true, isCustomer: false, rev: 1 });
  await db.put('parties', { id: 'cus1', division: 'meds', name: 'عميل أدوية', isSupplier: false, isCustomer: true, rev: 1 });
  await db.put('settings', { id: 'private' });
  return { store, db };
}

const line = (itemId, qty3, expiry) => ({
  itemId, qty3, unit: 'عبوة', unitPrice: 5000,
  discountType: 'amount', discountValue: 0, expiry: expiry || '',
});

const doc = (type, partyId, lines) => ({
  type, division: 'meds', partyId, date: '2026-12-22', dueDate: '2026-12-22',
  paidNow: 0, paidMethod: 'cash', invoiceDiscount: { type: 'amount', value: 0 },
  lines,
});

const duplicateError = (error) => {
  assert.equal(error.code, 'validation.documentInvalid');
  const dup = error.details.errors.find((row) => row.code === 'validation.duplicateItemLine');
  assert.ok(dup, 'duplicate error present');
  assert.equal(dup.params.item, 'مضاد حيوي', 'message names the repeated item');
  assert.match(t(dup.code, dup.params), /مضاد حيوي.*مكرر.*فاتورة منفصلة/);
  return true;
};

test('same item twice with two different expiries is refused and nothing is saved', async () => {
  const { store, db } = await freshStore();
  await assert.rejects(
    () => store.createDocument(doc('purchase', 'sup1', [
      line('med1', 10000, '2027-06-30'),
      line('med1', 5000, '2028-01-31'),
    ])),
    duplicateError,
  );
  assert.equal((await db.getAll('documents')).length, 0, 'no document persisted');
  assert.equal((await db.getAll('outbox')).filter((row) => row.store === 'documents').length, 0, 'no outbox row');
});

test('two different items in one invoice save normally', async () => {
  const { store, db } = await freshStore();
  const buy = await store.createDocument(doc('purchase', 'sup1', [
    line('med1', 10000, '2027-06-30'),
    line('med2', 4000, '2027-03-31'),
  ]));
  assert.match(buy.record.number, /^MD-P-/);
  assert.equal(buy.record.lines.length, 2);
  assert.equal((await db.getAll('documents')).length, 1);
});

test('editing an existing invoice to add a repeated item is refused, original untouched', async () => {
  const { store, db } = await freshStore();
  const buy = await store.createDocument(doc('purchase', 'sup1', [line('med1', 10000, '2027-06-30')]));
  await assert.rejects(
    () => store.updateDocument(buy.record.id, {
      lines: [line('med1', 10000, '2027-06-30'), line('med1', 2000, '2028-01-31')],
    }),
    duplicateError,
  );
  const stored = await db.get('documents', buy.record.id);
  assert.equal(stored.lines.length, 1, 'stored invoice unchanged');
  assert.equal(stored.rev, buy.record.rev, 'no revision consumed by the refused edit');
});

test('every document type refuses a repeated item in validation', async () => {
  const { db } = await freshStore();
  const items = await db.getAll('items');
  const parties = await db.getAll('parties');
  const cases = [
    ['sale', 'cus1'], ['purchase', 'sup1'], ['saleReturn', 'cus1'],
    ['purchaseReturn', 'sup1'], ['compensation', 'cus1'], ['purchaseCredit', 'sup1'],
  ];
  for (const [type, partyId] of cases) {
    const validation = validateDocument(
      doc(type, partyId, [line('med1', 1000, '2027-06-30'), line('med1', 1000, '2028-01-31')]),
      { items, parties },
    );
    assert.equal(validation.ok, false, `${type} refused`);
    assert.ok(
      validation.errors.some((row) => row.code === 'validation.duplicateItemLine' && row.params.item === 'مضاد حيوي'),
      `${type} names the item`,
    );
  }
});

test('generic store create and conflict restore cannot bypass the rule', async () => {
  const { store, db } = await freshStore();
  await assert.rejects(
    () => store.create('documents', {
      ...doc('purchase', 'sup1', [line('med1', 1000, '2027-06-30'), line('med1', 1000, '2028-01-31')]),
      number: 'MD-P-A-0099', status: 'posted',
    }),
    duplicateError,
  );
  const buy = await store.createDocument(doc('purchase', 'sup1', [line('med1', 10000, '2027-06-30')]));
  await assert.rejects(
    () => store.restoreConflictVersion('documents', buy.record.id, {
      ...buy.record,
      lines: [line('med1', 10000, '2027-06-30'), line('med1', 1000, '2028-01-31')],
    }),
    duplicateError,
  );
  assert.equal((await db.getAll('documents')).length, 1, 'only the clean invoice exists');
});

test('a historical invoice with a repeat can still be deleted, and fixed by merging lines', async () => {
  const { store, db } = await freshStore();
  // Written directly, as a pre-3.3.20 invoice already in the book would be.
  await db.put('documents', {
    id: 'old1', type: 'purchase', division: 'meds', partyId: 'sup1',
    date: '2026-12-01', dueDate: '2026-12-01', number: 'MD-P-A-0001', status: 'posted',
    paidNow: 0, paidMethod: 'cash', invoiceDiscount: { type: 'amount', value: 0 },
    lines: [
      { ...line('med1', 10000, '2027-06-30'), index: 0 },
      { ...line('med1', 5000, '2028-01-31'), index: 1 },
    ],
    rev: 1, createdAt: '2026-12-01T09:00:00.000Z', updatedAt: '2026-12-01T09:00:00.000Z',
    createdBy: 'user-1', updatedBy: 'user-1', deviceId: 'dev-1', deletedAt: null,
  });
  // Editing it while the repeat remains is refused with the item named…
  await assert.rejects(
    () => store.updateDocument('old1', { notes: 'تعديل' }),
    duplicateError,
  );
  // …merging the two lines into one saves…
  const fixed = await store.updateDocument('old1', { lines: [line('med1', 15000, '2027-06-30')] });
  assert.equal(fixed.record.lines.length, 1);
  // …and deleting a repeated historical invoice is never blocked.
  await db.put('documents', {
    id: 'old2', type: 'purchase', division: 'meds', partyId: 'sup1',
    date: '2026-12-02', dueDate: '2026-12-02', number: 'MD-P-A-0002', status: 'posted',
    paidNow: 0, paidMethod: 'cash', invoiceDiscount: { type: 'amount', value: 0 },
    lines: [
      { ...line('med1', 1000, '2027-06-30'), index: 0 },
      { ...line('med1', 1000, '2028-01-31'), index: 1 },
    ],
    rev: 1, createdAt: '2026-12-02T09:00:00.000Z', updatedAt: '2026-12-02T09:00:00.000Z',
    createdBy: 'user-1', updatedBy: 'user-1', deviceId: 'dev-1', deletedAt: null,
  });
  const tombstone = await store.deleteDocument('old2', '55');
  assert.ok(tombstone.deletedAt, 'historical repeat deleted normally');
});
