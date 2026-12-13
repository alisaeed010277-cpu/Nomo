// Weighted-average cost replay: back-dated purchases, negative stock, edits, returns, lots.

import test from 'node:test';
import assert from 'node:assert/strict';
import { replayStock, suggestLot, nearExpiryLots, sortDocuments } from '../js/domain/stock.js';

const feedItem = {
  id: 'feed1',
  division: 'feed',
  name: 'علف بادي',
  baseUnit: 'كيلو',
  altUnits: [{ name: 'شيكارة', factor: 50 }],
  tracksStock: true,
  defaultCost: 2000,
  attrs: { packWeightKg: 50 },
};

const medsItem = {
  id: 'med1',
  division: 'meds',
  name: 'أموكسيسيلين',
  baseUnit: 'عبوة',
  altUnits: [],
  tracksStock: true,
  defaultCost: 4000,
  attrs: {},
};

function doc(overrides) {
  return {
    id: overrides.id,
    type: overrides.type,
    division: overrides.division || 'feed',
    date: overrides.date,
    createdAt: overrides.createdAt || `${overrides.date}T00:00:00.000Z`,
    number: overrides.number || 'X',
    status: 'posted',
    lines: overrides.lines || [],
    paidNow: 0,
    invoiceDiscount: { type: 'amount', value: 0 },
    ...overrides,
  };
}

test('purchase sets the average cost, sale takes cost at that average', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', date: '2026-01-01', lines: [{ itemId: 'feed1', qty3: 100000, unit: 'كيلو', unitPrice: 2000, discountType: 'amount', discountValue: 0 }] }),
    doc({ id: 's1', type: 'sale', date: '2026-01-05', lines: [{ itemId: 'feed1', qty3: 50000, unit: 'كيلو', unitPrice: 3000, discountType: 'amount', discountValue: 0 }] }),
  ];
  const result = replayStock({ documents, items: [feedItem] });
  const state = result.itemState.get('feed1');
  assert.equal(state.qty3, 50000);
  assert.equal(state.valuePiasters, 100000);
  assert.equal(state.costMilli, 2000000); // 20.00 EGP per kilo in milli-piasters
  assert.equal(result.docCosts.get('s1').totalCost, 100000);
});

test('a second purchase at a different price moves the weighted average', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', date: '2026-01-01', lines: [{ itemId: 'feed1', qty3: 100000, unit: 'كيلو', unitPrice: 2000, discountType: 'amount', discountValue: 0 }] }),
    doc({ id: 'p2', type: 'purchase', date: '2026-01-02', lines: [{ itemId: 'feed1', qty3: 100000, unit: 'كيلو', unitPrice: 3000, discountType: 'amount', discountValue: 0 }] }),
  ];
  const result = replayStock({ documents, items: [feedItem] });
  const state = result.itemState.get('feed1');
  assert.equal(state.qty3, 200000);
  assert.equal(state.valuePiasters, 500000);
  assert.equal(state.costMilli, 2500000); // 25.00 per kilo
});

test('a back-dated purchase changes the cost of later sales', () => {
  const withBackdated = [
    doc({ id: 's1', type: 'sale', date: '2026-01-10', lines: [{ itemId: 'feed1', qty3: 10000, unit: 'كيلو', unitPrice: 3000, discountType: 'amount', discountValue: 0 }] }),
    doc({ id: 'p1', type: 'purchase', date: '2026-01-01', lines: [{ itemId: 'feed1', qty3: 100000, unit: 'كيلو', unitPrice: 2000, discountType: 'amount', discountValue: 0 }] }),
    doc({ id: 'p2', type: 'purchase', date: '2026-01-20', lines: [{ itemId: 'feed1', qty3: 100000, unit: 'كيلو', unitPrice: 4000, discountType: 'amount', discountValue: 0 }] }),
  ];
  const result = replayStock({ documents: withBackdated, items: [feedItem] });
  // Sorted by date: p1 (2000) -> s1 (2000) -> p2 (4000)
  assert.equal(result.docCosts.get('s1').totalCost, 20000);
  const ordered = sortDocuments(withBackdated).map((document) => document.id);
  assert.deepEqual(ordered, ['p1', 's1', 'p2']);
});

test('negative stock is allowed and provisional cost is corrected by a later purchase', () => {
  const documents = [
    doc({ id: 's1', type: 'sale', date: '2026-01-05', lines: [{ itemId: 'feed1', qty3: 50000, unit: 'كيلو', unitPrice: 3000, discountType: 'amount', discountValue: 0 }] }),
  ];
  const before = replayStock({ documents, items: [feedItem] });
  assert.equal(before.itemState.get('feed1').qty3, -50000);
  assert.equal(before.docCosts.get('s1').totalCost, 100000); // 50 kg at the default 20.00
  assert.equal(before.movements[0].provisional, true);

  documents.push(doc({ id: 'p1', type: 'purchase', date: '2026-01-01', lines: [{ itemId: 'feed1', qty3: 100000, unit: 'كيلو', unitPrice: 2400, discountType: 'amount', discountValue: 0 }] }));
  const after = replayStock({ documents, items: [feedItem] });
  assert.equal(after.itemState.get('feed1').qty3, 50000);
  assert.equal(after.docCosts.get('s1').totalCost, 120000); // now at 24.00
  assert.equal(after.movements.find((movement) => movement.refId === 's1').provisional, false);
});

test('editing and deleting a document replays cleanly', () => {
  const purchase = doc({ id: 'p1', type: 'purchase', date: '2026-01-01', lines: [{ itemId: 'feed1', qty3: 100000, unit: 'كيلو', unitPrice: 2000, discountType: 'amount', discountValue: 0 }] });
  const sale = doc({ id: 's1', type: 'sale', date: '2026-01-05', lines: [{ itemId: 'feed1', qty3: 50000, unit: 'كيلو', unitPrice: 3000, discountType: 'amount', discountValue: 0 }] });
  const edited = { ...sale, lines: [{ itemId: 'feed1', qty3: 20000, unit: 'كيلو', unitPrice: 3000, discountType: 'amount', discountValue: 0 }] };
  const afterEdit = replayStock({ documents: [purchase, edited], items: [feedItem] });
  assert.equal(afterEdit.itemState.get('feed1').qty3, 80000);
  const afterDelete = replayStock({ documents: [purchase], items: [feedItem] });
  assert.equal(afterDelete.itemState.get('feed1').qty3, 100000);
  assert.equal(afterDelete.movements.length, 1);
});

test('sale return linked to an invoice re-enters stock at the original sale cost', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', date: '2026-01-01', lines: [{ itemId: 'feed1', qty3: 100000, unit: 'كيلو', unitPrice: 2000, discountType: 'amount', discountValue: 0 }] }),
    doc({ id: 's1', type: 'sale', date: '2026-01-05', lines: [{ itemId: 'feed1', qty3: 50000, unit: 'كيلو', unitPrice: 3000, discountType: 'amount', discountValue: 0 }] }),
    doc({ id: 'p2', type: 'purchase', date: '2026-01-06', lines: [{ itemId: 'feed1', qty3: 100000, unit: 'كيلو', unitPrice: 4000, discountType: 'amount', discountValue: 0 }] }),
    doc({ id: 'r1', type: 'saleReturn', date: '2026-01-07', sourceDocumentId: 's1', lines: [{ itemId: 'feed1', qty3: 10000, unit: 'كيلو', unitPrice: 3000, discountType: 'amount', discountValue: 0 }] }),
  ];
  const result = replayStock({ documents, items: [feedItem] });
  const returnCost = result.docCosts.get('r1').totalCost;
  assert.equal(returnCost, 20000); // 10 kg at the original 20.00, not the new 26.67 average
});

test('purchase return leaves stock at the purchase cost', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', date: '2026-01-01', lines: [{ itemId: 'feed1', qty3: 100000, unit: 'كيلو', unitPrice: 2000, discountType: 'amount', discountValue: 0 }] }),
    doc({ id: 'pr1', type: 'purchaseReturn', date: '2026-01-03', sourceDocumentId: 'p1', lines: [{ itemId: 'feed1', qty3: 20000, unit: 'كيلو', unitPrice: 2000, discountType: 'amount', discountValue: 0 }] }),
  ];
  const result = replayStock({ documents, items: [feedItem] });
  assert.equal(result.itemState.get('feed1').qty3, 80000);
  assert.equal(result.itemState.get('feed1').valuePiasters, 160000);
});

test('units are converted to the base unit for stock, price stays per chosen unit', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', date: '2026-01-01', lines: [{ itemId: 'feed1', qty3: 2000, unit: 'شيكارة', unitPrice: 100000, discountType: 'amount', discountValue: 0 }] }),
  ];
  const result = replayStock({ documents, items: [feedItem] });
  const state = result.itemState.get('feed1');
  assert.equal(state.qty3, 100000); // 2 sacks x 50 kg
  assert.equal(state.valuePiasters, 200000); // 2000 EGP
  assert.equal(state.costMilli, 2000000); // 20.00 per kilo
});

test('items without stock tracking post no movement and use the default cost', () => {
  const service = { id: 'svc', division: 'chicks', baseUnit: 'كتكوت', tracksStock: false, defaultCost: 1500, altUnits: [] };
  const documents = [doc({ id: 's1', type: 'sale', division: 'chicks', date: '2026-01-01', lines: [{ itemId: 'svc', qty3: 1000, unit: 'كتكوت', unitPrice: 2000, discountType: 'amount', discountValue: 0 }] })];
  const result = replayStock({ documents, items: [service] });
  assert.equal(result.movements.length, 0);
  assert.equal(result.docCosts.get('s1').totalCost, 1500);
});

test('meds lots: purchase adds lots, FEFO picks the earliest expiry, sales consume them', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', division: 'meds', date: '2026-01-01', lines: [{ itemId: 'med1', qty3: 1000, unit: 'عبوة', unitPrice: 4000, discountType: 'amount', discountValue: 0, lotNo: 'L2', expiry: '2027-06-01' }] }),
    doc({ id: 'p2', type: 'purchase', division: 'meds', date: '2026-01-02', lines: [{ itemId: 'med1', qty3: 1000, unit: 'عبوة', unitPrice: 4000, discountType: 'amount', discountValue: 0, lotNo: 'L1', expiry: '2026-12-01' }] }),
    doc({ id: 's1', type: 'sale', division: 'meds', date: '2026-01-03', lines: [{ itemId: 'med1', qty3: 500, unit: 'عبوة', unitPrice: 6000, discountType: 'amount', discountValue: 0 }] }),
  ];
  const result = replayStock({ documents, items: [medsItem] });
  const suggestion = suggestLot(result.lots, 'med1');
  assert.equal(suggestion.lotNo, 'L1');
  const l1 = result.lots.get('med1').find((lot) => lot.lotNo === 'L1');
  assert.equal(l1.qty3, 500);
  const expiring = nearExpiryLots(result.lots, '2026-11-15', [30, 60, 90]);
  assert.equal(expiring.length, 1);
  assert.equal(expiring[0].lotNo, 'L1');
  assert.equal(expiring[0].daysLeft, 16);
});
