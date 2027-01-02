// Quantities are integer thousandths (qty3 = qty * 1000) of the line's chosen unit.
// Conversion to the base unit happens only when a stock movement is written.

import { parseScaled, mulDivRoundHalfUp, groupThousands, toArabicDigits } from './money.js';
import { itemUnitOptions } from '../config/divisions.js';

export function parseQty3(input) {
  return parseScaled(input, 3);
}

/**
 * Units offered for an item: the base unit plus every alt unit configured for
 * its division — for feed always شيكارة/طن/كيلو (3.3.17), even on items saved
 * before the kilo existed or with a stale stored altUnits snapshot. A unit
 * whose per-item datum is missing carries factor null and `missing`. Stored
 * alt units the division no longer configures (legacy records) stay available
 * after the configured ones so old lines keep converting.
 */
export function unitsForItem(item) {
  if (!item) return [];
  const stored = Array.isArray(item.altUnits) ? item.altUnits : [];
  const configured = itemUnitOptions(item.division, item.attrs).map((unit) => {
    if (!unit.missing) return unit;
    // A factor stored on the record itself (saved before the attrs existed,
    // or synced from an older client) still converts honestly.
    const saved = stored.find((row) => row && row.name === unit.name && Number(row.factor) > 0);
    return saved ? { name: unit.name, factor: Number(saved.factor), source: unit.source } : unit;
  });
  const names = new Set(configured.map((unit) => unit.name));
  const legacy = stored
    .filter((unit) => unit && unit.name !== item.baseUnit && !names.has(unit.name)
      && Number(unit.factor) > 0)
    .map((unit) => ({ name: unit.name, factor: Number(unit.factor) }));
  return [{ name: item.baseUnit, factor: 1 },
    ...configured.filter((unit) => unit.name !== item.baseUnit), ...legacy];
}

/**
 * Factor of a unit name inside an item: 1 for the base unit, the alt factor
 * otherwise, null for a configured unit whose per-item datum is not recorded
 * yet (طن without bagsPerTon, كيلو without packWeightKg) so callers can ask
 * for it instead of converting at a wrong rate. Unknown units fall back to 1.
 */
export function unitFactor(item, unitName) {
  if (!item) return 1;
  if (!unitName || unitName === item.baseUnit) return 1;
  const found = unitsForItem(item).find((unit) => unit.name === unitName);
  if (!found) return 1;
  return Number(found.factor) > 0 ? Number(found.factor) : null;
}

/**
 * Exact rational conversion for the feed units, straight from the item attrs
 * (entered with at most three decimals, so milli-attrs are exact integers):
 *   طن:   baseQty3 = qty3 × bagsPerTon
 *   كيلو: baseQty3 = qty3 ÷ packWeightKg
 * Going through the decimal factor instead would round 1/30 kg-sacks to
 * 0.033 and leave phantom residue: 30 kilos of a 30 kg sack must be exactly
 * one sack, and 50 one-kilo sales of a 50 kg sack exactly empty it.
 * Returns null when the unit is not one of these or its datum is missing.
 */
function feedRational(item, unitName) {
  if (!item || item.division !== 'feed') return null;
  const attrs = item.attrs || {};
  // Micro-attrs: exact for the three decimals the UI accepts, and a legacy
  // positive value below a thousandth (0.0004) still yields a non-zero
  // denominator instead of rounding to 0 and dividing by it. A value so
  // small it rounds to zero even here is not a usable datum: fall back to
  // the stored factor rather than crash the replay.
  if (unitName === 'طن' && Number(attrs.bagsPerTon) > 0) {
    const numerator = Math.round(Number(attrs.bagsPerTon) * 1000000);
    return numerator > 0 ? { numerator, denominator: 1000000 } : null;
  }
  if (unitName === 'كيلو' && Number(attrs.packWeightKg) > 0) {
    const denominator = Math.round(Number(attrs.packWeightKg) * 1000000);
    return denominator > 0 ? { numerator: 1000000, denominator } : null;
  }
  return null;
}

/**
 * A stored/legacy unit factor as integer millionths. The factor itself may be
 * fractional — «عدد الشكاير في الطن» can be 20.5, a kilo of a 30 kg sack is
 * 0.0333… — so it is never truncated: millionths keep a whole-sack quantity
 * of kilos exact even when only the stored decimal factor survives.
 */
function factorMicro(item, unitName) {
  const factor = unitFactor(item, unitName);
  // A positive factor below half a millionth would round to 0 and divide
  // by zero on the way back; clamp to the smallest representable step.
  return Math.max(1, Math.round((factor > 0 ? factor : 1) * 1000000));
}

/**
 * The unit a fresh editor line opens in when its item is picked. Feed is
 * sold by the ton at the client's office (Sara, 2027-01-02), so a feed SALE
 * line opens in طن whenever the item's bagsPerTon is recorded — with the
 * factor beside it so the caller scales the per-sack auto price to a ton
 * price instead of stranding a sack price on a ton. Without the datum there
 * is no honest ton, so the line stays in sacks exactly as before. Purchases,
 * returns and every other division keep the base unit: only the sale
 * default was asked for, and a return line inherits its source invoice.
 */
export function defaultLineUnit(item, docType) {
  if (item && docType === 'sale' && item.division === 'feed') {
    const ton = unitsForItem(item).find((unit) => unit.name === 'طن');
    if (ton && !ton.missing && Number(ton.factor) > 0) {
      return { unit: 'طن', factor: Number(ton.factor) };
    }
  }
  return { unit: item ? item.baseUnit : '', factor: 1 };
}

/** Line quantity converted to base units, in thousandths. */
export function toBaseQty3(item, qty3, unitName) {
  const rational = feedRational(item, unitName);
  if (rational) {
    return mulDivRoundHalfUp(qty3, rational.numerator, rational.denominator);
  }
  return mulDivRoundHalfUp(qty3, factorMicro(item, unitName), 1000000);
}

/** Base quantity back to a display unit. */
export function fromBaseQty3(item, baseQty3, unitName) {
  const rational = feedRational(item, unitName);
  if (rational) {
    return mulDivRoundHalfUp(baseQty3, rational.denominator, rational.numerator);
  }
  return mulDivRoundHalfUp(baseQty3, 1000000, factorMicro(item, unitName));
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
  // null means «no quantity» (e.g. a purchase-credit summary line): it must
  // print «—», never «0 شيكارة». A real zero stays «0» with its unit.
  if (qty3 === null || qty3 === undefined) return '—';
  const plain = groupThousands(qty3ToPlain(qty3));
  const text = options.digits === 'arabic' ? toArabicDigits(plain) : plain;
  const signed = qty3 < 0 ? `\u2066${text}\u2069` : text;
  return options.unit ? `${signed} ${options.unit}` : signed;
}

const CONVERSION_ATTRS = ['bagsPerTon', 'packWeightKg', 'packSize'];
// Units whose factor comes from a per-item attr: a missing factor blocks the
// unit in the invoice sheet, so filling the attr in later («استكمال الناقص»)
// cannot rewrite how an old line converted — no old line could use it.
const COMPLETABLE_UNITS = { feed: ['طن', 'كيلو'] };

function positiveOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

/**
 * True when moving an item from `before` to `after` would change how its
 * existing movements convert — the change the conversion lock refuses once
 * the item has movements. Completing a missing datum (empty/zero -> a value)
 * is NOT such a change: bagsPerTon/packWeightKg/packSize/packUnit may be
 * filled in, and a configured unit that had no factor may gain one. Changing
 * or clearing a recorded value, dropping/changing a stored alt-unit factor
 * (the name-only edit that used to regenerate altUnits from empty attrs and
 * silently lose a legacy factor), flipping stock tracking, the base unit or
 * the division all are. Every write path that can replace an item — the
 * editor, a backup merge, a conflict restore — must ask this same question.
 */
export function conversionChangeLocked(before, after) {
  if (!before || !after) return false;
  if (before.division !== after.division) return true;
  if (before.baseUnit !== after.baseUnit) return true;
  if ((before.tracksStock !== false) !== (after.tracksStock !== false)) return true;
  const beforeAttrs = before.attrs || {};
  const afterAttrs = after.attrs || {};
  for (const key of CONVERSION_ATTRS) {
    const was = positiveOrNull(beforeAttrs[key]);
    const now = positiveOrNull(afterAttrs[key]);
    if (was !== null && was !== now) return true;
  }
  const wasUnit = String(beforeAttrs.packUnit || '').trim();
  const nowUnit = String(afterAttrs.packUnit || '').trim();
  if (wasUnit && wasUnit !== nowUnit) return true;
  const completable = new Set(COMPLETABLE_UNITS[before.division] || []);
  const beforeFactors = new Map(unitsForItem(before)
    .filter((unit) => unit.name !== before.baseUnit)
    .map((unit) => [unit.name, positiveOrNull(unit.factor)]));
  const afterFactors = new Map(unitsForItem(after)
    .filter((unit) => unit.name !== after.baseUnit)
    .map((unit) => [unit.name, positiveOrNull(unit.factor)]));
  for (const name of new Set([...beforeFactors.keys(), ...afterFactors.keys()])) {
    const was = beforeFactors.has(name) ? beforeFactors.get(name) : null;
    const now = afterFactors.has(name) ? afterFactors.get(name) : null;
    if (was === now) continue;
    // Missing -> recorded is completion only for a configured unit that was
    // unusable without its attr; a brand-new legacy unit would change how
    // old lines in that unit convert (they fell back to factor 1).
    if (was === null && now !== null && completable.has(name) && beforeFactors.has(name)) continue;
    return true;
  }
  return false;
}
