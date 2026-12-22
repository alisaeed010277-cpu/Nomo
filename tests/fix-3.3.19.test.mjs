// 3.3.19: critical save fix. In 3.3.18 the conversion hint kept its DOM node
// on the draft line (_hintNode); the save payload carried it into IndexedDB,
// whose structured clone rejects DOM nodes (DataCloneError), so every feed
// document in طن/كيلو silently failed to save. The store now strips
// editor-only «_» line fields, and the editor strips them too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

try {
  await import('fake-indexeddb/auto');
} catch {
  test('fix-3.3.19 needs fake-indexeddb', { skip: 'fake-indexeddb is not installed' }, () => {});
}

import { openDatabase, createDbAccess } from '../js/db.js';
import { createAppStore } from '../js/store.js';

let counter = 0;
async function freshStore() {
  counter += 1;
  const raw = await openDatabase({ name: `ptTest-3319-${counter}` });
  const db = createDbAccess(raw);
  const store = createAppStore({ db, deviceId: 'dev-1', userId: 'user-1', clock: () => '2026-12-22T09:00:00.000Z' });
  await db.put('items', {
    id: 'feed1', division: 'feed', name: 'علف بادي', baseUnit: 'شيكارة', rev: 1,
    altUnits: [{ name: 'طن', factor: 20 }, { name: 'كيلو', factor: 0.02 }],
    tracksStock: true, attrs: { bagsPerTon: 20, packWeightKg: 50 },
  });
  await db.put('parties', { id: 'sup1', division: 'feed', name: 'مورد', isSupplier: true, isCustomer: false, rev: 1 });
  await db.put('parties', { id: 'cus1', division: 'feed', name: 'عميل', isSupplier: false, isCustomer: true, rev: 1 });
  await db.put('settings', { id: 'private' });
  return { store, db };
}

// A value IndexedDB cannot structured-clone, standing in for the DOM node.
const domNodeStandIn = () => ({ nodeType: 1, textContent: '1 طن = 20 شيكارة', cloneMe: () => {} });

const doc = (type, partyId, unit, qty3, unitPrice) => ({
  type, division: 'feed', partyId, date: '2026-12-22', dueDate: '2026-12-22',
  paidNow: 0, paidMethod: 'cash', invoiceDiscount: { type: 'amount', value: 0 },
  lines: [{
    itemId: 'feed1', qty3, unit, unitPrice,
    discountType: 'amount', discountValue: 0, _hintNode: domNodeStandIn(),
  }],
});

test('feed purchase by ton and sale by kilo save with _hintNode on the line', async () => {
  const { store, db } = await freshStore();
  const buy = await store.createDocument(doc('purchase', 'sup1', 'طن', 1000, 200000));
  assert.match(buy.record.number, /^FD-P-/);
  assert.equal('_hintNode' in buy.record.lines[0], false, 'editor field stripped');
  const sale = await store.createDocument(doc('sale', 'cus1', 'كيلو', 25000, 240));
  assert.match(sale.record.number, /^FD-S-/);
  assert.equal('_hintNode' in sale.record.lines[0], false);
  const stored = await db.getAll('documents');
  assert.equal(stored.length, 2, 'both documents actually persisted');
  for (const row of stored) {
    assert.equal(Object.keys(row.lines[0]).some((key) => key.startsWith('_')), false);
  }
});

test('editing a feed sale in ton with _hintNode saves too', async () => {
  const { store } = await freshStore();
  await store.createDocument(doc('purchase', 'sup1', 'طن', 1000, 200000));
  const sale = await store.createDocument(doc('sale', 'cus1', 'طن', 500, 240000));
  const edited = await store.updateDocument(sale.record.id, {
    ...doc('sale', 'cus1', 'كيلو', 10000, 240),
  });
  assert.equal(edited.record.lines[0].unit, 'كيلو');
  assert.equal('_hintNode' in edited.record.lines[0], false);
});

test('editor strips _hintNode and a failed save toasts instead of staying silent', () => {
  const source = readFileSync(new URL('../js/ui/views/documents.js', import.meta.url), 'utf8');
  assert.match(source, /const \{ _hintNode, \.\.\.clean \} = line/);
  assert.match(source, /toast\(message, \{ tone: 'danger'/);
});

test('invoice plan carries summary cards and brand header fallback', async () => {
  const { buildInvoicePlan } = await import('../js/docs/documents.js');
  const plan = buildInvoicePlan({
    document: {
      type: 'sale', division: 'feed', number: 'FD-S-A-0001', date: '2026-12-22',
      paidNow: 50000, paidMethod: 'cash', invoiceDiscount: { type: 'amount', value: 0 },
      lines: [{ itemId: 'feed1', qty3: 10000, unit: 'شيكارة', unitPrice: 12000, discountType: 'amount', discountValue: 0 }],
    },
    party: { name: 'عميل' },
    items: [{ id: 'feed1', name: 'علف بادي' }],
    settings: { public: {} },
    balance: { previous: 0, current: 70000 },
  });
  const texts = plan.pages.flatMap((sheet) => sheet.ops.filter((op) => op.type === 'text').map((op) => op.text));
  assert.ok(texts.includes('الإجمالي') && texts.includes('المتبقي'), 'summary cards present');
  const images = plan.pages.flatMap((sheet) => sheet.ops.filter((op) => op.type === 'image'));
  assert.ok(images.length >= 2, 'header logo and footer logo both planned');
  assert.ok(images.every((op) => String(op.source).startsWith('data:image/png;base64,')), 'brand mark, no grey/default logo');
  const footerLogo = images[images.length - 1];
  assert.ok(footerLogo.width >= 60, 'footer logo clearly visible');
});
