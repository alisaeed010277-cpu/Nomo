// Boot and write-path tests against a fake IndexedDB: base fields, numbering, audit, outbox.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeIndexedDB } from './fixtures/fake-idb.mjs';
import { openDatabase, createDbAccess, SCHEMA_VERSION } from '../js/db.js';
import { createAppStore, validateDocument } from '../js/store.js';

async function bootStore(name = 'boot') {
  const factory = createFakeIndexedDB();
  const raw = await openDatabase({ factory, name });
  const db = createDbAccess(raw);
  const store = createAppStore({ db, deviceId: 'dev-1', userId: 'owner-1' });
  await store.ensureMeta();
  return { store, db, factory, raw };
}

test('an empty database boots with defaults and meta', async () => {
  const { store } = await bootStore();
  const settings = await store.settings();
  assert.equal('digits' in settings.private, false);
  assert.ok(settings.public.businessName.length > 0);
  assert.equal(await store.getMeta('schemaVersion'), SCHEMA_VERSION);
  assert.equal(await store.getMeta('hasSyncedBefore'), false);
  const counts = await store.counts();
  assert.equal(counts.parties, 0);
});

test('records get base fields, revisions, audit rows and outbox rows', async () => {
  const { store } = await bootStore('fields');
  const party = await store.create('parties', {
    division: 'feed', name: 'أحمد علي', phone: '0100', isCustomer: true, isSupplier: false, linkGroupId: null,
  });
  assert.ok(party.id);
  assert.equal(party.rev, 1);
  assert.equal(party.createdBy, 'owner-1');
  assert.equal(party.deviceId, 'dev-1');
  assert.equal(party.deletedAt, null);
  assert.ok(party.createdAt);

  const updated = await store.update('parties', party.id, { phone: '0111' });
  assert.equal(updated.rev, 2);
  assert.equal(updated.createdAt, party.createdAt);
  assert.equal(updated.phone, '0111');

  const audit = await store.db.getAll('auditLog');
  assert.equal(audit.length, 2);
  assert.deepEqual(audit.map((row) => row.action).sort(), ['create', 'update']);
  assert.ok(audit.find((row) => row.action === 'update').before);

  // M2: the audit rows are queued too (audit is append-only and must sync). The queue keeps
  // ONE row per record — the update replaced the create for the party — so it holds the party,
  // its two audit rows: three records, never four rows for the same record.
  assert.equal(await store.pendingChangeCount(), 3);
});

test('soft delete keeps the record as a tombstone and hides it from queries', async () => {
  const { store } = await bootStore('delete');
  const party = await store.create('parties', { division: 'feed', name: 'طرف', isCustomer: true, isSupplier: false });
  await store.remove('parties', party.id);
  assert.equal(await store.get('parties', party.id), null);
  const all = await store.list('parties', { includeDeleted: true });
  assert.equal(all.length, 1);
  assert.ok(all[0].deletedAt);
  const audit = await store.db.getAll('auditLog');
  assert.ok(audit.some((row) => row.action === 'delete'));
});

test('document numbers are gap-free per division and type', async () => {
  const { store } = await bootStore('numbers');
  const party = await store.create('parties', { division: 'feed', name: 'عميل', isCustomer: true, isSupplier: false });
  const item = await store.create('items', {
    division: 'feed', name: 'علف بادي', baseUnit: 'كيلو', altUnits: [{ name: 'شيكارة', factor: 50 }],
    defaultSalePrice: 2200, defaultCost: 1900, minStock: 0, tracksStock: true, active: true, attrs: { packWeightKg: 50 },
  });
  // Stock first: selling without stock is refused since 3.3.6, so the numbering
  // check buys two kilos before it sells them one at a time.
  const supplier = await store.create('parties', { division: 'feed', name: 'مورد', isCustomer: false, isSupplier: true });
  await store.createDocument({
    type: 'purchase', division: 'feed', partyId: supplier.id, date: '2026-11-30', dueDate: '',
    lines: [{ itemId: item.id, qty3: 2000, unit: 'كيلو', unitPrice: 1900, discountType: 'amount', discountValue: 0 }],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '',
  });
  const makeSale = () => store.createDocument({
    type: 'sale', division: 'feed', partyId: party.id, date: '2026-12-01', dueDate: '',
    lines: [{ itemId: item.id, qty3: 1000, unit: 'كيلو', unitPrice: 2200, discountType: 'amount', discountValue: 0 }],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '',
  });
  const first = await makeSale();
  const second = await makeSale();
  const purchase = await store.createDocument({
    type: 'purchase', division: 'feed', partyId: supplier.id,
    date: '2026-12-02', dueDate: '',
    lines: [{ itemId: item.id, qty3: 1000, unit: 'كيلو', unitPrice: 1900, discountType: 'amount', discountValue: 0 }],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '',
  });
  assert.equal(first.record.number, 'FD-S-A-0001');
  assert.equal(second.record.number, 'FD-S-A-0002');
  assert.equal(purchase.record.number, 'FD-P-A-0002');
  assert.equal(first.record.status, 'posted');
});

test('immutable document fields cannot be changed by an edit', async () => {
  const { store } = await bootStore('immutable');
  const party = await store.create('parties', { division: 'chicks', name: 'عميل', isCustomer: true, isSupplier: false });
  const item = await store.create('items', { division: 'chicks', name: 'كتكوت', baseUnit: 'كتكوت', altUnits: [], defaultSalePrice: 1800, defaultCost: 1500, tracksStock: true, attrs: {} });
  const supplier = await store.create('parties', { division: 'chicks', name: 'مورد', isCustomer: false, isSupplier: true });
  await store.createDocument({
    type: 'purchase', division: 'chicks', partyId: supplier.id, date: '2026-11-30', dueDate: '',
    lines: [{ itemId: item.id, qty3: 1000, unit: 'كتكوت', unitPrice: 1500, discountType: 'amount', discountValue: 0 }],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '',
  });
  const created = await store.createDocument({
    type: 'sale', division: 'chicks', partyId: party.id, date: '2026-12-01', dueDate: '',
    lines: [{ itemId: item.id, qty3: 1000, unit: 'كتكوت', unitPrice: 1800, discountType: 'amount', discountValue: 0 }],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '',
  });
  const updated = await store.updateDocument(created.record.id, {
    number: 'HACKED', division: 'feed', type: 'purchase', notes: 'ملاحظة',
  });
  assert.equal(updated.record.number, 'CH-S-A-0001');
  assert.equal(updated.record.division, 'chicks');
  assert.equal(updated.record.type, 'sale');
  assert.equal(updated.record.notes, 'ملاحظة');
});

test('meds purchases require lot and expiry, but legacy edits are only warned', async () => {
  const { store } = await bootStore('lots');
  const supplier = await store.create('parties', { division: 'meds', name: 'شركة الشفاء', isCustomer: false, isSupplier: true });
  const item = await store.create('items', { division: 'meds', name: 'أموكسيسيلين', baseUnit: 'عبوة', altUnits: [], defaultSalePrice: 6000, defaultCost: 4500, tracksStock: true, attrs: {} });
  const base = {
    type: 'purchase', division: 'meds', partyId: supplier.id, date: '2026-12-01', dueDate: '',
    lines: [{ itemId: item.id, qty3: 1000, unit: 'عبوة', unitPrice: 4500, discountType: 'amount', discountValue: 0 }],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '',
  };
  await assert.rejects(() => store.createDocument(base), (error) => error.code === 'validation.documentInvalid');
  const validation = validateDocument(base, { items: [item], parties: [supplier], options: { allowMissingLot: true } });
  assert.equal(validation.ok, true);
  assert.equal(validation.warnings.length, 1);
  const ok = await store.createDocument({ ...base, lines: [{ ...base.lines[0], lotNo: 'L1', expiry: '2027-01-01' }] });
  assert.equal(ok.record.number, 'MD-P-A-0001');
});

test('derived data rebuilds stock and balances from documents', async () => {
  const { store } = await bootStore('derived');
  const cash = await store.create('accounts', { name: 'خزنة', kind: 'cash', scope: 'shared', division: 'shared', openingBalance: 100000, active: true });
  const supplier = await store.create('parties', { division: 'feed', name: 'مورد', isCustomer: false, isSupplier: true });
  const customer = await store.create('parties', { division: 'feed', name: 'عميل', isCustomer: true, isSupplier: false });
  const item = await store.create('items', { division: 'feed', name: 'علف', baseUnit: 'كيلو', altUnits: [], defaultSalePrice: 2500, defaultCost: 2000, tracksStock: true, attrs: {} });
  await store.createDocument({
    type: 'purchase', division: 'feed', partyId: supplier.id, date: '2026-12-01', dueDate: '',
    lines: [{ itemId: item.id, qty3: 10000, unit: 'كيلو', unitPrice: 2000, discountType: 'amount', discountValue: 0 }],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '',
  });
  await store.createDocument({
    type: 'sale', division: 'feed', partyId: customer.id, date: '2026-12-02', dueDate: '',
    lines: [{ itemId: item.id, qty3: 4000, unit: 'كيلو', unitPrice: 2500, discountType: 'amount', discountValue: 0 }],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '',
  });
  const derived = await store.derived();
  const stock = derived.stock.itemState.get(item.id);
  assert.equal(stock.qty3, 6000);
  assert.equal(stock.valuePiasters, 12000);
  const balances = derived.partyBalances;
  assert.equal(balances.get(customer.id).customer, 10000);
  assert.equal(balances.get(supplier.id).supplier, 20000);
  const accountEntry = derived.accountBalances.accounts.get(cash.id);
  assert.equal(accountEntry.balance, 100000);
});

test('invalid records are rejected before they reach the database', async () => {
  const { store } = await bootStore('invalid');
  await assert.rejects(() => store.create('parties', { division: 'feed', name: '' }), (error) => error.code === 'validation.partyNameRequired');
  await assert.rejects(() => store.create('parties', { division: 'nope', name: 'x', isCustomer: true }), (error) => error.code === 'validation.divisionRequired');
  await assert.rejects(() => store.create('transfers', { fromAccountId: 'a', toAccountId: 'a', amount: 100 }), (error) => error.code === 'validation.transferSameAccount');
});

test('one queue row per record: a second write replaces the first, so no older body can follow', async () => {
  const { store } = await bootStore('one-row');
  const party = await store.create('parties', { division: 'feed', name: 'أحمد', isCustomer: true, isSupplier: false });
  await store.update('parties', party.id, { phone: '0111' });
  await store.update('parties', party.id, { phone: '0222' });
  const outbox = await store.db.getAll('outbox');
  const rows = outbox.filter((row) => row.store === 'parties');
  assert.equal(rows.length, 1, 'three writes, one queued row');
  assert.equal(rows[0].body.phone, '0222', 'and it carries the newest body');
  assert.equal(rows[0].id, `parties\u0000${party.id}`, 'the row is keyed by the record');
});

test('a brand-new device is pristine, not empty, and its defaults can be cleared cleanly', async () => {
  const { store } = await bootStore('pristine');
  const seeded = await store.seedDefaults({});
  assert.equal(seeded.created, 2);
  assert.equal(await store.isEmpty(), false, 'the seeded accounts are real rows');
  assert.equal(await store.isPristineDefaults(), true, 'but they are only the untouched defaults');

  const cleared = await store.clearPristineDefaults();
  assert.deepEqual(cleared, { accounts: 2, auditRows: 2, queueRows: 4 });
  assert.equal((await store.db.getAll('accounts')).length, 0);
  assert.equal((await store.db.getAll('auditLog')).length, 0);
  assert.equal((await store.db.getAll('outbox')).length, 0, 'nothing left to push over the server\'s own accounts');
  assert.equal(await store.pendingChangeCount(), 0);
  assert.equal(await store.isEmpty(), true);
});

test('one real business row, or a changed default, makes the device not pristine', async () => {
  const a = await bootStore('pristine-party');
  await a.store.seedDefaults({});
  assert.equal(await a.store.isPristineDefaults(), true);
  await a.store.create('parties', { division: 'feed', name: 'أحمد علي', isCustomer: true, isSupplier: false });
  assert.equal(await a.store.isPristineDefaults(), false, 'a party is his data, so the warning must stay');

  const b = await bootStore('pristine-balance');
  await b.store.seedDefaults({});
  const accounts = await b.store.list('accounts');
  await b.store.update('accounts', accounts[0].id, { openingBalance: 1500 });
  assert.equal(await b.store.isPristineDefaults(), false, 'an opening balance is money he typed');

  const c = await bootStore('pristine-third');
  await c.store.seedDefaults({});
  await c.store.create('accounts', { name: 'بنك القاهرة', kind: 'bank', scope: 'shared', division: 'shared', openingBalance: 0, active: true });
  assert.equal(await c.store.isPristineDefaults(), false, 'a third account is his data');

  // an account he renamed keeps the seeded name's slot but its rev moved on
  const d = await bootStore('pristine-renamed');
  await d.store.seedDefaults({});
  const own = await d.store.list('accounts');
  await d.store.update('accounts', own[1].id, { name: 'بنك مصر - فرع العاشر' });
  assert.equal(await d.store.isPristineDefaults(), false, 'a renamed account is his data');
});

test('pairing cleans only untouched defaults and atomically records the linked identity', async () => {
  const { store, db } = await bootStore('pair-clean');
  await store.seedDefaults();
  assert.equal(await store.preparePairing(), true);
  assert.equal((await db.getAll('accounts')).length, 2, 'preflight must not write');
  const session = { userId: 'test-owner', workspaceId: 'test-workspace', deviceId: 'paired-b', deviceCode: 'B' };
  assert.equal(await store.preparePairing(session, 'http://localhost:1234'), true);
  assert.deepEqual((await db.get('meta', 'syncSession')).value, session);
  assert.equal((await db.getAll('outbox')).length, 0);
  assert.equal((await db.getAll('auditLog')).length, 0);
  assert.equal((await db.getAll('accounts')).length, 0);
  assert.equal(await store.preparePairing(), false, 'existing links cannot be replaced');
});

test('pairing blocks real data or tombstones added since preflight, without deleting or merging', async () => {
  const { store, db } = await bootStore('pair-dirty');
  await store.seedDefaults();
  assert.equal(await store.preparePairing(), true);
  const party = await store.create('parties', { division: 'feed', name: 'fixture', isCustomer: true });
  await store.remove('parties', party.id);
  const before = await db.readSnapshot(['accounts', 'parties', 'outbox', 'auditLog', 'meta']);
  assert.equal(await store.preparePairing({ workspaceId: 'blocked' }, 'http://localhost:1234'), false);
  assert.deepEqual(await db.readSnapshot(Object.keys(before)), before);
});
