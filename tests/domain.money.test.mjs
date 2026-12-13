// Money, quantity parsing and proportional distribution.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  divRoundHalfUp, lineTotal, costFor, applyBasisPoints, parseMoney, parseScaled,
  formatMoney, piastersToPlain, distributeProportionally, toWesternDigits, toArabicDigits,
} from '../js/domain/money.js';
import { parseQty3, unitFactor, toBaseQty3, formatQty, unitsForItem } from '../js/domain/qty.js';

test('divRoundHalfUp rounds half away from zero, both signs', () => {
  assert.equal(divRoundHalfUp(5, 2), 3);
  assert.equal(divRoundHalfUp(4, 2), 2);
  assert.equal(divRoundHalfUp(-5, 2), -3);
  assert.equal(divRoundHalfUp(7, 3), 2);
  assert.equal(divRoundHalfUp(-7, 3), -2);
  assert.equal(divRoundHalfUp(1, 3), 0);
  assert.throws(() => divRoundHalfUp(1, 0));
});

test('line total uses qty3 and piasters with one shared rounding', () => {
  assert.equal(lineTotal(1000, 1500), 1500); // 1 x 15.00
  assert.equal(lineTotal(1500, 1000), 1500); // 1.5 x 10.00
  assert.equal(lineTotal(333, 100), 33); // 0.333 x 1.00 = 0.333 -> 0.33
  assert.equal(lineTotal(500, 1), 1); // 0.5 piaster rounds up
});

test('cost for qty3 at a milli-piaster unit cost', () => {
  assert.equal(costFor(50000, 2000000), 100000); // 50 units at 20.00
  assert.equal(costFor(1000, 1500000), 1500);
});

test('basis points and percentages', () => {
  assert.equal(applyBasisPoints(10000, 500), 500); // 5% of 100
  assert.equal(applyBasisPoints(10000, 250), 250);
  assert.equal(applyBasisPoints(1, 5000), 1); // 0.5 piaster rounds up
});

test('parseMoney accepts Arabic-Indic digits and Arabic separators', () => {
  assert.equal(parseMoney('1234.50'), 123450);
  assert.equal(parseMoney('١٢٣٤٫٥'), 123450);
  assert.equal(parseMoney('1,234.56'), 123456);
  assert.equal(parseMoney('١٬٢٣٤'), 123400);
  assert.equal(parseMoney('-12.345'), -1235);
  assert.equal(parseMoney(''), null);
  assert.equal(parseMoney('abc'), null);
  assert.equal(parseMoney('.'), null);
});

test('parseScaled keeps the requested precision', () => {
  assert.equal(parseScaled('1.2345', 3), 1235);
  assert.equal(parseScaled('1.2344', 3), 1234);
  assert.equal(parseScaled('0.001', 3), 1);
  assert.equal(parseQty3('٢٫٥'), 2500);
});

test('formatting piasters is stable and grouped', () => {
  assert.equal(piastersToPlain(123450), '1234.50');
  assert.equal(piastersToPlain(-5), '-0.05');
  assert.equal(formatMoney(123450), '1,234.50');
  // one numbering system, separators included: the Arabic decimal and thousands marks
  assert.equal(formatMoney(123450, { digits: 'arabic' }), '١٬٢٣٤٫٥٠');
  assert.equal(formatMoney(123450, { decimals: 0 }), '1,235');
  assert.equal(toWesternDigits('١٢٣'), '123');
  assert.equal(toArabicDigits('123'), '١٢٣');
});

test('distribution sums exactly to the total, awkward remainders included', () => {
  const shares = distributeProportionally(10000, { chicks: 3334, feed: 3333, meds: 3333 });
  assert.equal(shares.chicks + shares.feed + shares.meds, 10000);
  const thirds = distributeProportionally(100, { a: 1, b: 1, c: 1 });
  assert.equal(thirds.a + thirds.b + thirds.c, 100);
  const lopsided = distributeProportionally(7, { a: 1, b: 1, c: 1 });
  assert.equal(lopsided.a + lopsided.b + lopsided.c, 7);
  const weighted = distributeProportionally(999, { a: 5, b: 3, c: 2 });
  assert.equal(weighted.a, 499);
  assert.equal(weighted.a + weighted.b + weighted.c, 999);
  const zero = distributeProportionally(500, { a: 0, b: 0, c: 0 });
  assert.equal(zero.a, 500);
  assert.equal(zero.b, 0);
});

test('unit factors and base quantities', () => {
  const feedItem = {
    division: 'feed',
    baseUnit: 'كيلو',
    altUnits: [{ name: 'شيكارة', factor: 50 }, { name: 'طن', factor: 1000 }],
    attrs: { packWeightKg: 50 },
  };
  assert.equal(unitFactor(feedItem, 'كيلو'), 1);
  assert.equal(unitFactor(feedItem, 'شيكارة'), 50);
  assert.equal(unitFactor(feedItem, 'طن'), 1000);
  assert.equal(toBaseQty3(feedItem, 2000, 'شيكارة'), 100000); // 2 sacks = 100 kg
  assert.deepEqual(unitsForItem(feedItem).map((unit) => unit.name), ['كيلو', 'شيكارة', 'طن']);
  assert.equal(formatQty(2500, { unit: 'كيلو' }), '2.5 كيلو');
  assert.equal(formatQty(1000), '1');
});

test('negative amounts stay readable inside right-to-left text', () => {
  // the minus must not drift to the wrong end of the number in RTL
  const negative = formatMoney(-7177925);
  assert.equal(negative, '\u2066-71,779.25\u2069');
  assert.equal(formatMoney(7177925), '71,779.25');
  const negativeQty = formatQty(-2500, { unit: 'كيلو' });
  assert.equal(negativeQty, '\u2066-2.5\u2069 كيلو');
  assert.equal(formatQty(2500, { unit: 'كيلو' }), '2.5 كيلو');
});
