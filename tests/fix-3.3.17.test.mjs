// 3.3.17: feed units — «كيلو» joins «شيكارة» and «طن» as a real buying/selling
// unit (client request), and طن/كيلو are always offered: when the item datum
// behind a unit (bagsPerTon / packWeightKg) is missing, saving is refused
// with the field to fill in instead of the unit silently disappearing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { itemAltUnits, itemUnitOptions } from '../js/config/divisions.js';
import { unitsForItem, unitFactor, toBaseQty3, fromBaseQty3 } from '../js/domain/qty.js';
import { replayStock, stockShortages } from '../js/domain/stock.js';
import { validateDocument } from '../js/store.js';
import { statementLineDetails, computeDocumentTotals } from '../js/domain/ledger.js';
import { validateBody } from '../js/sync/rules.js';
import { t } from '../js/i18n/ar.js';

// Sack 50 kg, 20 sacks per ton. Stored altUnits are the pre-3.3.17 shape
// (طن only): the kilo must still appear, derived from the attrs.
const feedItem = {
  id: 'feed1', division: 'feed', name: 'علف بادي', baseUnit: 'شيكارة',
  altUnits: [{ name: 'طن', factor: 20 }], tracksStock: true, defaultCost: 100000,
  attrs: { bagsPerTon: 20, packWeightKg: 50 },
};
const supplier = { id: 'sup1', division: 'feed', name: 'مورد', isSupplier: true, isCustomer: false };
const customer = { id: 'cus1', division: 'feed', name: 'عميل', isSupplier: false, isCustomer: true };

const doc = (overrides) => ({
  status: 'posted', division: 'feed', paidNow: 0,
  invoiceDiscount: { type: 'amount', value: 0 },
  createdAt: `${overrides.date}T08:00:00.000Z`, number: overrides.id, ...overrides,
});
const line = (qty3, unit, unitPrice) => ({
  itemId: 'feed1', qty3, unit, unitPrice, discountType: 'amount', discountValue: 0,
});

test('feed always offers sack, ton and kilo — kilo derived from sack weight', () => {
  assert.deepEqual(unitsForItem(feedItem).map((unit) => unit.name), ['شيكارة', 'طن', 'كيلو']);
  assert.equal(unitFactor(feedItem, 'طن'), 20);
  assert.equal(unitFactor(feedItem, 'كيلو'), 0.02);
  assert.deepEqual(itemAltUnits('feed', feedItem.attrs),
    [{ name: 'طن', factor: 20 }, { name: 'كيلو', factor: 0.02 }]);
  // Other divisions are untouched.
  assert.deepEqual(itemUnitOptions('chicks', {}), []);
  assert.deepEqual(itemUnitOptions('meds', { packSize: 250 }), []);
});

test('conversion is rational: whole sacks of kilos are exact at any sack weight', () => {
  assert.equal(toBaseQty3(feedItem, 50000, 'كيلو'), 1000, '50 kilos = 1 sack');
  assert.equal(toBaseQty3(feedItem, 1000, 'كيلو'), 20, '1 kilo = 0.02 sack');
  assert.equal(fromBaseQty3(feedItem, 1000, 'كيلو'), 50000);
  assert.equal(toBaseQty3(feedItem, 2000, 'طن'), 40000, '2 tons = 40 sacks');
  // A 30 kg sack: 1/30 rounds to 0.033 as a decimal factor and would leave
  // 0.01 sack of phantom residue over a whole sack — the rational path is exact.
  const thirty = { ...feedItem, attrs: { bagsPerTon: 33.333, packWeightKg: 30 } };
  assert.equal(toBaseQty3(thirty, 30000, 'كيلو'), 1000, '30 kilos of a 30 kg sack = 1 sack exactly');
  assert.equal(fromBaseQty3(thirty, 1000, 'كيلو'), 30000);
  assert.equal(toBaseQty3(thirty, 1000, 'كيلو'), 33, 'a single kilo rounds to the milli-sack grid');
});

test('missing unit data: unit offered, factor null, saving refused with the field named', () => {
  const bare = { ...feedItem, altUnits: [], attrs: {} };
  const units = unitsForItem(bare);
  assert.deepEqual(units.map((unit) => unit.name), ['شيكارة', 'طن', 'كيلو']);
  assert.equal(units[1].missing, 'bagsPerTon');
  assert.equal(units[2].missing, 'packWeightKg');
  assert.equal(unitFactor(bare, 'كيلو'), null);

  const buy = (unit) => validateDocument(
    doc({ id: 'x', type: 'purchase', date: '2026-12-22', partyId: 'sup1', lines: [line(1000, unit, 1000)] }),
    { items: [bare], parties: [supplier] },
  );
  assert.ok(buy('طن').errors.some((error) => error.code === 'validation.bagsPerTonMissing'));
  assert.ok(buy('كيلو').errors.some((error) => error.code === 'validation.packWeightMissing'));
  assert.equal(buy('شيكارة').errors.length, 0, 'the base unit never needs the attrs');
  // The Arabic messages name the exact field to fill in.
  assert.match(t('validation.bagsPerTonMissing'), /عدد الشكاير في الطن/);
  assert.match(t('validation.packWeightMissing'), /وزن الشيكارة/);
  assert.match(t('documents.packWeightMissing'), /وزن الشيكارة/);
});

test('mixed-unit invoice: purchase by ton, sale by kilo+sack+ton, return by kilo', () => {
  const documents = [
    // 2 tons × 20,000.00 = 40,000.00 → 40 sacks, average cost 1,000.00/sack.
    doc({ id: 'p1', type: 'purchase', date: '2026-12-01', partyId: 'sup1', lines: [line(2000, 'طن', 2000000)] }),
    // 10 kilos + 1 sack + 0.5 ton = 0.2 + 1 + 10 = 11.2 sacks out.
    doc({
      id: 's1', type: 'sale', date: '2026-12-03', partyId: 'cus1',
      lines: [line(10000, 'كيلو', 2500), line(1000, 'شيكارة', 110000), line(500, 'طن', 2200000)],
    }),
    // 5 kilos back = 0.1 sack.
    doc({ id: 'r1', type: 'saleReturn', date: '2026-12-05', partyId: 'cus1', lines: [line(5000, 'كيلو', 2500)] }),
  ];
  const result = replayStock({ documents, items: [feedItem] });
  const state = result.itemState.get('feed1');
  assert.equal(state.qty3, 28900, '40 − 11.2 + 0.1 = 28.9 sacks');
  assert.equal(state.valuePiasters, 2890000, '28.9 sacks × 1,000.00');
  assert.equal(result.docCosts.get('s1').totalCost, 1120000, 'sale cost 11.2 × 1,000.00');
  // Statement detail keeps the unit exactly as entered.
  const totals = computeDocumentTotals(documents[1]);
  const details = statementLineDetails(documents[1], totals, new Map([['feed1', feedItem]]));
  assert.deepEqual(details.map((detail) => detail.unit), ['كيلو', 'شيكارة', 'طن']);
});

test('fifty one-kilo sales empty a 50 kg sack with no phantom residue', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', date: '2026-12-01', partyId: 'sup1', lines: [line(1000, 'شيكارة', 100000)] }),
    ...Array.from({ length: 50 }, (_, index) => doc({
      id: `s${index}`, type: 'sale', date: '2026-12-02', partyId: 'cus1',
      createdAt: `2026-12-02T08:${String(index).padStart(2, '0')}:00.000Z`,
      lines: [line(1000, 'كيلو', 2500)],
    })),
  ];
  const state = replayStock({ documents, items: [feedItem] }).itemState.get('feed1');
  assert.equal(state.qty3, 0);
  assert.equal(state.valuePiasters, 0);
});

test('stock lock works in kilos: 50 kg sells, 51 kg against one sack is refused', () => {
  const documents = [
    doc({ id: 'p1', type: 'purchase', date: '2026-12-01', partyId: 'sup1', lines: [line(1000, 'شيكارة', 100000)] }),
  ];
  const candidate = (kilos) => doc({
    id: 'cand', type: 'sale', date: '2026-12-03', partyId: 'cus1', lines: [line(kilos * 1000, 'كيلو', 2500)],
  });
  assert.equal(stockShortages({ documents, items: [feedItem], candidate: candidate(50) }).length, 0);
  assert.equal(stockShortages({ documents, items: [feedItem], candidate: candidate(51) }).length, 1);
  // Mixed lines aggregate across units before the check: 30 kilos + 0.5 sack > 1 sack.
  const mixed = doc({
    id: 'cand2', type: 'sale', date: '2026-12-03', partyId: 'cus1',
    lines: [line(30000, 'كيلو', 2500), line(500, 'شيكارة', 110000)],
  });
  assert.equal(stockShortages({ documents, items: [feedItem], candidate: mixed }).length, 1);
});

test('kilo and ton lines travel through sync validation unchanged', () => {
  const itemBody = {
    id: 'feed1', division: 'feed', name: 'علف بادي', baseUnit: 'شيكارة',
    altUnits: [{ name: 'طن', factor: 20 }, { name: 'كيلو', factor: 0.02 }],
    attrs: { bagsPerTon: 20, packWeightKg: 50 },
  };
  assert.equal(validateBody('items', itemBody).ok, true);
  const documentBody = {
    id: 'doc1', division: 'feed', type: 'sale', number: 'FD-S-A-0001',
    date: '2026-12-22', partyId: 'cus1',
    lines: [
      { itemId: 'feed1', index: 0, qty3: 10000, unit: 'كيلو', unitPrice: 2500 },
      { itemId: 'feed1', index: 1, qty3: 500, unit: 'طن', unitPrice: 2200000 },
    ],
  };
  assert.equal(validateBody('documents', documentBody).ok, true);
});
