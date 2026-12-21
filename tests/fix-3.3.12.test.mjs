// 3.3.12: the sale expiry hint must reflect real on-hand stock. Undated stock
// is real stock and must never read as «no stock» (3.3.11 live defect).

import test from 'node:test';
import assert from 'node:assert/strict';
import { replayStock, saleExpiryHint } from '../js/domain/stock.js';

const medsItem = {
  id: 'med1',
  division: 'meds',
  name: 'دواء تجريبي',
  baseUnit: 'عبوة',
  altUnits: [],
  tracksStock: true,
  defaultCost: 750,
  attrs: {},
};

function doc(overrides) {
  return {
    id: overrides.id,
    type: overrides.type,
    division: 'meds',
    date: overrides.date,
    createdAt: `${overrides.date}T00:00:00.000Z`,
    number: overrides.id,
    status: 'posted',
    partyId: 'p1',
    lines: overrides.lines || [],
    paidNow: 0,
    invoiceDiscount: { type: 'amount', value: 0 },
    ...overrides,
  };
}

function line(qty3, unitPrice, extra = {}) {
  return { itemId: 'med1', qty3, unit: 'عبوة', unitPrice, discountType: 'amount', discountValue: 0, ...extra };
}

test('stock entirely without expiry hints undated, never no-stock', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', date: '2026-12-21', lines: [line(3000, 750)] }),
  ];
  const result = replayStock({ documents, items: [medsItem] });
  const hint = saleExpiryHint(result.expiry, 'med1');
  assert.equal(hint.kind, 'undated');
  assert.equal(hint.nearest, null);
  assert.equal(hint.undatedQty3, 3000);
  assert.equal(hint.totalQty3, 3000);
});

test('mixed dated and undated stock hints nearest expiry plus the undated part', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', date: '2026-12-20', lines: [line(2000, 750)] }),
    doc({ id: 'p2', type: 'purchase', date: '2026-12-21', lines: [line(2000, 750, { expiry: '2028-06-30' })] }),
    doc({ id: 's1', type: 'sale', date: '2026-12-21', lines: [line(1000, 1200)] }),
  ];
  const result = replayStock({ documents, items: [medsItem] });
  // FEFO takes the dated batch first, leaving 1 dated + 2 undated.
  const hint = saleExpiryHint(result.expiry, 'med1');
  assert.equal(hint.kind, 'dated');
  assert.equal(hint.nearest, '2028-06-30');
  assert.equal(hint.undatedQty3, 2000);
  assert.equal(hint.totalQty3, 3000);
});

test('genuinely empty stock still hints none', () => {
  const empty = replayStock({ documents: [], items: [medsItem] });
  assert.equal(saleExpiryHint(empty.expiry, 'med1').kind, 'none');

  const soldOut = replayStock({
    documents: [
      doc({ id: 'p1', type: 'purchase', date: '2026-12-20', lines: [line(2000, 750)] }),
      doc({ id: 's1', type: 'sale', date: '2026-12-21', lines: [line(2000, 1200)] }),
    ],
    items: [medsItem],
  });
  const hint = saleExpiryHint(soldOut.expiry, 'med1');
  assert.equal(hint.kind, 'none');
  assert.equal(hint.totalQty3, 0);
});

test('undated stock sold then returned unlinked stays undated and hinted', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', date: '2026-12-19', lines: [line(5000, 750)] }),
    doc({ id: 's1', type: 'sale', date: '2026-12-20', lines: [line(5000, 1200)] }),
    doc({ id: 'r1', type: 'saleReturn', date: '2026-12-21', lines: [line(2000, 1200)] }),
  ];
  const result = replayStock({ documents, items: [medsItem] });
  const hint = saleExpiryHint(result.expiry, 'med1');
  assert.equal(hint.kind, 'undated');
  assert.equal(hint.totalQty3, 2000);
});
