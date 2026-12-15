// The bulk allocation commit against a REAL IndexedDB, through the app's own db and store.
//
// fake-indexeddb is a spec-following implementation of the same API the browser gives us, so
// these tests exercise real transactions: real aborts, real isolation, real rollback. A stub
// that resolves callbacks cannot show what happens when the last voucher in a bulk write fails
// and the first twenty already went in.

import test from 'node:test';
import assert from 'node:assert/strict';

// Real IndexedDB in node comes from fake-indexeddb (a dev dependency). Without it these tests
// cannot run, so they say so loudly instead of quietly passing on a stub.
try {
  await import('fake-indexeddb/auto');
} catch {
  test('bulk commit needs fake-indexeddb (npm install) to run against a real IndexedDB', { skip: 'fake-indexeddb is not installed' }, () => {});
}

import { openDatabase, createDbAccess } from '../js/db.js';
import { createAppStore } from '../js/store.js';

// The view module touches the DOM at import time through its siblings; a bare stub is enough.
const noop = () => {};
class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = []; this.attributes = {}; this.listeners = {}; this.dataset = {};
    this.style = {}; this.className = ''; this.textContent = ''; this.value = '';
  }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k] ?? null; }
  addEventListener() {} removeEventListener() {}
  appendChild(c) { this.children.push(c); return c; }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); return c; }
  insertBefore(c) { this.children.unshift(c); return c; }
  replaceChildren(...n) { this.children = n; }
  querySelector() { return null; } querySelectorAll() { return []; } closest() { return null; }
  getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 20, bottom: 20, right: 100 }; }
  get firstChild() { return this.children[0] || null; }
  click() {}
}
globalThis.document = {
  body: new FakeNode('body'),
  documentElement: new FakeNode('html'),
  createElement: (tag) => new FakeNode(tag),
  createTextNode: (text) => { const n = new FakeNode('#text'); n.textContent = String(text); return n; },
  createDocumentFragment: () => new FakeNode('#fragment'),
  getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
  addEventListener() {}, dispatchEvent() {},
};
globalThis.window = {
  addEventListener() {}, removeEventListener() {},
  location: { hash: '', href: '' }, history: { pushState() {}, replaceState() {} },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
};

const { commitAllocations, currentBulkPlan } = await import('../js/ui/views/bulk-allocation.js');

const sale = (id, partyId, date, qty3, unitPrice, division = 'chicks') => ({
  id, type: 'sale', division, partyId, date, dueDate: date,
  createdAt: `${date}T00:00:00.000Z`, number: id, status: 'posted', paidNow: 0,
  invoiceDiscount: { type: 'amount', value: 0 },
  lines: [{ itemId: 'i1', qty3, unitPrice, unit: 'كتكوت', discountType: 'amount', discountValue: 0 }],
});
const voucher = (id, partyId, role, direction, date, amount, division = 'chicks') => ({
  id, division, partyId, role, direction, amount, discount: 0,
  method: 'cash', date, allocations: [],
});

const PARTIES = [
  { id: 'c1', name: 'عميل أ', division: 'chicks', isCustomer: true, isSupplier: false },
  { id: 'c2', name: 'عميل ب', division: 'chicks', isCustomer: true, isSupplier: false },
  { id: 's1', name: 'مورد أ', division: 'chicks', isCustomer: false, isSupplier: true },
];
const DOCUMENTS = [
  sale('inv1', 'c1', '2026-10-01', 10000, 1000),
  sale('inv2', 'c1', '2026-12-10', 5000, 1000),
  sale('inv3', 'c2', '2026-11-01', 4000, 1000),
];
const PAYMENTS = [
  voucher('pay1', 'c1', 'customer', 'in', '2026-12-01', 12000),
  voucher('pay2', 'c2', 'customer', 'in', '2026-12-05', 10000),
  voucher('pay3', 's1', 'supplier', 'out', '2026-12-06', 5000),
];

let dbCounter = 0;

/** A real database, the app's real access layer and real store, seeded with a small book. */
async function freshStore(overrides = {}) {
  dbCounter += 1;
  const name = `ptTest-bulk-${dbCounter}`;
  const raw = await openDatabase({ name });
  const db = createDbAccess(raw);
  const store = createAppStore({ db, deviceId: 'dev-1', userId: 'user-1', clock: () => '2026-12-15T09:00:00.000Z' });
  const parties = overrides.parties || PARTIES;
  const documents = overrides.documents || DOCUMENTS;
  const payments = overrides.payments || PAYMENTS;
  for (const row of parties) await db.put('parties', { ...row, rev: 1 });
  for (const row of documents) await db.put('documents', { ...row, rev: 1 });
  for (const row of payments) await db.put('payments', { ...row, rev: 1 });
  await db.put('settings', { id: 'private', chequeBalanceAt: 'receipt' });
  return { store, db, raw, name };
}

const ctxFor = (store) => ({ store, container: new FakeNode('div'), rerender() {}, navigate() {}, route: { division: 'chicks' } });

const readPayments = async (db) => (await db.getAll('payments')).sort((a, b) => a.id.localeCompare(b.id));
const readOutbox = async (db) => db.getAll('outbox');
const readAudit = async (db) => db.getAll('auditLog');

test('a real commit applies the whole plan and bumps each voucher once', async () => {
  const { store, db } = await freshStore();
  const preview = await currentBulkPlan(ctxFor(store));
  assert.ok(preview.rows.length >= 2, `the preview has work to do (${preview.rows.length} vouchers)`);
  const before = await readPayments(db);
  assert.equal(before.every((p) => !(p.allocations || []).length), true, 'nothing is allocated before');

  const applied = await commitAllocations(ctxFor(store), preview);
  assert.equal(applied, preview.totalToApply, 'the applied total is the previewed total');

  const after = await readPayments(db);
  for (const payment of after) {
    const previewed = preview.rows.find((row) => row.paymentId === payment.id);
    if (!previewed) { assert.equal(payment.rev, 1, `${payment.id} untouched`); continue; }
    assert.equal(payment.rev, 2, `${payment.id} revised exactly once`);
    assert.deepEqual(
      payment.allocations.map((a) => [a.documentId, a.amount]).sort(),
      previewed.allocations.map((a) => [a.documentId, a.amount]).sort(),
      `${payment.id} carries the previewed allocations`,
    );
  }
  const audit = await readAudit(db);
  assert.equal(audit.length, preview.rows.length, 'one audit entry per voucher');
  const outbox = await readOutbox(db);
  assert.ok(outbox.some((row) => row.store === 'payments'), 'the vouchers are queued for sync');
  assert.ok(outbox.some((row) => row.store === 'auditLog'), 'the audit rows are queued too');
});

test('the second pass finds nothing and writes nothing', async () => {
  const { store, db } = await freshStore();
  const preview = await currentBulkPlan(ctxFor(store));
  await commitAllocations(ctxFor(store), preview);
  const settled = await currentBulkPlan(ctxFor(store));
  assert.equal(settled.rows.length, 0, 'nothing left to spread');
  const applied = await commitAllocations(ctxFor(store), settled);
  assert.equal(applied, 0);
  const payments = await readPayments(db);
  for (const payment of payments) {
    const touched = preview.rows.some((row) => row.paymentId === payment.id);
    assert.equal(payment.rev, touched ? 2 : 1, `${payment.id} kept its single revision`);
  }
  assert.equal((await readAudit(db)).length, preview.rows.length, 'no extra audit entries');
});

test('a voucher written after the preview refuses the whole commit', async () => {
  const { store, db } = await freshStore();
  const preview = await currentBulkPlan(ctxFor(store));
  await db.put('payments', { ...voucher('pay9', 'c2', 'customer', 'in', '2026-12-14', 3000), rev: 1 });

  await assert.rejects(() => commitAllocations(ctxFor(store), preview));
  const payments = await readPayments(db);
  assert.equal(payments.every((p) => p.rev === 1), true, 'no voucher was written');
  assert.equal((await readAudit(db)).length, 0, 'no audit entry');
  assert.equal((await readOutbox(db)).length, 0, 'nothing queued for sync');
});

test('an invoice added after the preview refuses the whole commit', async () => {
  const { store, db } = await freshStore();
  const preview = await currentBulkPlan(ctxFor(store));
  // A document is a planning input even though the commit never writes documents.
  await db.put('documents', { ...sale('inv9', 'c2', '2026-09-01', 2000, 1000), rev: 1 });

  await assert.rejects(() => commitAllocations(ctxFor(store), preview));
  const payments = await readPayments(db);
  assert.equal(payments.every((p) => p.rev === 1), true, 'nothing written');
});

test('a cheque setting changed after the preview refuses the whole commit', async () => {
  // One pending cheque, counted at receipt: flipping the setting to «clearing» takes it out of
  // the plan, so the previewed plan is no longer the plan and nothing may be written.
  const chequeBook = {
    parties: [{ id: 'c9', name: 'عميل شيك', division: 'chicks', isCustomer: true, isSupplier: false }],
    documents: [sale('inv9', 'c9', '2026-11-20', 50000, 1000)],
    payments: [{
      id: 'pay9', division: 'chicks', partyId: 'c9', role: 'customer', direction: 'in',
      amount: 30000, discount: 0, method: 'cheque', date: '2026-12-01', allocations: [],
      cheque: { number: '9', bankName: 'بنك', dueDate: '2027-01-01', status: 'pending', statusDate: null, clearedAccountId: null },
    }],
  };
  const { store, db } = await freshStore(chequeBook);
  const preview = await currentBulkPlan(ctxFor(store));
  assert.ok(preview.rows.length > 0, 'the pending cheque is spread at «receipt»');
  await db.put('settings', { id: 'private', chequeBalanceAt: 'clearing' });

  await assert.rejects(() => commitAllocations(ctxFor(store), preview));
  const payments = await readPayments(db);
  assert.equal(payments.every((p) => p.rev === 1), true, 'nothing written');
});

test('a voucher whose revision moved after the preview refuses the commit', async () => {
  const { store, db } = await freshStore();
  const preview = await currentBulkPlan(ctxFor(store));
  assert.ok(preview.rows.length > 0);
  const target = preview.rows[0].paymentId;
  const row = await db.get('payments', target);
  await db.put('payments', { ...row, rev: (row.rev || 1) + 1 });   // nothing else changed

  await assert.rejects(() => commitAllocations(ctxFor(store), preview));
  const payments = await readPayments(db);
  assert.equal(payments.every((p) => !(p.allocations || []).length), true, 'nothing was allocated');
  assert.equal((await readAudit(db)).length, 0, 'no audit entry');
});

test('an existing allocation moved to another invoice for the same money refuses the commit', async () => {
  // pay1 holds 120.00 and already points 40.00 at inv1. After the preview it is re-pointed at
  // inv1 and inv2, same total, different invoices: the book moved, so the preview is stale.
  const book = {
    payments: [
      { ...voucher('pay1', 'c1', 'customer', 'in', '2026-12-01', 12000), allocations: [{ documentId: 'inv1', amount: 4000 }] },
      voucher('pay2', 'c2', 'customer', 'in', '2026-12-05', 10000),
    ],
  };
  const { store, db } = await freshStore(book);
  const preview = await currentBulkPlan(ctxFor(store));
  assert.ok(preview.rows.some((row) => row.paymentId === 'pay1'), 'pay1 has money to spread');
  assert.deepEqual(
    preview.rows.find((row) => row.paymentId === 'pay1').existing,
    [{ documentId: 'inv1', amount: 4000 }],
    'the preview carries the allocations already on the voucher',
  );

  await db.put('payments', {
    ...(await db.get('payments', 'pay1')),
    allocations: [{ documentId: 'inv1', amount: 2000 }, { documentId: 'inv2', amount: 2000 }],
  });

  await assert.rejects(() => commitAllocations(ctxFor(store), preview));
  const payments = await readPayments(db);
  assert.equal(payments.find((p) => p.id === 'pay1').rev, 1, 'pay1 was not written');
  assert.equal(payments.find((p) => p.id === 'pay2').rev, 1, 'and neither was the other voucher');
  assert.equal((await readAudit(db)).length, 0, 'no audit entry');
});

// The exact case real Chrome found: two vouchers hold equal allocations, the two are switched
// between invoices, both revisions bump, and the totals and the proposed additions do not move
// by a penny. Only the per-voucher allocations and revisions show it, so only a fingerprint that
// carries them can refuse it.
test('two vouchers with equal allocations switched between invoices refuse the commit', async () => {
  // Each customer holds a voucher of 200.00 that already points 100.00 at an old invoice, and
  // each has a second open invoice the remaining 100.00 is spread over. Swapping the two
  // allocations between the vouchers leaves every invoice's settled total, every balance and
  // every proposed addition exactly where it was — so only the per-voucher allocations and
  // revisions show that the preview is out of date.
  const book = {
    parties: [
      { id: 'c1', name: 'عميل أ', division: 'chicks', isCustomer: true, isSupplier: false },
      { id: 'c2', name: 'عميل ب', division: 'chicks', isCustomer: true, isSupplier: false },
    ],
    documents: [
      sale('inv1', 'c1', '2026-09-01', 10000, 1000),
      sale('inv3', 'c1', '2026-10-01', 20000, 1000),
      sale('inv2', 'c2', '2026-09-01', 10000, 1000),
      sale('inv4', 'c2', '2026-10-01', 20000, 1000),
    ],
    payments: [
      { ...voucher('pay1', 'c1', 'customer', 'in', '2026-12-01', 20000), allocations: [{ documentId: 'inv1', amount: 10000 }] },
      { ...voucher('pay2', 'c2', 'customer', 'in', '2026-12-02', 20000), allocations: [{ documentId: 'inv2', amount: 10000 }] },
    ],
  };
  const { store, db } = await freshStore(book);
  const preview = await currentBulkPlan(ctxFor(store));
  assert.equal(preview.rows.length, 2, 'both vouchers have money to spread');
  const proposed = preview.rows.map((row) => [row.paymentId, row.allocations.map((a) => [a.documentId, a.amount])]).sort();

  // Switch the two equal allocations between the two vouchers, and bump both revisions.
  await db.put('payments', {
    ...(await db.get('payments', 'pay1')),
    allocations: [{ documentId: 'inv2', amount: 10000 }],
    rev: 2,
  });
  await db.put('payments', {
    ...(await db.get('payments', 'pay2')),
    allocations: [{ documentId: 'inv1', amount: 10000 }],
    rev: 2,
  });

  // The aggregate view is untouched: same money to spread, same invoices, same additions.
  const after = await currentBulkPlan(ctxFor(store));
  assert.equal(after.totalToApply, preview.totalToApply, 'the total to apply did not move');
  assert.deepEqual(
    after.rows.map((row) => [row.paymentId, row.allocations.map((a) => [a.documentId, a.amount])]).sort(),
    proposed,
    'the proposed additions did not move either',
  );

  await assert.rejects(() => commitAllocations(ctxFor(store), preview), 'the old preview is refused');
  const payments = await readPayments(db);
  assert.equal(payments.find((p) => p.id === 'pay1').allocations.length, 1, 'pay1 keeps exactly its switched allocation');
  assert.equal(payments.find((p) => p.id === 'pay1').rev, 2, 'pay1 was not written by the commit');
  assert.equal(payments.find((p) => p.id === 'pay2').rev, 2, 'pay2 was not written by the commit');
  assert.equal((await readAudit(db)).length, 0, 'no audit entry');
  assert.equal((await readOutbox(db)).length, 0, 'nothing queued for sync');
});

// The release-gate scenario: two vouchers go in, the later one fails, and the page shows the
// failure toast. The first voucher, its audit row and its outbox rows must not survive. Read
// back on a FRESH connection, so this is what is on disk, not what a cache still holds.
test('a failure at the later voucher leaves nothing on disk, read back on a fresh connection', async () => {
  const { store, db, name } = await freshStore();
  const preview = await currentBulkPlan(ctxFor(store));
  assert.ok(preview.rows.length >= 2, `at least two vouchers to write (${preview.rows.length})`);
  const realStamp = store.stampUpdate;
  let calls = 0;
  store.stampUpdate = (existing, patch) => {
    calls += 1;
    if (calls === 2) throw new Error('the second voucher failed its check');
    return realStamp(existing, patch);
  };

  await assert.rejects(() => commitAllocations(ctxFor(store), preview), /second voucher/);
  store.stampUpdate = realStamp;

  const fresh = createDbAccess(await openDatabase({ name }));
  const payments = (await fresh.getAll('payments')).sort((a, b) => a.id.localeCompare(b.id));
  assert.equal(payments.every((p) => p.rev === 1), true, 'no voucher was written by the failed pass');
  assert.equal(payments.every((p) => !(p.allocations || []).length), true, 'no allocation survived');
  assert.equal((await fresh.getAll('auditLog')).length, 0, 'no audit entry survived');
  assert.equal((await fresh.getAll('outbox')).length, 0, 'nothing was left queued for sync');
});

test('db.tx aborts the transaction when the callback throws', async () => {
  const { db } = await freshStore();
  await assert.rejects(() => db.tx(['payments', 'outbox'], 'readwrite', async (tx) => {
    await tx.put('payments', { id: 'half', amount: 1, rev: 1 });
    throw new Error('stop here');
  }), /stop here/);
  const payments = await db.getAll('payments');
  assert.equal(payments.some((p) => p.id === 'half'), false, 'the write before the throw did not commit');
});
