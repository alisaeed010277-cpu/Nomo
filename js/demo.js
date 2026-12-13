// Demo data: deterministic, realistic, three months, three divisions.
// Runs only in the separate demo database (ptDemo) and never touches real data.
//
// The numbers are built the way a real poultry-supplies trader works: about
// 600 thousand EGP of sales a month, stock bought in the supplier's bulk unit
// (ألف كتكوت / شيكارة علف / كرتونة أدوية) and sold in the base unit, suppliers
// paid down every week, customers collected every few days, and a small old
// opening balance left on a few parties so aging has a real 90+ bucket.

import { DIVISION_IDS } from './config/divisions.js';
import { normalizeArabic } from './domain/search.js';
import { addDays, today } from './ui/format.js';

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const CUSTOMERS = [
  'أحمد علي',
  'محمد السيد',
  'مزرعة النور',
  'حسن عبد الله',
  'مزرعة البركة',
  'إبراهيم فتحي',
  'مزرعة الأمل',
];

const SUPPLIERS = ['مفرخة النيل', 'مصنع الأعلاف الوطني', 'شركة الشفاء للأدوية', 'مفرخة الدلتا'];

// cost / price are per base unit, in piasters.
const ITEMS = {
  chicks: [
    { name: 'كتكوت كوب 500', strain: 'Cobb 500', hatchery: 'مفرخة النيل', cost: 1500, price: 1800, unit: 'كتكوت' },
    { name: 'كتكوت روص 308', strain: 'Ross 308', hatchery: 'مفرخة الدلتا', cost: 1550, price: 1850, unit: 'كتكوت' },
    { name: 'كتكوت هبرد', strain: 'Hubbard', hatchery: 'مفرخة النيل', cost: 1450, price: 1750, unit: 'كتكوت' },
  ],
  feed: [
    { name: 'علف بادي 23%', stage: 'بادي', pack: 50, cost: 1900, price: 2200, unit: 'كيلو' },
    { name: 'علف نامي 21%', stage: 'نامي', pack: 50, cost: 1800, price: 2100, unit: 'كيلو' },
    { name: 'علف ناهي 19%', stage: 'ناهي', pack: 50, cost: 1700, price: 2000, unit: 'كيلو' },
  ],
  meds: [
    { name: 'أموكسيسيلين 10%', ingredient: 'أموكسيسيلين', maker: 'الشفاء', form: 'عبوة', cost: 4500, price: 6000, unit: 'عبوة' },
    { name: 'فيتامين أ د ه', ingredient: 'فيتامينات', maker: 'الشفاء', form: 'عبوة', cost: 3200, price: 4300, unit: 'عبوة' },
    { name: 'مضاد كوكسيديا', ingredient: 'تولترازوريل', maker: 'النيل', form: 'عبوة', cost: 5500, price: 7200, unit: 'عبوة' },
  ],
};

// How the division buys and sells. qty3 is thousandths of the line's unit.
const PLAN = {
  chicks: {
    // sold in the base unit (كتكوت), bought by the thousand
    saleQty: [120, 320],
    salePriceSpread: 0.03,
    buyUnitIndex: 0,
    buyFactor: 1000,
    coverDays: 10,
    lowStock: 5,
    openingBalance: [20, 40],
  },
  feed: {
    saleQty: [70, 260],
    salePriceSpread: 0.03,
    buyUnitIndex: 0, // شيكارة 50 كيلو
    buyFactor: 50,
    coverDays: 10,
    lowStock: 5,
    openingBalance: [25, 60],
  },
  meds: {
    saleQty: [25, 95],
    salePriceSpread: 0.04,
    buyUnitIndex: 0, // كرتونة 12 عبوة
    buyFactor: 12,
    coverDays: 12,
    lowStock: 6,
    openingBalance: [15, 35],
  },
};

export async function generateDemoData(store) {
  const random = mulberry32(20261213);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const between = (min, max) => min + Math.floor(random() * (max - min + 1));
  const start = addDays(today(), -89);
  const DAYS = 90;

  await store.saveSettings('public', {
    businessName: 'شركة النيل لتجارة مستلزمات الدواجن',
    phone: '01000000000',
    address: 'العاشر من رمضان - الشرقية',
  });

  const cash = await store.create('accounts', { name: 'خزنة رئيسية', kind: 'cash', scope: 'shared', division: 'shared', openingBalance: 12000000, active: true });
  const bank = await store.create('accounts', { name: 'بنك مصر', kind: 'bank', scope: 'shared', division: 'shared', openingBalance: 65000000, active: true });
  const account = () => (random() > 0.45 ? bank : cash);

  const parties = { chicks: [], feed: [], meds: [] };
  const customers = { chicks: [], feed: [], meds: [] };
  const suppliers = {};
  for (const division of DIVISION_IDS) {
    for (const name of CUSTOMERS.slice(0, 5)) {
      const party = await store.create('parties', {
        division,
        name,
        nameNormalized: normalizeArabic(name),
        phone: `010${between(10000000, 99999999)}`,
        address: 'العاشر من رمضان',
        notes: '',
        creditLimit: between(30, 120) * 100000,
        isCustomer: true,
        isSupplier: false,
        linkGroupId: null,
      });
      parties[division].push(party);
      customers[division].push(party);
    }
    const supplierName = SUPPLIERS[division === 'chicks' ? 0 : division === 'feed' ? 1 : 2];
    const supplier = await store.create('parties', {
      division,
      name: supplierName,
      nameNormalized: normalizeArabic(supplierName),
      phone: `011${between(10000000, 99999999)}`,
      address: 'القاهرة',
      notes: '',
      creditLimit: null,
      isCustomer: false,
      isSupplier: true,
      linkGroupId: null,
    });
    parties[division].push(supplier);
    suppliers[division] = supplier;
  }

  // a little old money left over from before the demo window: gives aging a real
  // 90+ bucket instead of three empty months
  for (const division of DIVISION_IDS) {
    const [min, max] = PLAN[division].openingBalance;
    await store.create('openingBalances', {
      partyId: customers[division][0].id,
      role: 'customer',
      amount: between(min, max) * 100000,
      division,
    });
    await store.create('openingBalances', {
      partyId: suppliers[division].id,
      role: 'supplier',
      amount: between(min, max) * 100000,
      division,
    });
  }

  const items = { chicks: [], feed: [], meds: [] };
  for (const division of DIVISION_IDS) {
    for (const row of ITEMS[division]) {
      const item = await store.create('items', {
        division,
        name: row.name,
        nameNormalized: normalizeArabic(row.name),
        baseUnit: row.unit,
        altUnits: division === 'chicks'
          ? [{ name: 'ألف', factor: 1000 }]
          : division === 'feed'
            ? [{ name: 'شيكارة', factor: row.pack }, { name: 'طن', factor: 1000 }]
            : [{ name: 'كرتونة', factor: 12 }],
        defaultSalePrice: row.price,
        defaultCost: row.cost,
        minStock: division === 'meds' ? 50 : 200,
        tracksStock: true,
        active: true,
        attrs: division === 'chicks'
          ? { strain: row.strain, hatchery: row.hatchery }
          : division === 'feed'
            ? { stage: row.stage, packWeightKg: row.pack }
            : { activeIngredient: row.ingredient, manufacturer: row.maker, form: row.form },
      });
      items[division].push(item);
    }
  }

  // running books, so purchases follow sales and payments follow balances
  const stock = new Map(); // itemId -> base units on hand
  const soldToday = new Map(); // itemId -> base units sold, for the stock cover
  const owedToSupplier = { chicks: 0, feed: 0, meds: 0 };
  const owedByCustomer = { chicks: 0, feed: 0, meds: 0 };
  for (const division of DIVISION_IDS) for (const item of items[division]) stock.set(item.id, 0);

  const sellQty = (division, item) => {
    const [min, max] = PLAN[division].saleQty;
    return between(min, max);
  };

  for (let dayOffset = 0; dayOffset < DAYS; dayOffset += 1) {
    const date = addDays(start, dayOffset);

    for (const division of DIVISION_IDS) {
      const plan = PLAN[division];
      const divisionItems = items[division];
      const supplier = suppliers[division];

      // --- purchases: refill whatever is below cover -----------------------
      for (const item of divisionItems) {
        const onHand = stock.get(item.id) || 0;
        const dailyUse = Math.max(1, soldToday.get(item.id) || sellQty(division, item));
        if (onHand > dailyUse * plan.lowStock) continue;
        const coverUnits = Math.round((dailyUse * plan.coverDays) / 100) * 100;
        const bulkFactor = item.altUnits[0].factor;
        const bulkQty = Math.max(1, Math.round(coverUnits / bulkFactor));
        const unitPrice = Math.round(item.defaultCost * bulkFactor);
        const qty3 = bulkQty * 1000; // thousandths of the bulk unit
        const gross = Math.round((qty3 / 1000) * unitPrice);
        const paidNow = random() > 0.65 ? Math.round(gross * 0.3) : 0;
        await store.createDocument({
          type: 'purchase',
          division,
          partyId: supplier.id,
          date,
          dueDate: addDays(date, 30),
          lines: [{
            itemId: item.id,
            qty3,
            unit: item.altUnits[0].name,
            unitPrice,
            discountType: 'amount',
            discountValue: 0,
            lotNo: division === 'meds' ? `L${1000 + dayOffset}${item.id.slice(-2)}` : '',
            expiry: division === 'meds' ? addDays(date, 400) : '',
          }],
          invoiceDiscount: { type: 'amount', value: 0 },
          paidNow,
          paidAccountId: paidNow ? account().id : null,
          notes: '',
        });
        stock.set(item.id, onHand + bulkQty * bulkFactor);
        owedToSupplier[division] += gross - paidNow;
      }

      // --- sales: one to two invoices a day --------------------------------
      const invoices = random() > 0.35 ? 2 : 1;
      for (let n = 0; n < invoices; n += 1) {
        const customer = pick(customers[division]);
        const item = pick(divisionItems);
        const qty = Math.max(1, sellQty(division, item));
        const price = Math.round(item.defaultSalePrice * (1 + (random() - 0.5) * plan.salePriceSpread));
        const gross = qty * price;
        const paidNow = random() > 0.6 ? Math.round(gross * 0.4) : 0;
        await store.createDocument({
          type: 'sale',
          division,
          partyId: customer.id,
          date,
          dueDate: addDays(date, 15),
          lines: [{
            itemId: item.id,
            qty3: qty * 1000,
            unit: item.baseUnit,
            unitPrice: price,
            discountType: 'amount',
            discountValue: 0,
            lotNo: '',
            expiry: '',
          }],
          invoiceDiscount: random() > 0.88 ? { type: 'amount', value: between(1, 4) * 10000 } : { type: 'amount', value: 0 },
          paidNow,
          paidAccountId: paidNow ? account().id : null,
          notes: '',
        });
        stock.set(item.id, (stock.get(item.id) || 0) - qty);
        soldToday.set(item.id, (soldToday.get(item.id) || 0) * 0.6 + qty * 0.4);
        owedByCustomer[division] += gross - paidNow;
      }

      // --- a return now and then -------------------------------------------
      if (dayOffset % 17 === 0 && dayOffset > 0) {
        const customer = pick(customers[division]);
        const item = pick(divisionItems);
        const qty = Math.max(1, Math.round(sellQty(division, item) * 0.25));
        await store.createDocument({
          type: 'saleReturn',
          division,
          partyId: customer.id,
          date,
          dueDate: date,
          lines: [{
            itemId: item.id,
            qty3: qty * 1000,
            unit: item.baseUnit,
            unitPrice: item.defaultSalePrice,
            discountType: 'amount',
            discountValue: 0,
            lotNo: '',
            expiry: '',
          }],
          invoiceDiscount: { type: 'amount', value: 0 },
          paidNow: 0,
          paidAccountId: null,
          notes: 'مرتجع',
        });
        stock.set(item.id, (stock.get(item.id) || 0) + qty);
      }

      // --- customers pay down their balance --------------------------------
      if (dayOffset % 5 === 0 && owedByCustomer[division] > 0) {
        const amount = Math.round((owedByCustomer[division] * 0.55) / 500) * 500;
        if (amount > 0) {
          await store.create('payments', {
            division,
            partyId: pick(customers[division]).id,
            role: 'customer',
            direction: 'in',
            amount,
            discount: 0,
            accountId: account().id,
            method: random() > 0.5 ? 'cash' : 'transfer',
            date,
            note: '',
            allocations: [],
          });
          owedByCustomer[division] -= amount;
        }
      }

      // --- suppliers get paid every week -----------------------------------
      if (dayOffset % 7 === 0 && owedToSupplier[division] > 0) {
        const amount = Math.round((owedToSupplier[division] * 0.65) / 500) * 500;
        if (amount > 0) {
          await store.create('payments', {
            division,
            partyId: supplier.id,
            role: 'supplier',
            direction: 'out',
            amount,
            discount: 0,
            accountId: account().id,
            method: random() > 0.4 ? 'transfer' : 'cash',
            date,
            note: '',
            allocations: [],
          });
          owedToSupplier[division] -= amount;
        }
      }

      // --- division expenses: transport and labour -------------------------
      if (dayOffset % 12 === 3) {
        await store.create('expenses', {
          scope: division,
          category: 'نقل',
          amount: between(12, 35) * 10000,
          date,
          accountId: cash.id,
          note: 'نقل شحنة',
          recurringTemplateId: null,
        });
      }
      if (dayOffset % 30 === 6) {
        await store.create('expenses', {
          scope: division,
          category: 'عمالة',
          amount: between(40, 70) * 10000,
          date,
          accountId: cash.id,
          note: 'تحميل وتنزيل',
          recurringTemplateId: null,
        });
      }
    }

    // --- shared monthly running costs -------------------------------------
    if (dayOffset % 30 === 0) {
      await store.create('expenses', {
        scope: 'shared',
        category: 'إيجار',
        amount: 800000,
        date,
        accountId: bank.id,
        note: '',
        recurringTemplateId: null,
      });
      await store.create('expenses', {
        scope: 'shared',
        category: 'رواتب',
        amount: 4500000,
        date,
        accountId: bank.id,
        note: '',
        recurringTemplateId: null,
      });
      await store.create('expenses', {
        scope: 'shared',
        category: 'كهرباء ومياه',
        amount: 350000,
        date,
        accountId: bank.id,
        note: '',
        recurringTemplateId: null,
      });
    }
  }

  await store.create('recurringExpenseTemplates', {
    scope: 'shared',
    category: 'إيجار',
    amount: 800000,
    dayOfMonth: 1,
    accountId: bank.id,
    active: true,
  });
  await store.refreshDerivedStores();
  return true;
}
