// Per-division item units (M3): chicks by count, feed by the sack with an optional ton
// unit, medicines by the pack with a composed name and the duplicate rule.

import test from 'node:test';
import assert from 'node:assert/strict';
import { DIVISIONS, itemAltUnits, itemDisplayName, itemIdentityKey, MEDS_PACK_UNITS } from '../js/config/divisions.js';
import { unitsForItem, toBaseQty3, unitFactor, fromBaseQty3 } from '../js/domain/qty.js';

test('chicks have no alternate unit and count as pieces', () => {
  const item = { id: 'c', division: 'chicks', name: 'كتكوت كوب', baseUnit: 'كتكوت', attrs: { strain: 'Cobb 500' } };
  assert.deepEqual(itemAltUnits('chicks', item.attrs), []);
  assert.deepEqual(unitsForItem(item).map((unit) => unit.name), ['كتكوت']);
  assert.equal(itemDisplayName(item), 'كتكوت كوب');
});

test('feed is counted in sacks and converts tons with the item bags-per-ton', () => {
  const item = { id: 'f', division: 'feed', name: 'علف بادي', baseUnit: 'شيكارة', attrs: { bagsPerTon: 20, packWeightKg: 50 } };
  const units = unitsForItem(item);
  assert.deepEqual(units.map((unit) => unit.name), ['شيكارة', 'طن', 'كيلو']);
  assert.equal(unitFactor(item, 'طن'), 20);
  assert.equal(toBaseQty3(item, 3000, 'طن'), 60000, '3 tons = 60 sacks in thousandths');
  assert.equal(fromBaseQty3(item, 60000, 'طن'), 3000);
});

test('a feed item without the unit data still offers ton and kilo, marked missing', () => {
  const item = { id: 'f', division: 'feed', name: 'علف', baseUnit: 'شيكارة', attrs: {} };
  const units = unitsForItem(item);
  assert.deepEqual(units.map((unit) => unit.name), ['شيكارة', 'طن', 'كيلو']);
  assert.equal(units[1].missing, 'bagsPerTon');
  assert.equal(units[2].missing, 'packWeightKg');
  assert.equal(unitFactor(item, 'طن'), null, 'no silent conversion at a wrong rate');
  assert.equal(unitFactor(item, 'وحدة مجهولة'), 1, 'an unknown unit falls back to 1, never NaN');
});

test('a medicine name is composed from the name, the pack size and the pack unit', () => {
  const item = { id: 'm', division: 'meds', name: 'أموكسيسيلين', baseUnit: 'عبوة', attrs: { packSize: 250, packUnit: 'مل' } };
  assert.equal(itemDisplayName(item), 'أموكسيسيلين 250 مل');
  assert.equal(itemDisplayName({ ...item, attrs: { packSize: 500, packUnit: 'جم' } }), 'أموكسيسيلين 500 جم');
  assert.equal(itemDisplayName({ ...item, attrs: {} }), 'أموكسيسيلين');
  assert.equal(itemDisplayName({ ...item, attrs: { packSize: 1, packUnit: 'لتر' } }), 'أموكسيسيلين 1 لتر');
  assert.deepEqual(MEDS_PACK_UNITS, ['مل', 'جم', 'كجم', 'لتر', 'قطعة']);
});

test('the medicine duplicate rule uses name + size + unit, not the name alone', () => {
  const a = { division: 'meds', name: 'أموكسيسيلين', attrs: { packSize: 250, packUnit: 'مل' } };
  const b = { division: 'meds', name: 'أموكسيسيلين', attrs: { packSize: 500, packUnit: 'مل' } };
  const c = { division: 'meds', name: 'أموكسيسيلين', attrs: { packSize: 250, packUnit: 'جم' } };
  assert.notEqual(itemIdentityKey(a), itemIdentityKey(b));
  assert.notEqual(itemIdentityKey(a), itemIdentityKey(c));
  assert.equal(itemIdentityKey(a), itemIdentityKey({ division: 'meds', name: 'أموكسيسيلين', attrs: { packSize: 250.0, packUnit: 'مل' } }));
});

test('every division declares its base unit and hides what it does not use', () => {
  assert.equal(DIVISIONS.chicks.baseUnitAr, 'كتكوت');
  assert.equal(DIVISIONS.feed.baseUnitAr, 'شيكارة');
  assert.equal(DIVISIONS.meds.baseUnitAr, 'عبوة');
  assert.equal(DIVISIONS.chicks.features.stockValue, false, 'the chicks dashboard hides stock value');
  assert.equal(DIVISIONS.meds.fefo, true);
  assert.equal(DIVISIONS.chicks.lotRequiredOnPurchase, false);
  assert.equal(DIVISIONS.meds.lotRequiredOnPurchase, false, 'M3: expiry only, never a lot');
});
