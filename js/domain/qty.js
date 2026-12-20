// Quantities are integer thousandths (qty3 = qty * 1000) of the line's chosen unit.
// Conversion to the base unit happens only when a stock movement is written.

import { parseScaled, divRoundHalfUp, groupThousands, toArabicDigits } from './money.js';
import { itemAltUnits } from '../config/divisions.js';

export function parseQty3(input) {
  return parseScaled(input, 3);
}

/** Factor of a unit name inside an item: 1 for the base unit, the alt factor otherwise. */
export function unitFactor(item, unitName) {
  if (!item) return 1;
  if (!unitName || unitName === item.baseUnit) return 1;
  const units = Array.isArray(item.altUnits) && item.altUnits.length
    ? item.altUnits
    : itemAltUnits(item.division, item.attrs);
  const found = units.find((unit) => unit.name === unitName);
  return found && Number(found.factor) > 0 ? Number(found.factor) : 1;
}

/**
 * A unit factor as integer thousandths. The factor itself may be fractional —
 * «عدد الشكاير في الطن» can be 20.5 — so it is never truncated to an integer:
 * the old Math.trunc(factor) silently converted tons at 20 sacks instead of 20.5.
 * Factors are entered with at most three decimals, so thousandths are exact.
 */
function factorMilli(item, unitName) {
  return Math.round(unitFactor(item, unitName) * 1000);
}

/** Line quantity converted to base units, in thousandths. */
export function toBaseQty3(item, qty3, unitName) {
  return divRoundHalfUp(Math.trunc(qty3) * factorMilli(item, unitName), 1000);
}

/** Base quantity back to a display unit. */
export function fromBaseQty3(item, baseQty3, unitName) {
  return divRoundHalfUp(Math.trunc(baseQty3) * 1000, factorMilli(item, unitName));
}

/** qty3 -> plain string with up to three decimals, trailing zeros trimmed. */
export function qty3ToPlain(qty3) {
  const value = Math.trunc(Number(qty3) || 0);
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  const whole = Math.floor(abs / 1000);
  const fraction = String(abs % 1000).padStart(3, '0').replace(/0+$/, '');
  return fraction ? `${sign}${whole}.${fraction}` : `${sign}${whole}`;
}

export function formatQty(qty3, options = {}) {
  const plain = groupThousands(qty3ToPlain(qty3));
  const text = options.digits === 'arabic' ? toArabicDigits(plain) : plain;
  const signed = qty3 < 0 ? `\u2066${text}\u2069` : text;
  return options.unit ? `${signed} ${options.unit}` : signed;
}

export function unitsForItem(item) {
  if (!item) return [];
  const extra = Array.isArray(item.altUnits) && item.altUnits.length
    ? item.altUnits
    : itemAltUnits(item.division, item.attrs);
  return [{ name: item.baseUnit, factor: 1 }, ...extra.filter((unit) => unit.name !== item.baseUnit)];
}
