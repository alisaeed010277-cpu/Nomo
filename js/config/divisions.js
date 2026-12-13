// Division configuration. Division differences are DATA here, never forked code.
// Every business record carries a division: 'chicks' | 'feed' | 'meds' | 'shared'.
//
// M3 rules (owner's brief + addendum):
//   chicks  base unit 'كتكوت' (count), no alternate units, optional free-text 'السلالة'.
//   feed    base unit 'شيكارة' ALWAYS; optional 'طن' unit whose factor is the item's
//           'عدد الشكاير في الطن' (bagsPerTon); optional 'وزن الشيكارة (كجم)' and 'المرحلة'.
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
    altUnits: [{ name: 'طن', factorFrom: 'bagsPerTon' }],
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
    // expiry is required on purchases by default, but that is a SETTING now
    // (settings.private.medsExpiryRequired), not a hard rule of the division.
    expiryRequiredOnPurchase: false,
    lotOptional: true,
    expiryOptional: false,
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

/** Alt units for one item: static factors plus per-item factors (feed tons). */
export function itemAltUnits(divisionId, attrs) {
  const cfg = DIVISIONS[divisionId];
  if (!cfg) return [];
  const out = [];
  for (const unit of cfg.altUnits) {
    let factor = unit.factor;
    if (unit.factorFrom) {
      const raw = attrs ? attrs[unit.factorFrom] : null;
      factor = Number(raw);
      if (!Number.isFinite(factor) || factor <= 0) continue;
    }
    if (!Number.isFinite(factor) || factor <= 0) continue;
    out.push({ name: unit.name, factor });
  }
  return out;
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
