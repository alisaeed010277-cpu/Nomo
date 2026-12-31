// Division configuration. Division differences are DATA here, never forked code.
// Every business record carries a division: 'chicks' | 'feed' | 'meds' | 'shared'.
//
// M3 rules (owner's brief + addendum):
//   chicks  base unit 'كتكوت' (count), no alternate units, optional free-text 'السلالة'.
//   feed    base unit 'شيكارة' ALWAYS; 'طن' unit whose factor is the item's
//           'عدد الشكاير في الطن' (bagsPerTon) and 'كيلو' unit whose factor is
//           1 / 'وزن الشيكارة (كجم)' (packWeightKg). Both units are always
//           offered (3.3.17, client request); when the attr behind one is not
//           recorded the UI asks for it instead of hiding the unit.
//   meds    base unit 'عبوة'; each pack size is a separate item; packSize + packUnit
//           compose the displayed name; expiry month/year only, no lots.

export const SHARED = 'shared';

export const DIVISION_IDS = ['chicks', 'feed', 'meds'];

// Kept in the data model for old records; only the first four are offered in the UI.
export const DOCUMENT_TYPES = ['sale', 'purchase', 'saleReturn', 'purchaseReturn', 'compensation', 'purchaseCredit'];

/** Document types the menus offer. The other two stay readable but are hidden. */
export const VISIBLE_DOCUMENT_TYPES = ['sale', 'purchase', 'saleReturn', 'purchaseReturn'];

// Type code used inside document numbers: CH-S-A-0001
export const DOCUMENT_TYPE_CODE = {
  sale: 'S',
  purchase: 'P',
  saleReturn: 'SR',
  purchaseReturn: 'PR',
  compensation: 'C',
  purchaseCredit: 'PC',
};

export const DOCUMENT_TYPE_ROLE = {
  sale: 'customer',
  purchase: 'supplier',
  saleReturn: 'customer',
  purchaseReturn: 'supplier',
  compensation: 'customer',
  purchaseCredit: 'supplier',
};

export const PURCHASE_TYPES = ['purchase', 'purchaseReturn', 'purchaseCredit'];

export const MEDS_PACK_UNITS = ['مل', 'جم', 'كجم', 'لتر', 'قطعة'];

export const DIVISIONS = {
  chicks: {
    id: 'chicks',
    nameAr: 'الكتاكيت',
    labelAr: 'كتاكيت',
    shortAr: 'كتاكيت',
    prefix: 'CH',
    baseUnitAr: 'كتكوت',
    // The owner removed the 'ألف' unit: chicks are sold by count.
    altUnits: [],
    defaultTracksStock: true,
    lotRequiredOnPurchase: false,
    expiryRequiredOnPurchase: false,
    lotOptional: true,
    expiryOptional: true,
    expiryAlerts: [],
    fefo: false,
    priceChangeHint: false,
    attrs: [
      { key: 'strain', labelAr: 'السلالة', type: 'text', optional: true },
    ],
    features: { bookings: false, mortality: false, deliverySchedule: false, compensation: false, stockValue: false },
  },
  feed: {
    id: 'feed',
    nameAr: 'العلف',
    labelAr: 'علف',
    shortAr: 'علف',
    prefix: 'FD',
    baseUnitAr: 'شيكارة',
    // 'طن' factor is per item: item.attrs.bagsPerTon (number of sacks in a ton).
    // 'كيلو' factor is the inverse of item.attrs.packWeightKg (sack weight in kg):
    // one kilo is 1/weight of a sack. Conversion uses the attrs rationally
    // (see domain/qty.js), never the rounded decimal factor, so 30 kilos of a
    // 30 kg sack are exactly one sack.
    altUnits: [
      { name: 'طن', factorFrom: 'bagsPerTon' },
      { name: 'كيلو', factorFrom: 'packWeightKg', inverse: true },
    ],
    defaultTracksStock: true,
    lotRequiredOnPurchase: false,
    expiryRequiredOnPurchase: false,
    lotOptional: true,
    expiryOptional: true,
    expiryAlerts: [],
    fefo: false,
    priceChangeHint: true,
    attrs: [
      { key: 'packWeightKg', labelAr: 'وزن الشيكارة (كجم)', type: 'number', optional: true },
      { key: 'bagsPerTon', labelAr: 'عدد الشكاير في الطن', type: 'number', optional: true },
      { key: 'stage', labelAr: 'المرحلة', type: 'text', optional: true },
    ],
    features: { bookings: false, mortality: false, deliverySchedule: false, compensation: false, stockValue: true },
  },
  meds: {
    id: 'meds',
    nameAr: 'الأدوية',
    labelAr: 'أدوية',
    shortAr: 'أدوية',
    prefix: 'MD',
    baseUnitAr: 'عبوة',
    altUnits: [],
    defaultTracksStock: true,
    lotRequiredOnPurchase: false,
    // Expiry is optional on purchases since 3.3.11: a line may carry a
    // month/year for FEFO and alerts, or none at all.
    expiryRequiredOnPurchase: false,
    lotOptional: true,
    expiryOptional: true,
    expiryAlerts: [30, 60, 90],
    fefo: true,
    priceChangeHint: false,
    attrs: [
      { key: 'packSize', labelAr: 'حجم العبوة', type: 'number', optional: true },
      { key: 'packUnit', labelAr: 'وحدة الحجم', type: 'select', options: MEDS_PACK_UNITS, optional: true },
      { key: 'activeIngredient', labelAr: 'المادة الفعالة', type: 'text', optional: true },
      { key: 'manufacturer', labelAr: 'الشركة المنتجة', type: 'text', optional: true },
    ],
    features: { bookings: false, mortality: false, deliverySchedule: false, compensation: false, stockValue: true },
  },
};

export function isDivision(id) {
  return DIVISION_IDS.includes(id);
}

/**
 * Whether a division's stock value counts in the consolidated «قيمة
 * المخزون» figure (CB-25): chicks hides stock value on its own
 * dashboard, so the consolidated dashboard, the consolidated valuation
 * report and the items Excel total all leave it out — one rule, read
 * from here, instead of three readings that disagreed by the whole
 * chicks shelf.
 */
export function divisionCountsStockValue(id) {
  return Boolean(DIVISIONS[id] && DIVISIONS[id].features && DIVISIONS[id].features.stockValue);
}

export function divisionConfig(id) {
  return DIVISIONS[id] || null;
}

// Label used inside mixed-division screens: 'أحمد علي (علف)'
export function divisionSuffix(id) {
  const cfg = DIVISIONS[id];
  return cfg ? ` (${cfg.labelAr})` : '';
}

export function divisionNameAr(id) {
  if (id === SHARED) return 'مشترك';
  if (id === 'consolidated') return 'المجمّع';
  const cfg = DIVISIONS[id];
  return cfg ? cfg.nameAr : String(id);
}

/**
 * Every alt unit configured for a division, for one item's attrs. A unit whose
 * per-item factor source is not recorded comes back with factor null and
 * `missing` naming the attr to fill in, so the UI can offer the unit and ask
 * for the missing datum instead of the unit silently disappearing (3.3.17).
 */
export function itemUnitOptions(divisionId, attrs) {
  const cfg = DIVISIONS[divisionId];
  if (!cfg) return [];
  const out = [];
  for (const unit of cfg.altUnits) {
    let factor = unit.factor;
    if (unit.factorFrom) {
      const raw = Number(attrs ? attrs[unit.factorFrom] : null);
      if (!Number.isFinite(raw) || raw <= 0) {
        out.push({ name: unit.name, factor: null, missing: unit.factorFrom, source: unit.factorFrom });
        continue;
      }
      factor = unit.inverse ? 1 / raw : raw;
    }
    if (!Number.isFinite(factor) || factor <= 0) continue;
    out.push({ name: unit.name, factor, ...(unit.factorFrom ? { source: unit.factorFrom } : {}) });
  }
  return out;
}

/** Alt units with a usable factor only — the shape stored on the item record. */
export function itemAltUnits(divisionId, attrs) {
  return itemUnitOptions(divisionId, attrs)
    .filter((unit) => unit.factor > 0)
    .map((unit) => ({ name: unit.name, factor: unit.factor }));
}

/**
 * The name shown for an item everywhere (search, invoices, statements, exports).
 * Medicines compose name + pack size + unit, e.g. 'أموكسيسيلين 250 مل'.
 */
export function itemDisplayName(item) {
  if (!item) return '';
  const attrs = item.attrs || {};
  if (item.division === 'meds') {
    const size = Number(attrs.packSize);
    const unit = attrs.packUnit ? String(attrs.packUnit).trim() : '';
    if (Number.isFinite(size) && size > 0 && unit) return `${item.name} ${trimNumber(size)} ${unit}`;
    if (Number.isFinite(size) && size > 0) return `${item.name} ${trimNumber(size)}`;
    if (unit) return `${item.name} ${unit}`;
  }
  return item.name;
}

function trimNumber(value) {
  return String(Number(value.toFixed(3)));
}

/** Duplicate key for medicines: normalised name + size + unit (not just the name). */
export function itemIdentityKey(item) {
  const attrs = (item && item.attrs) || {};
  const size = Number(attrs.packSize);
  return [
    String(item && item.name ? item.name : '').trim(),
    Number.isFinite(size) && size > 0 ? trimNumber(size) : '',
    attrs.packUnit ? String(attrs.packUnit).trim() : '',
  ].join('|');
}

/** Which document types the UI offers for a division. */
export function visibleDocumentTypes() {
  return VISIBLE_DOCUMENT_TYPES.slice();
}
