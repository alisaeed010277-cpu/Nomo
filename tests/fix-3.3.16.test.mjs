// 3.3.16: detailed party statements — every invoice in a customer/supplier
// statement shows its items underneath (name, quantity and unit, unit price,
// discount, line net). Display only: no movement, total or balance changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildStatement, statementLineDetails, computeDocumentTotals } from '../js/domain/ledger.js';
import { buildStatementPlan } from '../js/docs/documents.js';
import { statementSheet, buildWorkbook } from '../js/docs/xlsx.js';

const items = [
  { id: 'feed1', name: 'علف بادي', division: 'feed', baseUnit: 'كجم' },
  { id: 'feed2', name: 'علف نامي', division: 'feed', baseUnit: 'شيكارة' },
  { id: 'med1', name: 'مضاد حيوي', division: 'meds', baseUnit: 'عبوة', attrs: { packSize: 100, packUnit: 'مل' } },
];
const doc = (overrides) => ({
  deletedAt: null, status: 'posted', division: 'feed', partyId: 'p1', paidNow: 0, ...overrides,
});

// Purchase: 10 kg x 40.00 = 400.00 with a 20.00 line discount, plus
// 2 sacks x 900.00 = 1,800.00; invoice discount 180.00 spread over the lines.
// Subtotal after line discount 2,180.00; total 2,000.00.
const purchase = doc({
  id: 'pur1', type: 'purchase', date: '2026-12-01', createdAt: '2026-12-01T08:00:00Z', number: 'FD-P-A-0001',
  invoiceDiscount: { type: 'amount', value: 18000 },
  lines: [
    { itemId: 'feed1', qty3: 10000, unit: 'كجم', unitPrice: 4000, discountType: 'amount', discountValue: 2000 },
    { itemId: 'feed2', qty3: 2000, unit: 'شيكارة', unitPrice: 90000 },
  ],
});
const purchaseReturn = doc({
  id: 'ret1', type: 'purchaseReturn', date: '2026-12-05', createdAt: '2026-12-05T08:00:00Z', number: 'FD-PR-A-0001',
  lines: [{ itemId: 'feed2', qty3: 1000, unit: 'شيكارة', unitPrice: 90000 }],
});
const sale = doc({
  id: 'sale1', type: 'sale', date: '2026-12-03', createdAt: '2026-12-03T08:00:00Z', number: 'FD-S-A-0001', division: 'meds',
  lines: [
    { itemId: 'med1', qty3: 3000, unit: 'عبوة', unitPrice: 15000 },
    { itemId: 'feed1', qty3: 2500, unit: 'كجم', unitPrice: 5000 },
  ],
});

test('line details: name, quantity, unit, price, discount, net summing to the total', () => {
  const totals = computeDocumentTotals(purchase);
  assert.equal(totals.total, 200000);
  const details = statementLineDetails(purchase, totals, new Map(items.map((i) => [i.id, i])));
  assert.equal(details.length, 2);
  assert.equal(details[0].name, 'علف بادي');
  assert.equal(details[0].qty3, 10000);
  assert.equal(details[0].unit, 'كجم');
  assert.equal(details[0].unitPrice, 4000);
  assert.equal(details[0].gross, 40000);
  // 20.00 line discount + its share of the 180.00 invoice discount
  assert.ok(details[0].discount > 2000);
  assert.equal(details[1].unit, 'شيكارة');
  assert.equal(details.reduce((sum, d) => sum + d.net, 0), totals.total);
  assert.equal(details.reduce((sum, d) => sum + d.gross - d.discount, 0), totals.total);
});

test('supplier statement details purchases and returns, balances untouched', () => {
  const rows = buildStatement({
    partyId: 'p1', role: 'supplier', documents: [purchase, purchaseReturn], payments: [], openingBalances: [], items,
  });
  assert.deepEqual(rows.map((r) => [r.credit, r.debit, r.balanceAfter]), [
    [200000, 0, 200000],
    [0, 90000, 110000],
  ]);
  assert.equal(rows[0].details.length, 2);
  assert.equal(rows[1].details.length, 1);
  assert.equal(rows[1].details[0].net, 90000);
  // Same statement without items: identical money, only names degrade.
  const bare = buildStatement({
    partyId: 'p1', role: 'supplier', documents: [purchase, purchaseReturn], payments: [], openingBalances: [],
  });
  assert.deepEqual(
    bare.map((r) => [r.debit, r.credit, r.balanceAfter]),
    rows.map((r) => [r.debit, r.credit, r.balanceAfter]),
  );
});

test('customer statement details sales, meds name carries pack size', () => {
  const rows = buildStatement({
    partyId: 'p1', role: 'customer', documents: [sale], payments: [], openingBalances: [], items,
  });
  assert.equal(rows[0].debit, 57500); // 3 x 150.00 + 2.5 x 50.00
  assert.equal(rows[0].details[0].name, 'مضاد حيوي 100 مل');
  assert.equal(rows[0].details[1].qty3, 2500);
  assert.equal(rows[0].details.reduce((sum, d) => sum + d.net, 0), 57500);
});

test('print plan and Excel show the detail rows, totals from movements only', () => {
  const movements = [{
    date: '2026-12-01', label: 'فاتورة مشتريات', reference: 'FD-P-A-0001',
    debit: 0, credit: 200000, balance: 200000,
    details: statementLineDetails(purchase, null, new Map(items.map((i) => [i.id, i]))),
  }];
  const totals = { debit: 0, credit: 200000 };
  const plan = buildStatementPlan({
    party: { name: 'مورد', isSupplier: true }, movements, settings: { public: {} },
    period: '', opening: 0, closing: 200000, totals, role: 'supplier',
  });
  const text = JSON.stringify(plan);
  assert.match(text, /علف بادي/);
  assert.match(text, /علف نامي/);
  assert.match(text, /خصم/);
  assert.match(text, /لا تدخل في الإجماليات/);
  assert.match(text, /2,000\.00/);

  const sheet = statementSheet({ party: { name: 'مورد' }, movements, opening: 0, closing: 200000, totals });
  assert.equal(sheet.rows.length, 3); // movement + two item lines
  assert.match(sheet.rows[1][2], /علف بادي — 10 كجم × 40\.00/);
  // Detail nets live in their own column; debit/credit stay blank there.
  assert.equal(sheet.rows[1][7].value + sheet.rows[2][7].value, 2000);
  assert.equal(sheet.rows[1][4], '');
  assert.equal(sheet.rows[1][5], '');
  assert.equal(sheet.totals[5].value, 2000); // not doubled by the detail rows
  assert.match(sheet.note, /لا تدخل في الإجماليات/);
});

test('Excel debit/credit column sums equal the printed totals, supplier and customer', () => {
  const itemById = new Map(items.map((i) => [i.id, i]));
  const cases = [
    { // supplier: purchase 2,000 credit, return 900 debit, closing 1,100
      movements: [
        { date: '2026-12-01', label: 'فاتورة مشتريات', reference: 'FD-P-A-0001', debit: 0, credit: 200000, balance: 200000, details: statementLineDetails(purchase, null, itemById) },
        { date: '2026-12-05', label: 'مرتجع مشتريات', reference: 'FD-PR-A-0001', debit: 90000, credit: 0, balance: 110000, details: statementLineDetails(purchaseReturn, null, itemById) },
      ],
      totals: { debit: 90000, credit: 200000 }, closing: 110000,
    },
    { // customer: sale 575 debit, closing 575
      movements: [
        { date: '2026-12-03', label: 'فاتورة مبيعات', reference: 'FD-S-A-0001', debit: 57500, credit: 0, balance: 57500, details: statementLineDetails(sale, null, itemById) },
      ],
      totals: { debit: 57500, credit: 0 }, closing: 57500,
    },
  ];
  for (const { movements, totals, closing } of cases) {
    const sheet = statementSheet({ party: { name: 'طرف' }, movements, opening: 0, closing, totals });
    const columnSum = (index) => sheet.rows.reduce(
      (sum, row) => sum + (row[index] && typeof row[index] === 'object' ? row[index].value : 0), 0,
    );
    assert.equal(columnSum(4), sheet.totals[4].value); // debit column = printed total
    assert.equal(columnSum(5), sheet.totals[5].value); // credit column = printed total
    assert.match(sheet.note, /تفصيل لها فقط/);
    const xml = new TextDecoder().decode(buildWorkbook({ sheets: [sheet] }));
    assert.match(xml, /لا تدخل في الإجماليات/);
    assert.match(xml, /إجمالي الصنف \(تفصيل فقط\)/);
  }
});

test('screen statement builder attaches the same details', () => {
  const source = readFileSync(new URL('../js/ui/views/parties.js', import.meta.url), 'utf8');
  assert.match(source, /details: statementLineDetails\(document, totals, itemById\)/);
});

test('printed footer signature is المستقبل للدواجن والأعلاف, larger, on every page', () => {
  const movements = buildStatement({
    partyId: 'p1', role: 'supplier', documents: [purchase], payments: [], openingBalances: [], items,
  });
  const plan = buildStatementPlan({
    settings: { public: {} }, party: { name: 'مورد', isSupplier: true }, role: 'supplier',
    movements, period: '', opening: 0, closing: 200000, totals: { debit: 0, credit: 200000 },
  });
  for (const page of plan.pages) {
    const brand = page.ops.find((op) => op.type === 'text' && op.text === 'المستقبل للدواجن والأعلاف' && op.align === 'left');
    assert.ok(brand, 'footer signature present');
    assert.ok(page.ops.some((op) => op.type === 'image' && String(op.source).startsWith('data:image/png;base64,')), 'footer logo beside the name');
    assert.equal(page.ops.some((op) => op.type === 'text' && op.text === 'نمو'), false);
  }
});
