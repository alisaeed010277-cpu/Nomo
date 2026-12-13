// Division configuration — differences are configuration, never forked code.
export const DIVISION_CONFIG = {
  chicks: {
    id: 'chicks', nameAr: 'الكتاكيت', prefix: 'CH', icon: '🐣',
    colour: '#ea7a1f', colourDark: '#f59e0b',
    baseUnit: 'كتكوت', altUnits: [{ name: 'ألف', factor: 1000 }],
    tracksStockDefault: true, expiryRequired: false, lotRequired: false,
    attrs: [
      { key: 'strain', labelAr: 'السلالة' },
      { key: 'hatchery', labelAr: 'المعمل' },
    ],
    flags: { priceChangeHint: false, fefo: false, nearExpiry: false },
    // Later-phase hooks: bookings, mortality-compensation workflow, delivery schedule.
  },
  feed: {
    id: 'feed', nameAr: 'العلف', prefix: 'FD', icon: '🌾',
    colour: '#1d9e6c', colourDark: '#34d399',
    baseUnit: 'كيلو', altUnits: [{ name: 'شيكارة', factorFromAttr: 'packWeightKg' }, { name: 'طن', factor: 1000 }],
    tracksStockDefault: true, expiryRequired: false, lotRequired: false,
    attrs: [
      { key: 'stage', labelAr: 'المرحلة' },
      { key: 'packWeightKg', labelAr: 'وزن الشيكارة (كجم)', numeric: true },
    ],
    flags: { priceChangeHint: true, fefo: false, nearExpiry: false },
  },
  meds: {
    id: 'meds', nameAr: 'الأدوية', prefix: 'MD', icon: '💊',
    colour: '#2563eb', colourDark: '#60a5fa',
    baseUnit: 'عبوة', altUnits: [{ name: 'كرتونة', factor: null }],
    tracksStockDefault: true, expiryRequired: true, lotRequired: true,
    attrs: [
      { key: 'activeIngredient', labelAr: 'المادة الفعالة' },
      { key: 'manufacturer', labelAr: 'الشركة المنتجة' },
      { key: 'form', labelAr: 'الشكل' },
    ],
    flags: { priceChangeHint: false, fefo: true, nearExpiry: true },
  },
};
export const DIVISION_IDS = Object.keys(DIVISION_CONFIG);
export const DOC_TYPE_PREFIX = {
  sale: 'S', purchase: 'P', saleReturn: 'SR', purchaseReturn: 'PR', compensation: 'C', purchaseCredit: 'PC',
};
export function itemUnits(item) {
  const cfg = DIVISION_CONFIG[item.division];
  const units = [{ name: item.baseUnit || cfg.baseUnit, factor: 1 }];
  for (const u of item.altUnits || []) {
    if (u.factor) units.push({ name: u.name, factor: u.factor });
  }
  return units;
}
export function defaultAltUnits(division, attrs = {}) {
  const cfg = DIVISION_CONFIG[division];
  return cfg.altUnits.map((u) => ({
    name: u.name,
    factor: u.factorFromAttr ? Number(attrs[u.factorFromAttr]) || null : u.factor,
  })).filter((u) => u.factor);
}
