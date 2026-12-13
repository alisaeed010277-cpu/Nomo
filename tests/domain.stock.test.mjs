// Weighted-average cost replay and the M3 expiry buckets (no lots):
// back-dated purchases, negative stock, edits, returns, FEFO consumption.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  replayStock, sortDocuments, nearestExpiry, expiryRows, expiryTotal, expiryReport, costPerBaseUnit,
} from '../js/domain/stock.js';

const feedItem = {
  id: 'feed1',
  division: 'feed',
  name: 'علف بادي',
  baseUnit: 'شيكارة',
  altUnits: [{ name: 'طن', factor: 20 }],
  tracksStock: true,
  defaultCost: 95000,
  attrs: { bagsPerTon: 20 },
};

const medsItem = {
  id: 'med1',
  division: 'meds',
  name: 'أموكسيسيلين 250 مل',
  baseUnit: 'عبوة',
  altUnits: [],
  tracksStock: true,
  defaultCost: 9000,
  attrs: { packSize: 250, packUnit: 'مل' },
};

function doc(overrides) {
  return {
    id: overrides.id,
    type: overrides.type,
    division: overrides.division || 'feed',
    date: overrides.date,
    createdAt: overrides.createdAt || `${overrides.date}T00:00:00.000Z`,
    number: overrides.number || overrides.id,
    status: 'posted',
    partyId: 'p1',
    lines: overrides.lines || [],
    paidNow: 0,
    invoiceDiscount: { type: 'amount', value: 0 },
    ...overrides,
  };
}

function line(itemId, qty3, unitPrice, extra = {}) {
  return { itemId, qty3, unit: extra.unit || 'شيكارة', unitPrice, discountType: 'amount', discountValue: 0, ...extra };
}

test('purchase sets the average cost, sale takes cost at that average', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', date: '2026-01-01', lines: [line('feed1', 100000, 2000)] }),
    doc({ id: 's1', type: 'sale', date: '2026-01-05', lines: [line('feed1', 50000, 3000)] }),
  ];
  const result = replayStock({ documents, items: [feedItem] });
  const state = result.itemState.get('feed1');
  assert.equal(state.qty3, 50000);
  assert.equal(state.valuePiasters, 100000);
  assert.equal(state.costMilli, 2000000);
  assert.equal(result.docCosts.get('s1').totalCost, 100000);
});

test('a second purchase at a different price moves the weighted average', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', date: '2026-01-01', lines: [line('feed1', 100000, 2000)] }),
    doc({ id: 'p2', type: 'purchase', date: '2026-01-03', lines: [line('feed1', 100000, 4000)] }),
    doc({ id: 's1', type: 'sale', date: '2026-01-05', lines: [line('feed1', 100000, 6000)] }),
  ];
  const result = replayStock({ documents, items: [feedItem] });
  const state = result.itemState.get('feed1');
  assert.equal(state.qty3, 100000);
  assert.equal(state.valuePiasters, 300000);
  assert.equal(costPerBaseUnit(state), 3000);
  assert.equal(result.docCosts.get('s1').totalCost, 300000);
});

test('a purchase dated before the sale corrects a sale that started in negative stock', () => {
  const documents = [
    doc({ id: 's1', type: 'sale', date: '2026-01-05', lines: [line('feed1', 100000, 6000)] }),
    doc({ id: 'p1', type: 'purchase', date: '2026-01-01', lines: [line('feed1', 100000, 2000)] }),
  ];
  const result = replayStock({ documents, items: [feedItem] });
  assert.equal(result.itemState.get('feed1').qty3, 0);
  assert.equal(result.docCosts.get('s1').totalCost, 200000);
  assert.equal(result.docCosts.get('s1').lines[0].provisionalCost, false);
});

test('a sale return linked to its sale line takes the original cost', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', date: '2026-01-01', lines: [line('feed1', 100000, 2000)] }),
    doc({ id: 's1', type: 'sale', date: '2026-01-05', lines: [line('feed1', 100000, 6000)] }),
    doc({
      id: 'r1',
      type: 'saleReturn',
      date: '2026-01-06',
      sourceDocumentId: 's1',
      lines: [line('feed1', 40000, 6000, { sourceLineIndex: 0 })],
    }),
  ];
  const result = replayStock({ documents, items: [feedItem] });
  assert.equal(result.itemState.get('feed1').qty3, 40000);
  assert.equal(result.docCosts.get('r1').totalCost, 80000);
});

test('editing or deleting a document replays deterministically', () => {
  const base = [
    doc({ id: 'p1', type: 'purchase', date: '2026-01-01', lines: [line('feed1', 100000, 2000)] }),
    doc({ id: 's1', type: 'sale', date: '2026-01-05', lines: [line('feed1', 100000, 6000)] }),
  ];
  const first = replayStock({ documents: base, items: [feedItem] });
  const edited = [
    base[0],
    doc({ id: 's1', type: 'sale', date: '2026-01-05', lines: [line('feed1', 50000, 6000)] }),
  ];
  const second = replayStock({ documents: edited, items: [feedItem] });
  assert.equal(first.itemState.get('feed1').qty3, 0);
  assert.equal(second.itemState.get('feed1').qty3, 50000);
  const again = replayStock({ documents: edited, items: [feedItem] });
  assert.equal(again.itemState.get('feed1').qty3, 50000);
});

test('sort order is date, then createdAt, then id', () => {
  const sorted = sortDocuments([
    { id: 'b', date: '2026-01-02', createdAt: '2026-01-02T10:00:00.000Z' },
    { id: 'a', date: '2026-01-02', createdAt: '2026-01-02T09:00:00.000Z' },
    { id: 'c', date: '2026-01-01', createdAt: '2026-01-01T23:00:00.000Z' },
  ]);
  assert.deepEqual(sorted.map((row) => row.id), ['c', 'a', 'b']);
});

/* ------------------------------------------------------------------ expiry buckets */

test('a purchase adds to its expiry bucket and a sale consumes FEFO', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', division: 'meds', date: '2026-01-01', lines: [line('med1', 60000, 9000, { unit: 'عبوة', expiry: '2026-06-30' })] }),
    doc({ id: 'p2', type: 'purchase', division: 'meds', date: '2026-01-02', lines: [line('med1', 40000, 9000, { unit: 'عبوة', expiry: '2026-03-31' })] }),
    doc({ id: 's1', type: 'sale', division: 'meds', date: '2026-01-05', lines: [line('med1', 50000, 12000, { unit: 'عبوة' })] }),
  ];
  const result = replayStock({ documents, items: [medsItem] });
  const rows = expiryRows(result.expiry, 'med1');
  const march = rows.find((row) => row.expiry === '2026-03-31');
  const june = rows.find((row) => row.expiry === '2026-06-30');
  // earliest expiry first: 40 from March, then 10 from June, so March is empty
  assert.equal(march, undefined);
  assert.equal(june.qty3, 50000);
  assert.equal(expiryTotal(result.expiry, 'med1'), 50000);
  assert.equal(result.itemState.get('med1').qty3, 50000);
  assert.equal(nearestExpiry(result.expiry, 'med1'), '2026-06-30');
});

test('a sale spanning two buckets takes from both, and its return restores both', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', division: 'meds', date: '2026-01-01', lines: [line('med1', 30000, 9000, { unit: 'عبوة', expiry: '2026-03-31' })] }),
    doc({ id: 'p2', type: 'purchase', division: 'meds', date: '2026-01-02', lines: [line('med1', 30000, 9000, { unit: 'عبوة', expiry: '2026-06-30' })] }),
    doc({ id: 's1', type: 'sale', division: 'meds', date: '2026-01-05', lines: [line('med1', 40000, 12000, { unit: 'عبوة' })] }),
    doc({
      id: 'r1',
      type: 'saleReturn',
      division: 'meds',
      date: '2026-01-06',
      sourceDocumentId: 's1',
      lines: [line('med1', 40000, 12000, { unit: 'عبوة', sourceLineIndex: 0 })],
    }),
  ];
  const result = replayStock({ documents, items: [medsItem] });
  const rows = expiryRows(result.expiry, 'med1');
  // the return puts back exactly what the sale took: 30 from March and 10 from June
  assert.equal(rows.find((row) => row.expiry === '2026-03-31').qty3, 30000);
  assert.equal(rows.find((row) => row.expiry === '2026-06-30').qty3, 30000);
  assert.equal(expiryTotal(result.expiry, 'med1'), 60000);
});

test('a sale before its purchase stays unallocated until a purchase is replayed first', () => {
  const before = [
    doc({ id: 's1', type: 'sale', division: 'meds', date: '2026-01-05', lines: [line('med1', 10000, 12000, { unit: 'عبوة' })] }),
  ];
  const first = replayStock({ documents: before, items: [medsItem] });
  const unallocated = expiryRows(first.expiry, 'med1').find((row) => row.unallocated);
  assert.ok(unallocated, 'the sale is unallocated while nothing is on hand');
  assert.equal(unallocated.qty3, -10000);
  assert.equal(expiryTotal(first.expiry, 'med1'), -10000);

  const after = [
    doc({ id: 'p1', type: 'purchase', division: 'meds', date: '2026-01-01', lines: [line('med1', 10000, 9000, { unit: 'عبوة', expiry: '2026-09-30' })] }),
    before[0],
  ];
  const second = replayStock({ documents: after, items: [medsItem] });
  assert.equal(expiryRows(second.expiry, 'med1').filter((row) => row.unallocated).length, 0);
  assert.equal(expiryTotal(second.expiry, 'med1'), 0);
  assert.equal(second.expiry.get('med1').dated.get('2026-09-30'), 0);
});

test('a purchase return removes from the expiry entered on its line', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', division: 'meds', date: '2026-01-01', lines: [line('med1', 30000, 9000, { unit: 'عبوة', expiry: '2026-03-31' })] }),
    doc({ id: 'p2', type: 'purchase', division: 'meds', date: '2026-01-02', lines: [line('med1', 30000, 9000, { unit: 'عبوة', expiry: '2026-06-30' })] }),
    doc({ id: 'pr1', type: 'purchaseReturn', division: 'meds', date: '2026-01-03', lines: [line('med1', 10000, 9000, { unit: 'عبوة', expiry: '2026-06-30' })] }),
  ];
  const result = replayStock({ documents, items: [medsItem] });
  assert.equal(result.expiry.get('med1').dated.get('2026-03-31'), 30000);
  assert.equal(result.expiry.get('med1').dated.get('2026-06-30'), 20000);
});

test('a purchase without an expiry lands in the undated group, never dropped', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', division: 'meds', date: '2026-01-01', lines: [line('med1', 20000, 9000, { unit: 'عبوة' })] }),
  ];
  const result = replayStock({ documents, items: [medsItem] });
  const rows = expiryRows(result.expiry, 'med1');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].undated, true);
  assert.equal(rows[0].qty3, 20000);
  assert.equal(expiryTotal(result.expiry, 'med1'), result.itemState.get('med1').qty3);
});

test('the expiry report groups near, expired, undated and unallocated stock', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', division: 'meds', date: '2026-01-01', lines: [line('med1', 10000, 9000, { unit: 'عبوة', expiry: '2026-02-28' })] }),
    doc({ id: 'p2', type: 'purchase', division: 'meds', date: '2026-01-01', lines: [line('med1', 10000, 9000, { unit: 'عبوة', expiry: '2025-12-31' })] }),
    doc({ id: 'p3', type: 'purchase', division: 'meds', date: '2026-01-01', lines: [line('med1', 5000, 9000, { unit: 'عبوة' })] }),
  ];
  const result = replayStock({ documents, items: [medsItem] });
  const report = expiryReport({ items: [medsItem], expiry: result.expiry, asOf: '2026-01-15', thresholds: [30, 60, 90] });
  assert.equal(report.near.length, 1);
  assert.equal(report.near[0].expiry, '2026-02-28');
  assert.equal(report.expired.length, 1);
  assert.equal(report.expired[0].expiry, '2025-12-31');
  assert.equal(report.undated.length, 1);
  assert.equal(report.unallocated.length, 0);
});
