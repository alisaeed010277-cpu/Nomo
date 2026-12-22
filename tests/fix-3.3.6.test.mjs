// Regression tests for 3.3.6 — the three defects the client reported on 2026-12-20:
//   1. product prices would not accept a fraction while typing;
//   2. «عدد الشكاير في الطن» / «وزن الشيكارة» would not accept the values typed into
//      them (whole numbers redisplayed as hundredths, fractions impossible);
//   3. a product could be sold without ever being bought or held in stock.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeIndexedDB } from './fixtures/fake-idb.mjs';
import { openDatabase, createDbAccess } from '../js/db.js';
import { createAppStore } from '../js/store.js';
import { parseScaled, parseMoney, lineTotal, displayFromScaled, displayWhileTyping } from '../js/domain/money.js';
import { toBaseQty3, fromBaseQty3, unitFactor } from '../js/domain/qty.js';
import { itemAltUnits } from '../js/config/divisions.js';
import { stockShortages } from '../js/domain/stock.js';
import { validateBody } from '../js/sync/rules.js';

/** Types text key by key into a numeric field, exactly as the input handler does. */
function typeInto(scale, text) {
  let shown = '';
  for (const ch of text) shown = displayWhileTyping(shown + ch, scale);
  return { shown, value: parseScaled(shown, scale) };
}

test('a fractional price can be typed key by key (the decimal point survives)', () => {
  assert.deepEqual(typeInto(2, '10.5'), { shown: '10.5', value: 1050 });
  assert.deepEqual(typeInto(2, '0.75'), { shown: '0.75', value: 75 });
  assert.deepEqual(typeInto(2, '1234.50'), { shown: '1,234.50', value: 123450 });
  assert.deepEqual(typeInto(2, '10.'), { shown: '10.', value: 1000 });
  assert.deepEqual(typeInto(2, '١٠٫٥'), { shown: '10.5', value: 1050 }, 'Arabic digits + Arabic decimal separator');
  assert.equal(parseMoney('10.5'), 1050);
  assert.equal(lineTotal(3000, 1050), 3150, '3 x 10.50 = 31.50 exactly, in piasters');
});

test('bags-per-ton and sack weight accept whole and fractional values alike', () => {
  assert.deepEqual(typeInto(3, '20'), { shown: '20', value: 20000 });
  assert.deepEqual(typeInto(3, '20.5'), { shown: '20.5', value: 20500 });
  assert.deepEqual(typeInto(3, '48.625'), { shown: '48.625', value: 48625 });
  assert.deepEqual(typeInto(0, '20'), { shown: '20', value: 20 }, 'scale-0 fields show integers, not hundredths');
  assert.equal(displayFromScaled(20, 0), '20');
  assert.equal(displayFromScaled(20500, 3), '20.5');
  assert.equal(displayFromScaled(1050, 2), '10.5');
});

test('a fractional bags-per-ton converts tons without truncation', () => {
  const item = {
    id: 'f', division: 'feed', name: 'علف', baseUnit: 'شيكارة', tracksStock: true,
    attrs: { bagsPerTon: 20.5, packWeightKg: 48.78 },
    altUnits: itemAltUnits('feed', { bagsPerTon: 20.5 }),
  };
  assert.deepEqual(item.altUnits, [{ name: 'طن', factor: 20.5 }]);
  assert.equal(unitFactor(item, 'طن'), 20.5);
  assert.equal(toBaseQty3(item, 1000, 'طن'), 20500, '1 ton = 20.5 sacks');
  assert.equal(toBaseQty3(item, 2000, 'طن'), 41000, '2 tons = 41 sacks');
  assert.equal(fromBaseQty3(item, 41000, 'طن'), 2000);
  assert.equal(toBaseQty3(item, 1500, 'شيكارة'), 1500, 'base unit unchanged');
});

test('sync rules accept a fractional alt-unit factor and fractional attrs', () => {
  const base = {
    id: 'item-1', division: 'feed', name: 'علف', nameNormalized: 'علف', baseUnit: 'شيكارة',
    altUnits: [{ name: 'طن', factor: 20.5 }],
    defaultSalePrice: 1050, defaultCost: 975, minStock: 0, tracksStock: true, active: true,
    attrs: { bagsPerTon: 20.5, packWeightKg: 48.78 },
    createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z',
    createdBy: 'user_1', updatedBy: 'user_1', deviceId: 'device_1', deletedAt: null, rev: 1,
  };
  assert.equal(validateBody('items', base).ok, true);
  assert.equal(validateBody('items', { ...base, altUnits: [{ name: 'طن', factor: -1 }] }).ok, false);
  assert.equal(validateBody('items', { ...base, altUnits: [{ name: 'طن', factor: 0 }] }).ok, false);
});

const feedItem = {
  id: 'f', division: 'feed', name: 'علف بادي', baseUnit: 'شيكارة', tracksStock: true,
  attrs: { bagsPerTon: 20.5 }, altUnits: [{ name: 'طن', factor: 20.5 }],
};
const doc = (id, type, lines) => ({ id, type, division: 'feed', date: '2026-12-20', lines });
const line = (qty3, unit = 'شيكارة') => ({ itemId: 'f', qty3, unit, unitPrice: 1050 });

test('stockShortages: no stock, oversell, aggregated lines and ton conversion', () => {
  const bought = [doc('p1', 'purchase', [line(41000)])]; // 41 sacks on hand
  assert.equal(stockShortages({ documents: [], items: [feedItem], candidate: doc('s', 'sale', [line(1000)]) }).length, 1, 'zero stock refuses');
  assert.deepEqual(stockShortages({ documents: bought, items: [feedItem], candidate: doc('s', 'sale', [line(41000)]) }), [], 'exactly the available quantity passes');
  const over = stockShortages({ documents: bought, items: [feedItem], candidate: doc('s', 'sale', [line(42000)]) });
  assert.equal(over.length, 1);
  assert.equal(over[0].availableQty3, 41000);
  assert.equal(over[0].requestedQty3, 42000);
  const split = stockShortages({ documents: bought, items: [feedItem], candidate: doc('s', 'sale', [line(30000), line(12000)]) });
  assert.equal(split.length, 1, 'two lines of the same item are aggregated');
  assert.equal(split[0].requestedQty3, 42000);
  assert.deepEqual(stockShortages({ documents: bought, items: [feedItem], candidate: doc('s', 'sale', [line(2000, 'طن')]) }), [], '2 tons = 41 sacks passes');
  assert.equal(stockShortages({ documents: bought, items: [feedItem], candidate: doc('s', 'sale', [line(2100, 'طن')]) }).length, 1, '2.1 tons = 43.05 sacks refuses');
});

test('stockShortages: edits, old negative books, returns and untracked items', () => {
  const bought = doc('p1', 'purchase', [line(10000)]);
  const original = doc('s1', 'sale', [line(10000)]);
  const book = [bought, original];
  assert.deepEqual(
    stockShortages({ documents: book, items: [feedItem], candidate: doc('s1', 'sale', [line(10000)]), original }),
    [], 're-saving the same quantity passes: its own quantity is available to the edit',
  );
  assert.equal(
    stockShortages({ documents: book, items: [feedItem], candidate: doc('s1', 'sale', [line(11000)]), original }).length,
    1, 'increasing beyond stock refuses',
  );
  // A book that already went negative before the rule: old data stands, a new sale is refused,
  // and editing the old invoice without increasing it still saves.
  const negativeBook = [doc('s0', 'sale', [line(5000)])];
  assert.equal(stockShortages({ documents: negativeBook, items: [feedItem], candidate: doc('s9', 'sale', [line(1000)]) }).length, 1);
  assert.deepEqual(
    stockShortages({ documents: negativeBook, items: [feedItem], candidate: doc('s0', 'sale', [line(5000)]), original: negativeBook[0] }),
    [],
  );
  assert.deepEqual(stockShortages({ documents: [], items: [feedItem], candidate: doc('r', 'saleReturn', [line(999000)]) }), [], 'returns are never refused');
  assert.deepEqual(stockShortages({ documents: [], items: [feedItem], candidate: doc('p', 'purchase', [line(1000)]) }), [], 'purchases are never refused');
  assert.equal(stockShortages({ documents: [], items: [feedItem], candidate: doc('c', 'compensation', [line(1000)]) }).length, 1, 'compensation takes stock out too');
  const untracked = { ...feedItem, tracksStock: false };
  assert.deepEqual(stockShortages({ documents: [], items: [untracked], candidate: doc('s', 'sale', [line(1000)]) }), [], 'explicitly untracked items are exempt');
});

async function bootStore(name) {
  const factory = createFakeIndexedDB();
  const raw = await openDatabase({ factory, name });
  const db = createDbAccess(raw);
  const store = createAppStore({ db, deviceId: 'dev-1', userId: 'owner-1' });
  await store.ensureMeta();
  return { store, db };
}

test('store: fractional item, buy, sell within stock, oversell refused with no trace', async () => {
  const { store, db } = await bootStore('fix336');
  const supplier = await store.create('parties', { division: 'feed', name: 'مورد', isCustomer: false, isSupplier: true });
  const customer = await store.create('parties', { division: 'feed', name: 'عميل', isCustomer: true, isSupplier: false });
  const cash = await store.create('accounts', { name: 'خزنة', kind: 'cash', scope: 'shared', division: 'shared', openingBalance: 0, active: true });
  const item = await store.create('items', {
    division: 'feed', name: 'علف بادي', baseUnit: 'شيكارة',
    altUnits: [{ name: 'طن', factor: 20.5 }],
    defaultSalePrice: 1050, defaultCost: 975, minStock: 0, tracksStock: true, active: true,
    attrs: { bagsPerTon: 20.5, packWeightKg: 48.78 },
  });
  const reread = await store.get('items', item.id);
  assert.equal(reread.defaultSalePrice, 1050, 'fractional sale price survives save/reopen');
  assert.equal(reread.attrs.bagsPerTon, 20.5);
  assert.equal(reread.attrs.packWeightKg, 48.78);

  const sale = (qty3, unit = 'شيكارة', paidNow = 0) => store.createDocument({
    type: 'sale', division: 'feed', partyId: customer.id, date: '2026-12-20', dueDate: '',
    lines: [{ itemId: item.id, qty3, unit, unitPrice: 1050 }],
    invoiceDiscount: { type: 'amount', value: 0 },
    paidNow, paidAccountId: paidNow ? cash.id : null, notes: '',
  });

  await assert.rejects(() => sale(1000), (error) => {
    assert.equal(error.code, 'validation.documentInvalid');
    assert.equal(error.details.errors[0].code, 'validation.insufficientStock');
    assert.match(error.details.errors[0].params.available, /0/);
    return true;
  }, 'selling before buying is refused');

  await store.createDocument({
    type: 'purchase', division: 'feed', partyId: supplier.id, date: '2026-12-20', dueDate: '',
    lines: [{ itemId: item.id, qty3: 2000, unit: 'طن', unitPrice: 20000 }],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '',
  });
  let derived = await store.derived();
  assert.equal(derived.stock.itemState.get(item.id).qty3, 41000, '2 tons at 20.5 = 41 sacks');

  const sold = await sale(3000, 'شيكارة', 3150);
  assert.equal((await store.documentTotals(sold.record)).total, 3150, '3 x 10.50');
  derived = await store.derived();
  assert.equal(derived.stock.itemState.get(item.id).qty3, 38000);

  const docsBefore = (await db.getAll('documents')).length;
  const outboxBefore = await store.pendingChangeCount();
  const balanceBefore = derived.partyBalances.get(customer.id).customer;
  await assert.rejects(() => sale(39000), /validation\.documentInvalid/, 'overselling the remaining 38 is refused');
  assert.equal((await db.getAll('documents')).length, docsBefore, 'no partial invoice was saved');
  assert.equal(await store.pendingChangeCount(), outboxBefore, 'nothing was queued for sync');
  derived = await store.derived();
  assert.equal(derived.stock.itemState.get(item.id).qty3, 38000, 'stock untouched by the refusal');
  assert.equal(derived.partyBalances.get(customer.id).customer, balanceBefore, 'customer balance untouched');

  // A legitimate edit passes; an edit beyond stock is refused and changes nothing.
  const edited = await store.updateDocument(sold.record.id, {
    lines: [{ itemId: item.id, qty3: 4000, unit: 'شيكارة', unitPrice: 1050 }],
  });
  assert.equal(edited.record.lines[0].qty3, 4000);
  await assert.rejects(
    () => store.updateDocument(sold.record.id, { lines: [{ itemId: item.id, qty3: 42000, unit: 'شيكارة', unitPrice: 1050 }] }),
    /validation\.documentInvalid/,
  );
  assert.equal((await store.get('documents', sold.record.id)).lines[0].qty3, 4000);

  // A sale return brings stock back and is never refused.
  await store.createDocument({
    type: 'saleReturn', division: 'feed', partyId: customer.id, date: '2026-12-20', dueDate: '',
    lines: [{ itemId: item.id, qty3: 1000, unit: 'شيكارة', unitPrice: 1050 }],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '',
  });
  derived = await store.derived();
  assert.equal(derived.stock.itemState.get(item.id).qty3, 38000, '41 - 4 + 1 = 38 sacks');
});

test('store: the negative-stock setting can no longer reopen the rule', async () => {
  const { store } = await bootStore('fix336-settings');
  assert.equal((await store.settings()).private.negativeStockAllowed, false);
  await store.saveSettings('private', { negativeStockAllowed: true });
  assert.equal((await store.settings()).private.negativeStockAllowed, false);
});

test('conflict restore: an oversold losing sale is refused with no trace, a covered one passes', async () => {
  const { store, db } = await bootStore('fix336-conflict-restore');
  const supplier = await store.create('parties', { division: 'feed', name: 'مورد', isCustomer: false, isSupplier: true });
  const customer = await store.create('parties', { division: 'feed', name: 'عميل', isCustomer: true, isSupplier: false });
  const cash = await store.create('accounts', { name: 'خزنة', kind: 'cash', scope: 'shared', division: 'shared', openingBalance: 0, active: true });
  const item = await store.create('items', {
    division: 'feed', name: 'علف تعارض', baseUnit: 'شيكارة',
    altUnits: [{ name: 'طن', factor: 20.5 }],
    defaultSalePrice: 1050, defaultCost: 975, minStock: 0, tracksStock: true, active: true,
    attrs: { bagsPerTon: 20.5, packWeightKg: 48.78 },
  });
  const document = (type, partyId, lines, paidNow = 0) => store.createDocument({
    type, division: 'feed', partyId, date: '2026-12-20', dueDate: '',
    lines, invoiceDiscount: { type: 'amount', value: 0 },
    paidNow, paidAccountId: paidNow ? cash.id : null, notes: '',
  });
  const sackLine = (qty3) => ({ itemId: item.id, qty3, unit: 'شيكارة', unitPrice: 1050 });

  await document('purchase', supplier.id, [sackLine(10000)]); // 10 sacks on hand
  const current = await document('sale', customer.id, [sackLine(4000)], 4200); // winner: 4, paid
  await document('sale', customer.id, [sackLine(5000)]); // another sale: 5, unpaid
  // On hand is 1, but the current version of the conflicted invoice already holds 4,
  // so a restore of that same invoice may take up to 5 — and no more.
  let derived = await store.derived();
  assert.equal(derived.stock.itemState.get(item.id).qty3, 1000);
  assert.equal(derived.partyBalances.get(customer.id).customer, 5250);
  assert.equal(derived.accountBalances.accounts.get(cash.id).balance, 4200);
  const docsBefore = (await db.getAll('documents')).length;
  const outboxBefore = (await db.getAll('outbox')).length;
  const auditBefore = (await db.getAll('auditLog')).length;

  // The losing version sells 6 (split lines, aggregated): beyond the 5 available to it.
  const losingOver = {
    ...current.record,
    lines: [{ ...sackLine(3000), index: 0 }, { ...sackLine(3000), index: 1 }],
    paidNow: 6300,
  };
  await assert.rejects(
    () => store.restoreConflictVersion('documents', current.record.id, losingOver),
    (error) => {
      assert.equal(error.code, 'validation.documentInvalid');
      assert.equal(error.details.errors[0].code, 'validation.insufficientStock');
      assert.match(error.details.errors[0].params.item, /علف تعارض/);
      assert.match(error.details.errors[0].params.available, /5/);
      assert.match(error.details.errors[0].params.requested, /6/);
      return true;
    },
    'restoring a losing sale beyond the available stock is refused',
  );
  // No partial trace anywhere: document, stock, treasury, customer, sync queue, audit.
  assert.equal((await store.get('documents', current.record.id)).lines[0].qty3, 4000);
  assert.equal((await db.getAll('documents')).length, docsBefore);
  assert.equal((await db.getAll('outbox')).length, outboxBefore, 'nothing queued for sync');
  assert.equal((await db.getAll('auditLog')).length, auditBefore, 'no audit row written');
  derived = await store.derived();
  assert.equal(derived.stock.itemState.get(item.id).qty3, 1000, 'stock untouched');
  assert.equal(derived.partyBalances.get(customer.id).customer, 5250, 'customer balance untouched');
  assert.equal(derived.accountBalances.accounts.get(cash.id).balance, 4200, 'treasury untouched');

  // A losing version within the available quantity (exactly 5) passes as before.
  // (One line since 3.3.20: the same item may never repeat in one document,
  // so a split-line restore is now refused by the duplicate-line guard.)
  const losingOk = {
    ...current.record,
    lines: [{ ...sackLine(5000), index: 0 }],
    paidNow: 5250,
  };
  const restored = await store.restoreConflictVersion('documents', current.record.id, losingOk);
  assert.equal(restored.rev, current.record.rev + 1);
  assert.equal(restored.deletedAt, null);
  const queued = (await db.getAll('outbox')).find((row) => row.store === 'documents' && row.recordId === current.record.id);
  assert.equal(queued.restore, true, 'queued as a deliberate restore for the Worker');
  derived = await store.derived();
  assert.equal(derived.stock.itemState.get(item.id).qty3, 0, '10 - 5 - 5 = 0');
  assert.equal(derived.accountBalances.accounts.get(cash.id).balance, 5250);
});

test('conflict restore: a tombstoned current sale holds no stock for the restore', async () => {
  const { store } = await bootStore('fix336-conflict-tombstone');
  const supplier = await store.create('parties', { division: 'feed', name: 'مورد', isCustomer: false, isSupplier: true });
  const customer = await store.create('parties', { division: 'feed', name: 'عميل', isCustomer: true, isSupplier: false });
  const item = await store.create('items', {
    division: 'feed', name: 'علف', baseUnit: 'شيكارة', altUnits: [{ name: 'طن', factor: 20 }],
    defaultSalePrice: 1050, defaultCost: 975, minStock: 0, tracksStock: true, active: true,
    attrs: { bagsPerTon: 20 },
  });
  const document = (type, partyId, qty3) => store.createDocument({
    type, division: 'feed', partyId, date: '2026-12-20', dueDate: '',
    lines: [{ itemId: item.id, qty3, unit: 'شيكارة', unitPrice: 1050 }],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '',
  });
  await document('purchase', supplier.id, 10000);
  const sale = await document('sale', customer.id, 4000);
  await document('sale', customer.id, 5000);
  await store.deleteDocument(sale.record.id, '55'); // winner is the delete; 5 on hand
  const losing = { ...sale.record, lines: [{ itemId: item.id, qty3: 6000, unit: 'شيكارة', unitPrice: 1050, index: 0 }] };
  await assert.rejects(
    () => store.restoreConflictVersion('documents', sale.record.id, losing),
    /validation\.documentInvalid/,
    'resurrecting 6 over 5 on hand is refused: the deleted version held nothing',
  );
  const covered = { ...losing, lines: [{ ...losing.lines[0], qty3: 5000 }] };
  const restored = await store.restoreConflictVersion('documents', sale.record.id, covered);
  assert.equal(restored.deletedAt, null, 'resurrecting exactly the available quantity passes');
});

test('non-positive line quantities are refused at commit and by the sync rules', async () => {
  const { store, db } = await bootStore('fix336-negative-line');
  const supplier = await store.create('parties', { division: 'feed', name: 'مورد', isCustomer: false, isSupplier: true });
  const customer = await store.create('parties', { division: 'feed', name: 'عميل', isCustomer: true, isSupplier: false });
  const item = await store.create('items', {
    division: 'feed', name: 'علف', baseUnit: 'شيكارة', altUnits: [{ name: 'طن', factor: 20 }],
    defaultSalePrice: 1050, defaultCost: 975, minStock: 0, tracksStock: true, active: true,
    attrs: { bagsPerTon: 20 },
  });
  await store.createDocument({
    type: 'purchase', division: 'feed', partyId: supplier.id, date: '2026-12-20', dueDate: '',
    lines: [{ itemId: item.id, qty3: 10000, unit: 'شيكارة', unitPrice: 975 }],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '',
  });
  const docsBefore = (await db.getAll('documents')).length;
  // A crafted sale of 15 with a −6 line nets to 9 and would pass the stock check on
  // 10 on hand; the negative line itself is refused, with no trace.
  await assert.rejects(
    () => store.create('documents', {
      type: 'sale', division: 'feed', partyId: customer.id, date: '2026-12-20', number: 'FD-S-A-9999',
      status: 'posted', paidNow: 0, paidAccountId: null,
      lines: [
        { itemId: item.id, qty3: 15000, unit: 'شيكارة', unitPrice: 1050, index: 0 },
        { itemId: item.id, qty3: -6000, unit: 'شيكارة', unitPrice: 1050, index: 1 },
      ],
    }),
    (error) => error.details.errors[0].code === 'validation.qtyRequired',
  );
  assert.equal((await db.getAll('documents')).length, docsBefore);

  // The sync rules (and their copy in the Worker) refuse the same body on push,
  // while a legitimate return — a positive quantity coming back — still validates.
  const body = {
    id: 'doc-neg', division: 'feed', type: 'sale', number: 'FD-S-A-9998', date: '2026-12-20',
    dueDate: '', partyId: customer.id,
    lines: [
      { itemId: item.id, index: 0, qty3: 15000, unit: 'شيكارة', unitPrice: 1050 },
      { itemId: item.id, index: 1, qty3: -6000, unit: 'شيكارة', unitPrice: 1050 },
    ],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '',
    sourceDocumentId: null, status: 'posted',
    createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z',
    createdBy: 'user_1', updatedBy: 'user_1', deviceId: 'device_1', deletedAt: null, rev: 1,
  };
  assert.equal(validateBody('documents', body).reason, 'invalid-field:lines');
  assert.equal(validateBody('documents', { ...body, lines: [{ ...body.lines[0], qty3: 0 }] }).reason, 'invalid-field:lines');
  const saleReturn = { ...body, type: 'saleReturn', lines: [{ ...body.lines[0], qty3: 1000 }] };
  assert.equal(validateBody('documents', saleReturn).ok, true, 'a positive return line is legitimate');
});
