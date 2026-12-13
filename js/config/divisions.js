// Division configuration. Division differences are DATA here, never forked code.
// Every business record carries a division: 'chicks' | 'feed' | 'meds' | 'shared'.

export const SHARED = 'shared';

export const DIVISION_IDS = ['chicks', 'feed', 'meds'];

export const DOCUMENT_TYPES = ['sale', 'purchase', 'saleReturn', 'purchaseReturn', 'compensation', 'purchaseCredit'];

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

export const DIVISIONS = {
  chicks: {
    id: 'chicks',
    nameAr: 'الكتاكيت',
    labelAr: 'كتاكيت',
    shortAr: 'كتاكيت',
    prefix: 'CH',
    baseUnitAr: 'كتكوت',
    altUnits: [{ name: 'ألف', factor: 1000 }],
    defaultTracksStock: true,
    lotRequiredOnPurchase: false,
    expiryRequiredOnPurchase: false,
    lotOptional: true,
    expiryAlerts: [],
    fefo: false,
    priceChangeHint: false,
    attrs: [
      { key: 'strain', labelAr: 'السلالة', type: 'text' },
      { key: 'hatchery', labelAr: 'المفرخة', type: 'text' },
    ],
    features: { bookings: false, mortality: false, deliverySchedule: false },
  },
  feed: {
    id: 'feed',
    nameAr: 'العلف',
    labelAr: 'علف',
    shortAr: 'علف',
    prefix: 'FD',
    baseUnitAr: 'كيلو',
    // 'شيكارة' factor is per item: item.attrs.packWeightKg (kg per sack).
    altUnits: [{ name: 'شيكارة', factorFrom: 'packWeightKg' }, { name: 'طن', factor: 1000 }],
    defaultTracksStock: true,
    lotRequiredOnPurchase: false,
    expiryRequiredOnPurchase: false,
    lotOptional: true,
    expiryAlerts: [],
    fefo: false,
    priceChangeHint: true,
    attrs: [
      { key: 'stage', labelAr: 'المرحلة', type: 'text' },
      { key: 'packWeightKg', labelAr: 'وزن الشيكارة (كجم)', type: 'number' },
    ],
    features: { bookings: false, mortality: false, deliverySchedule: false },
  },
  meds: {
    id: 'meds',
    nameAr: 'الأدوية',
    labelAr: 'أدوية',
    shortAr: 'أدوية',
    prefix: 'MD',
    baseUnitAr: 'عبوة',
    altUnits: [{ name: 'كرتونة', factor: 1 }],
    defaultTracksStock: true,
    lotRequiredOnPurchase: true,
    expiryRequiredOnPurchase: true,
    lotOptional: false,
    expiryAlerts: [30, 60, 90],
    fefo: true,
    priceChangeHint: false,
    attrs: [
      { key: 'activeIngredient', labelAr: 'المادة الفعالة', type: 'text' },
      { key: 'manufacturer', labelAr: 'الشركة المنتجة', type: 'text' },
      { key: 'form', labelAr: 'الشكل', type: 'text' },
    ],
    features: { bookings: false, mortality: false, deliverySchedule: false },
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

// Alt units for one item: static factors plus per-item factors (feed sacks).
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
