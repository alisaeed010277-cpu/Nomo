// 3.3.22: «تاريخ الصنف» — one row per transaction, from the item's first
// movement, quantity/unit as transacted, running balance in the base unit,
// purchases/sales/remaining summary. Figures below are manual.

import test from 'node:test';
import assert from 'node:assert/strict';
import { itemHistoryReport } from '../js/domain/reports.js';
import { replayStock } from '../js/domain/stock.js';

const feed = {
  id: 'feed1', name: 'علف تسمين', division: 'feed', baseUnit: 'شيكارة',
  attrs: { bagsPerTon: 20, packWeightKg: 50 }, tracksStock: true,
};
const parties = [
  { id: 'sup1', name: 'مورد العلف' },
  { id: 'cus1', name: 'عميل العلف' },
];
function doc(id, type, date, partyId, lines, extra = {}) {
  return {
    id, type, date, partyId, division: 'feed', number: `N-${id}`,
    createdAt: `${date}T10:00:00.000Z`, lines, ...extra,
  };
}
// Manual: buy 1 ton = 20 sacks @ 20,000 EGP/ton; sell 25 kg (=0.5 sack)
// @ 25 EGP/kg = 625; sell 2 sacks @ 1,100 = 2,200; sale return 1 sack
// @ 1,100; purchase return 0.5 ton = 10 sacks @ 20,000/ton = 10,000.
// Balance: 20 -> 19.5 -> 17.5 -> 18.5 -> 8.5 sacks.
const documents = [
  doc('p1', 'purchase', '2026-12-01', 'sup1', [{ itemId: 'feed1', qty3: 1000, unit: 'طن', unitPrice: 2000000 }]),
  doc('s1', 'sale', '2026-12-02', 'cus1', [{ itemId: 'feed1', qty3: 25000, unit: 'كيلو', unitPrice: 2500 }]),
  doc('s2', 'sale', '2026-12-03', 'cus1', [{ itemId: 'feed1', qty3: 2000, unit: 'شيكارة', unitPrice: 110000 }]),
  doc('r1', 'saleReturn', '2026-12-04', 'cus1', [{ itemId: 'feed1', qty3: 1000, unit: 'شيكارة', unitPrice: 110000 }]),
  doc('r2', 'purchaseReturn', '2026-12-05', 'sup1', [{ itemId: 'feed1', qty3: 500, unit: 'طن', unitPrice: 2000000 }]),
  doc('draft1', 'sale', '2026-12-06', 'cus1', [{ itemId: 'feed1', qty3: 1000, unit: 'شيكارة', unitPrice: 110000 }], { status: 'draft' }),
  doc('del1', 'purchase', '2026-12-06', 'sup1', [{ itemId: 'feed1', qty3: 1000, unit: 'طن', unitPrice: 2000000 }], { deletedAt: '2026-12-06T11:00:00.000Z' }),
  doc('other', 'purchase', '2026-12-06', 'sup1', [{ itemId: 'feed2', qty3: 1000, unit: 'شيكارة', unitPrice: 50000 }]),
];

test('item history: one row per transaction, signed qty as transacted, base-unit balance', () => {
  const report = itemHistoryReport({ item: feed, documents, parties });
  assert.equal(report.rows.length, 5);
  assert.deepEqual(report.rows.map((row) => row.balanceAfter3), [20000, 19500, 17500, 18500, 8500]);
  assert.deepEqual(report.rows.map((row) => [row.qty3, row.unit]), [
    [1000, 'طن'], [-25000, 'كيلو'], [-2000, 'شيكارة'], [1000, 'شيكارة'], [-500, 'طن'],
  ]);
  assert.deepEqual(report.rows.map((row) => row.total), [2000000, -62500, -220000, 110000, -1000000]);
  assert.equal(report.rows[0].party, 'مورد العلف');
  assert.equal(report.rows[1].party, 'عميل العلف');
  assert.equal(report.rows[0].price, 2000000);
  assert.equal(report.rows[1].price, 2500);
});

test('item history summary: purchases, sales, returns, remaining tie to manual figures', () => {
  const report = itemHistoryReport({ item: feed, documents, parties });
  const byLabel = Object.fromEntries(report.meta.summary.map((line) => [line.labelKey, line]));
  assert.deepEqual([byLabel['reports.itemHistory.purchases'].qty3, byLabel['reports.itemHistory.purchases'].money], [20000, 2000000]);
  assert.deepEqual([byLabel['reports.itemHistory.sales'].qty3, byLabel['reports.itemHistory.sales'].money], [2500, 282500]);
  assert.deepEqual([byLabel['reports.itemHistory.saleReturns'].qty3, byLabel['reports.itemHistory.saleReturns'].money], [1000, 110000]);
  assert.deepEqual([byLabel['reports.itemHistory.purchaseReturns'].qty3, byLabel['reports.itemHistory.purchaseReturns'].money], [10000, 1000000]);
  assert.equal(byLabel['reports.itemHistory.remaining'].qty3, 8500);
  // Remaining equals the stock replay's on-hand for the same documents.
  const replay = replayStock({ documents: documents.filter((d) => !d.deletedAt), items: [feed] });
  assert.equal(replay.itemState.get('feed1').qty3, 8500);
});

test('item history: meds expiry on the row, historical duplicate lines aggregate to one row', () => {
  const med = { id: 'med1', name: 'دواء', division: 'meds', baseUnit: 'عبوة', tracksStock: true };
  const docs = [
    {
      id: 'p1', type: 'purchase', date: '2026-12-01', partyId: 'sup1', division: 'meds',
      number: 'MD-P-1', createdAt: '2026-12-01T10:00:00.000Z',
      lines: [
        { itemId: 'med1', qty3: 10000, unit: 'عبوة', unitPrice: 9000, expiry: '2026-06-30' },
        { itemId: 'med1', qty3: 5000, unit: 'عبوة', unitPrice: 9000, expiry: '2027-01-31' },
      ],
    },
    {
      id: 's1', type: 'sale', date: '2026-12-02', partyId: 'cus1', division: 'meds',
      number: 'MD-S-1', createdAt: '2026-12-02T10:00:00.000Z',
      lines: [{ itemId: 'med1', qty3: 3000, unit: 'عبوة', unitPrice: 12000 }],
    },
  ];
  const report = itemHistoryReport({ item: med, documents: docs, parties });
  assert.equal(report.rows.length, 2);
  assert.equal(report.rows[0].qty3, 15000);
  assert.equal(report.rows[0].total, 135000);
  assert.equal(report.rows[0].expiry, '06/2026، 01/2027');
  assert.equal(report.rows[1].balanceAfter3, 12000);
});

test('item history: no item or no movements stays an empty, well-formed report', () => {
  assert.deepEqual(itemHistoryReport({ item: null, documents, parties }).rows, []);
  const empty = itemHistoryReport({ item: feed, documents: [], parties });
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.meta.summary.at(-1).qty3, 0);
});

test('item history: compensation summary reconciles the balance; discount notice moves no stock', () => {
  const docs = [
    ...documents.slice(0, 5),
    // compensation: 0.5 sack out @ 1,100 = 550; purchaseCredit: 200 discount, no stock.
    doc('c1', 'compensation', '2026-12-07', 'cus1', [{ itemId: 'feed1', qty3: 500, unit: 'شيكارة', unitPrice: 110000 }]),
    doc('pc1', 'purchaseCredit', '2026-12-08', 'sup1', [{ itemId: 'feed1', qty3: 1000, unit: 'شيكارة', unitPrice: 20000 }]),
  ];
  const report = itemHistoryReport({ item: feed, documents: docs, parties });
  const comp = report.rows.find((row) => row.number === 'N-c1');
  const credit = report.rows.find((row) => row.number === 'N-pc1');
  assert.equal(comp.qty3, -500);
  assert.equal(comp.balanceAfter3, 8000);
  // إشعار خصم: quantity is «—» (null), money negative, balance untouched.
  assert.equal(credit.qty3, null);
  assert.equal(credit.total, -20000);
  assert.equal(credit.balanceAfter3, 8000);
  const byLabel = Object.fromEntries(report.meta.summary.map((line) => [line.labelKey, line]));
  assert.deepEqual(
    [byLabel['reports.itemHistory.compensations'].qty3, byLabel['reports.itemHistory.compensations'].money],
    [500, 55000],
  );
  // Balance equation: purchases − sales + sale returns − purchase returns
  // − compensations = remaining (20 − 2.5 + 1 − 10 − 0.5 = 8 sacks).
  const q = (key) => byLabel[`reports.itemHistory.${key}`].qty3;
  assert.equal(
    q('purchases') - q('sales') + q('saleReturns') - q('purchaseReturns') - q('compensations'),
    q('remaining'),
  );
  assert.equal(q('remaining'), 8000);
});

test('item history print columns: expiry and stock balance are wide enough for one line', () => {
  const report = itemHistoryReport({ item: feed, documents, parties });
  const width = Object.fromEntries(report.columns.map((column) => [column.key, column.printWidth]));
  // Last two columns (الصلاحية، رصيد المخزون) wider than the old squeezed
  // 0.75/1.1, balance the widest numeric column after party/number.
  assert.ok(width.expiry >= 1.1, `expiry width ${width.expiry}`);
  assert.ok(width.balanceAfter3 >= 1.7, `balance width ${width.balanceAfter3}`);
  assert.ok(width.qty3 >= 1.7 && width.party >= 2.6);
});
