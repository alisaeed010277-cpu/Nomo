// 3.3.11: client requests — calendar button on every date field, medicines
// expiry optional on purchase, delete/edit guarded by the fixed masked
// password, and the printed unallocated-returns line no longer overlaps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeIndexedDB } from './fixtures/fake-idb.mjs';
import { openDatabase, createDbAccess } from '../js/db.js';
import { createAppStore, validateDocument, isEditDeletePassword, EDIT_DELETE_PASSWORD } from '../js/store.js';
import { buildInvoicePlan } from '../js/docs/documents.js';
import { buildBackupFile, validateBackupFile } from '../js/backup.js';
import { createLayout, approximateMeasure } from '../js/docs/renderer.js';

async function bootStore(name) {
  const factory = createFakeIndexedDB();
  const raw = await openDatabase({ factory, name });
  const db = createDbAccess(raw, { factory, name });
  const store = createAppStore({ db, deviceId: 'dev-311', userId: 'owner-311' });
  await store.ensureMeta();
  return { store, db };
}

const medItem = (store, name = 'دواء تجريبي') => store.create('items', {
  division: 'meds', name, baseUnit: 'عبوة', altUnits: [],
  defaultSalePrice: 5000, defaultCost: 3000, minStock: 0, tracksStock: true, active: true, attrs: {},
});

test('medicines purchase saves with no expiry, and with one; sale and returns work', async () => {
  const { store } = await bootStore('fix311-expiry');
  const supplier = await store.create('parties', { division: 'meds', name: 'مورد أدوية', isCustomer: false, isSupplier: true });
  const customer = await store.create('parties', { division: 'meds', name: 'عميل أدوية', isCustomer: true, isSupplier: false });
  const item = await medItem(store);
  const doc = (type, partyId, qty3, unitPrice, expiry) => store.createDocument({
    type, division: 'meds', partyId, date: '2026-12-21', dueDate: '',
    lines: [{ itemId: item.id, qty3, unit: 'عبوة', unitPrice, expiry }],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '',
  });

  // No expiry at all: the exact save the client was refused before.
  const bought = await doc('purchase', supplier.id, 10000, 3000, '');
  assert.equal(bought.record.lines[0].expiry, '');
  assert.deepEqual(bought.warnings, []);
  // With expiry: still stored as the last day of the month.
  await doc('purchase', supplier.id, 5000, 3100, '2027-06-30');
  // Sale out of the mixed stock, then a sale return and a purchase return,
  // none of them forced to carry an expiry.
  await doc('sale', customer.id, 4000, 5000, '');
  await doc('saleReturn', customer.id, 1000, 5000, '');
  await doc('purchaseReturn', supplier.id, 2000, 3000, '');

  const derived = await store.derived();
  assert.equal(derived.stock.itemState.get(item.id).qty3, 10000, '10+5-4+1-2 = 10 on hand');

  // The validator itself no longer raises expiryRequired for meds purchases.
  const validation = validateDocument({
    type: 'purchase', division: 'meds', partyId: supplier.id, date: '2026-12-21',
    lines: [{ itemId: item.id, qty3: 1000, unit: 'عبوة', unitPrice: 3000, expiry: '' }],
  }, { items: [item], parties: [supplier] });
  assert.equal(validation.ok, true);
  assert.equal(validation.errors.some((error) => error.code === 'validation.expiryRequired'), false);
});

test('delete needs the fixed password; movements refuse before confirmation', async () => {
  const { store } = await bootStore('fix311-delete');
  const supplier = await store.create('parties', { division: 'meds', name: 'مورد حذف', isCustomer: false, isSupplier: true });

  // Double internal space and hamza: stored cleaned; the name no longer
  // matters for deletion, only the fixed password does.
  const item = await medItem(store, 'إبرة  حذف ٢٠٢٦');
  assert.equal(item.name, 'إبرة حذف ٢٠٢٦', 'internal spaces collapsed on create');
  await assert.rejects(
    () => store.remove('items', item.id, { confirmText: item.name }),
    (error) => error.code === 'validation.passwordMismatch',
    'the full name is no longer the confirmation',
  );
  await assert.rejects(
    () => store.remove('items', item.id, { confirmText: '54' }),
    (error) => error.code === 'validation.passwordMismatch',
    'a wrong password deletes nothing',
  );
  assert.equal((await store.get('items', item.id)).deletedAt ?? null, null);
  const removed = await store.remove('items', item.id, { confirmText: EDIT_DELETE_PASSWORD });
  assert.ok(removed.deletedAt);

  // An item with a movement refuses with the movements error even when the
  // confirmation word is wrong: the refusal comes first, not after typing.
  const stocked = await medItem(store, 'دواء له حركة');
  await store.createDocument({
    type: 'purchase', division: 'meds', partyId: supplier.id, date: '2026-12-21', dueDate: '',
    lines: [{ itemId: stocked.id, qty3: 1000, unit: 'عبوة', unitPrice: 3000, expiry: '' }],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '',
  });
  await assert.rejects(
    () => store.remove('items', stocked.id, { confirmText: 'غلط' }),
    (error) => error.code === 'validation.deleteHasMovements',
  );
  await assert.rejects(
    () => store.remove('parties', supplier.id, { confirmText: EDIT_DELETE_PASSWORD }),
    (error) => error.code === 'validation.deleteHasMovements',
  );

  // Editing a name also cleans its spaces.
  const renamed = await store.update('items', stocked.id, { name: 'دواء   له   حركة' });
  assert.equal(renamed.name, 'دواء له حركة');
});

test('every date and month field carries the square calendar picker', () => {
  const components = readFileSync(new URL('../js/ui/components.js', import.meta.url), 'utf8');
  assert.match(components, /calendarPickerButton\(\{\s*type: 'date'/, 'dateInput has a calendar button');
  assert.match(components, /calendarPickerButton\(\{\s*type: 'month'/, 'monthInput has a calendar button');
  assert.match(components, /date-field__picker/, 'square picker button class exists');
  // All screens go through the two central components: no other manual date
  // text field may exist in the views.
  const views = ['accounts', 'cheques', 'dashboard', 'documents', 'expenses', 'payments', 'reports'];
  for (const view of views) {
    const source = readFileSync(new URL(`../js/ui/views/${view}.js`, import.meta.url), 'utf8');
    assert.equal(/el\('input', \{[^}]*type: '(date|month)'/.test(source), false, `${view} uses the central date field`);
  }
  const documents = readFileSync(new URL('../js/ui/views/documents.js', import.meta.url), 'utf8');
  assert.equal(documents.includes('medsExpiryRequired'), false, 'no required-expiry hint left in the editor');
  const items = readFileSync(new URL('../js/ui/views/items.js', import.meta.url), 'utf8');
  assert.match(items, /requirePassword: true/, 'item delete asks the password');
  assert.equal(items.includes('typeNameToConfirm'), false, 'confusing name label gone from items');
  // The password field is masked (stars) and every delete/edit gate uses it.
  const sheet = readFileSync(new URL('../js/ui/sheet.js', import.meta.url), 'utf8');
  assert.match(sheet, /input\.type = requirePassword \? 'password' : 'text'/, 'password typed masked');
  for (const view of ['documents', 'items', 'parties', 'expenses', 'payments', 'cheques']) {
    const source = readFileSync(new URL(`../js/ui/views/${view}.js`, import.meta.url), 'utf8');
    assert.match(source, /requirePassword/, `${view} delete/edit is password-gated`);
    assert.equal(source.includes('requireText'), false, `${view} no longer types a name/number/amount`);
  }
  for (const view of ['documents', 'items', 'parties', 'cheques']) {
    const source = readFileSync(new URL(`../js/ui/views/${view}.js`, import.meta.url), 'utf8');
    assert.match(source, /requirePasswordSheet/, `${view} edit of an existing record is password-gated`);
  }
});

test('printed summary wraps a long label beside its amount instead of overlapping', () => {
  const layout = createLayout({ measure: approximateMeasure, division: 'meds' }).start();
  layout.box({
    title: 'الإجماليات',
    width: Math.round(layout.contentWidth * 0.52),
    x: layout.page.margin + layout.contentWidth - Math.round(layout.contentWidth * 0.52),
    rows: [
      { label: 'المتبقي', value: '450.00', strong: true },
      { label: 'مرتجعات غير مخصصة للعميل (تخصم من رصيده الكلي)', value: '162.50' },
      { label: 'الرصيد الحالي', value: '287.50', strong: true },
    ],
  });
  const plan = layout.finish({});
  const texts = plan.pages[0].ops.filter((op) => op.type === 'text');
  const amount = texts.find((op) => op.text === '162.50');
  assert.ok(amount, 'amount is printed');
  // No label line may extend leftwards into the amount's column on its row.
  const amountWidth = approximateMeasure('162.50', amount.font);
  for (const op of texts.filter((entry) => entry.align === 'right' && Math.abs(entry.y - amount.y) < 1)) {
    const labelLeft = op.x - approximateMeasure(op.text, op.font);
    assert.ok(labelLeft >= amount.x + amountWidth + 10,
      `label «${op.text}» starts at ${Math.round(labelLeft)}, amount ends at ${Math.round(amount.x + amountWidth)}`);
  }
  // And the full label text survives, wrapped over more than one line.
  const labelLines = texts.filter((op) => op.text.includes('مرتجعات') || op.text.includes('رصيده'));
  assert.ok(labelLines.length >= 2, 'long label wrapped');
});

test('invoice plan still names unallocated returns with the amount separate', () => {
  const plan = buildInvoicePlan({
    document: {
      type: 'sale', division: 'meds', number: 'MD-S-A-0001', date: '2026-12-21', dueDate: '',
      paidNow: 60000, paidMethod: 'cash',
      lines: [{ itemId: 'i1', qty3: 1000, unit: 'عبوة', unitPrice: 105000 }],
      invoiceDiscount: { type: 'amount', value: 0 },
    },
    party: { name: 'عميل', phone: '', address: '' },
    items: [{ id: 'i1', name: 'دواء', baseUnit: 'عبوة' }],
    settings: { public: {} },
    balance: { previous: 0, current: 45000 },
    allocated: 0,
    returnCredit: { linked: 0, unallocated: 16250 },
  });
  const texts = plan.pages.flatMap((page) => page.ops.filter((op) => op.type === 'text').map((op) => op.text));
  assert.ok(texts.some((text) => text.includes('162.50')));
  assert.ok(texts.some((text) => text.includes('مرتجعات غير مخصصة')));
});

test('fixed password: exact digits only, Arabic-Indic digits accepted', () => {
  assert.equal(isEditDeletePassword('55'), true);
  assert.equal(isEditDeletePassword(' 55 '), true);
  assert.equal(isEditDeletePassword('٥٥'), true);
  assert.equal(isEditDeletePassword('54'), false);
  assert.equal(isEditDeletePassword(''), false);
  assert.equal(isEditDeletePassword('حذف'), false);
});

test('document, voucher and expense deletes need the password', async () => {
  const { store } = await bootStore('fix311-password-deletes');
  const supplier = await store.create('parties', { division: 'meds', name: 'مورد كلمة مرور', isCustomer: false, isSupplier: true });
  const item = await medItem(store, 'دواء كلمة مرور');
  const bought = await store.createDocument({
    type: 'purchase', division: 'meds', partyId: supplier.id, date: '2026-12-21', dueDate: '',
    lines: [{ itemId: item.id, qty3: 5000, unit: 'عبوة', unitPrice: 3000, expiry: '' }],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '',
  });
  await assert.rejects(
    () => store.deleteDocument(bought.record.id, bought.record.number),
    (error) => error.code === 'validation.passwordMismatch',
    'the document number is no longer the confirmation',
  );
  await assert.rejects(
    () => store.deleteDocument(bought.record.id, '99'),
    (error) => error.code === 'validation.passwordMismatch',
  );
  const deleted = await store.deleteDocument(bought.record.id, EDIT_DELETE_PASSWORD);
  assert.ok(deleted.deletedAt);

  const account = await store.create('accounts', { name: 'خزينة', kind: 'cash', division: 'shared', openingBalance: 0, active: true });
  const payment = await store.create('payments', {
    division: 'meds', partyId: supplier.id, role: 'supplier', direction: 'out',
    amount: 10000, date: '2026-12-21', method: 'cash', accountId: account.id, allocations: [],
  });
  await assert.rejects(
    () => store.deletePayment(payment.id, '100.00'),
    (error) => error.code === 'validation.passwordMismatch',
    'the amount is no longer the confirmation',
  );
  assert.ok((await store.deletePayment(payment.id, EDIT_DELETE_PASSWORD)).deletedAt);

  const expense = await store.create('expenses', {
    scope: 'meds', category: 'نقل', amount: 2500, date: '2026-12-21', accountId: account.id, note: '',
  });
  await assert.rejects(
    () => store.deleteExpense(expense.id, '25.00'),
    (error) => error.code === 'validation.passwordMismatch',
  );
  assert.ok((await store.deleteExpense(expense.id, EDIT_DELETE_PASSWORD)).deletedAt);
});

test('backup checksum survives undefined fields from an edited record', () => {
  const file = buildBackupFile({
    data: {
      parties: [], openingBalances: [], documents: [], payments: [], accounts: [],
      transfers: [], expenses: [], recurringExpenseTemplates: [], allocationPolicies: [],
      auditLog: [], settings: [],
      items: [{ id: 'i1', division: 'meds', name: 'دواء', baseUnit: 'عبوة', barcode: undefined, attrs: {} }],
    },
    createdAt: '2026-12-21T00:00:00.000Z',
  });
  // Through the actual JSON file round trip, where undefined keys drop out.
  const parsed = JSON.parse(JSON.stringify(file));
  assert.equal(validateBackupFile(parsed).ok, true);
});
