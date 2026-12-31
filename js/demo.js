// Demo data: deterministic, realistic, three months, three divisions.
// Runs only in the separate demo database (ptDemo) and never touches real data.
//
// The numbers are built the way a real poultry-supplies trader works (M3 units):
// chicks by count, feed by the sack (شيكارة), medicines by the pack (عبوة) with an
// expiry month/year and no lot. Suppliers are paid down every week, customers collected
// every few days, a few cheques are received and cleared, and a small old opening
// balance is left on a few parties so aging has a real 61+ bucket.

import { DIVISION_IDS, itemAltUnits } from './config/divisions.js';
import { normalizeArabic } from './domain/search.js';
import { addDays, today } from './ui/format.js';
import { planAllocationRepair } from './domain/ledger.js';

/** ISO date of the last day of the month that contains the given date. */
function endOfMonthIso(iso) {
  const text = String(iso).slice(0, 7);
  const [year, month] = text.split('-').map(Number);
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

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
    { name: 'كتكوت كوب 500', strain: 'Cobb 500', cost: 1500, price: 1800, unit: 'كتكوت' },
    { name: 'كتكوت روص 308', strain: 'Ross 308', cost: 1550, price: 1850, unit: 'كتكوت' },
    { name: 'كتكوت هبرد', strain: 'Hubbard', cost: 1450, price: 1750, unit: 'كتكوت' },
  ],
  feed: [
    { name: 'علف بادي 23%', stage: 'بادي', pack: 50, bagsPerTon: 20, cost: 95000, price: 110000, unit: 'شيكارة' },
    { name: 'علف نامي 21%', stage: 'نامي', pack: 50, bagsPerTon: 20, cost: 90000, price: 105000, unit: 'شيكارة' },
    { name: 'علف ناهي 19%', stage: 'ناهي', pack: 50, bagsPerTon: 20, cost: 85000, price: 100000, unit: 'شيكارة' },
  ],
  meds: [
    { name: 'أموكسيسيلين', packSize: 250, packUnit: 'مل', ingredient: 'أموكسيسيلين', maker: 'الشفاء', cost: 9000, price: 12500, unit: 'عبوة' },
    { name: 'فيتامين أ د ه', packSize: 500, packUnit: 'جم', ingredient: 'فيتامينات', maker: 'الشفاء', cost: 6500, price: 8800, unit: 'عبوة' },
    { name: 'مضاد كوكسيديا', packSize: 1, packUnit: 'لتر', ingredient: 'تولترازوريل', maker: 'النيل', cost: 11000, price: 14500, unit: 'عبوة' },
  ],
};

// How the division buys and sells. qty3 is thousandths of the line's unit.
const PLAN = {
  chicks: {
    // sold and bought by count (كتكوت)
    saleQty: [120, 320],
    salePriceSpread: 0.03,
    buyFactor: 1000,
    coverDays: 10,
    lowStock: 5,
    openingBalance: [20, 40],
  },
  feed: {
    // sold and bought by the sack (شيكارة)
    saleQty: [6, 24],
    salePriceSpread: 0.03,
    buyFactor: 100,
    coverDays: 10,
    lowStock: 5,
    openingBalance: [25, 60],
  },
  meds: {
    // sold and bought by the pack (عبوة)
    saleQty: [2, 9],
    salePriceSpread: 0.04,
    buyFactor: 24,
    coverDays: 12,
    lowStock: 6,
    openingBalance: [15, 35],
  },
};

/**
 * Point every seeded voucher at the invoices it settles, the way the app's own
 * «توزيع المبالغ غير الموزعة» does. Without this the demo shipped payments with
 * `allocations: []`, so every invoice read as unpaid in aging while the party balance
 * (which nets the payments) was right: the dashboard showed «مديونيات العملاء 253,843»
 * with «متأخر 1,754,419» underneath it, and parties who owed nothing were listed as
 * overdue. Same plan function the repair button uses, so the demo cannot drift from it.
 */
export function allocateDemoPayments({ documents, payments, openingBalances, parties, asOf, chequeOptions }) {
  const updates = [];
  for (const party of parties || []) {
    for (const role of ['customer', 'supplier']) {
      const plan = planAllocationRepair({
        partyId: party.id,
        role,
        documents,
        payments,
        openingBalances,
        asOf,
      }, chequeOptions || {});
      for (const row of plan.rows) {
        if (!row.allocations || row.allocations.length === 0) continue;
        updates.push({
          paymentId: row.paymentId,
          allocations: row.allocations.map((allocation) => ({ documentId: allocation.documentId, amount: allocation.amount })),
        });
      }
    }
  }
  return updates;
}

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
        altUnits: itemAltUnits(division, row),
        defaultSalePrice: row.price,
        defaultCost: row.cost,
        minStock: division === 'meds' ? 20 : division === 'feed' ? 40 : 200,
        tracksStock: true,
        active: true,
        attrs: division === 'chicks'
          ? { strain: row.strain }
          : division === 'feed'
            ? { stage: row.stage, packWeightKg: row.pack, bagsPerTon: row.bagsPerTon }
            : { packSize: row.packSize, packUnit: row.packUnit, activeIngredient: row.ingredient, manufacturer: row.maker },
      });
      items[division].push(item);
    }
  }

  // running books, so purchases follow sales and payments follow balances
  const stock = new Map(); // itemId -> base units on hand
  const soldToday = new Map(); // itemId -> base units sold, for the stock cover
  const pendingCheques = [];
  // Cheques due to clear are only QUEUED here and actually cleared after the
  // allocation pass at the end: a settled cheque's allocations are frozen
  // (C6 chequeLocked), so clearing first made the allocation pass reject
  // and demo setup died. Allocate while pending, then clear.
  const chequesToClear = [];
  const queuedClearIds = new Set();
  // Per customer+item sold/returned quantity and net value, so a demo
  // return is priced inside the store's return value cap (never above
  // the highest net price that customer actually paid for the item).
  const soldByCustomerItem = new Map();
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
        const coverUnits = Math.max(plan.buyFactor, Math.round((dailyUse * plan.coverDays) / plan.buyFactor) * plan.buyFactor);
        const bulkQty = coverUnits;
        const unitPrice = Math.round(item.defaultCost * (1 + (random() - 0.5) * 0.04));
        const qty3 = bulkQty * 1000; // thousandths of the base unit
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
            unit: item.baseUnit,
            unitPrice,
            expiry: division === 'meds' ? endOfMonthIso(addDays(date, 330)) : '',
          }],
          invoiceDiscount: { type: 'amount', value: 0 },
          paidNow,
          paidAccountId: paidNow ? account().id : null,
          notes: '',
        });
        stock.set(item.id, onHand + bulkQty);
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
        const discountValue = random() > 0.88 ? between(1, 4) * 10000 : 0;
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
          }],
          invoiceDiscount: { type: 'amount', value: discountValue },
          paidNow,
          paidAccountId: paidNow ? account().id : null,
          notes: '',
        });
        stock.set(item.id, (stock.get(item.id) || 0) - qty);
        const soldKey = `${customer.id}\u0000${item.id}`;
        const sold = soldByCustomerItem.get(soldKey)
          || { qty: 0, value: 0, returnedQty: 0, returnedValue: 0, maxUnit: 0 };
        const net = gross - Math.min(discountValue, gross);
        sold.qty += qty;
        sold.value += net;
        sold.maxUnit = Math.max(sold.maxUnit, Math.floor(net / qty));
        soldByCustomerItem.set(soldKey, sold);
        soldToday.set(item.id, (soldToday.get(item.id) || 0) * 0.6 + qty * 0.4);
        owedByCustomer[division] += gross - paidNow;
      }

      // --- a return now and then -------------------------------------------
      if (dayOffset % 17 === 0 && dayOffset > 0) {
        const customer = pick(customers[division]);
        const item = pick(divisionItems);
        const sold = soldByCustomerItem.get(`${customer.id}\u0000${item.id}`);
        const wanted = Math.max(1, Math.round(sellQty(division, item) * 0.25));
        const qty = sold ? Math.min(wanted, sold.qty - sold.returnedQty) : wanted;
        const price = sold
          ? Math.min(item.defaultSalePrice, sold.maxUnit,
            Math.floor((sold.value - sold.returnedValue) / Math.max(1, qty)))
          : item.defaultSalePrice;
        if (qty > 0 && price > 0) {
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
              unitPrice: price,
            }],
            invoiceDiscount: { type: 'amount', value: 0 },
            paidNow: 0,
            paidAccountId: null,
            notes: 'مرتجع',
          });
          if (sold) {
            sold.returnedQty += qty;
            sold.returnedValue += qty * price;
          }
          stock.set(item.id, (stock.get(item.id) || 0) + qty);
        }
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

      // --- cheques: received from a customer, cleared a few weeks later -----
      if (dayOffset % 9 === 4) {
        const customer = pick(customers[division]);
        const amount = Math.round(between(15, 45) * 100000);
        await store.create('payments', {
          division,
          partyId: customer.id,
          role: 'customer',
          direction: 'in',
          amount,
          discount: 0,
          accountId: null,
          method: 'cheque',
          cheque: {
            number: String(300000 + dayOffset * 7 + division.length),
            bankName: pick(['بنك مصر', 'البنك الأهلي', 'بنك القاهرة']),
            dueDate: addDays(date, 30),
            status: 'pending',
            statusDate: null,
            clearedAccountId: null,
          },
          date,
          note: '',
          allocations: [],
        });
        pendingCheques.push({ division, amount, date });
      }
      if (pendingCheques.length && dayOffset % 11 === 0) {
        const cheque = pendingCheques.shift();
        const stored = (await store.list('payments')).find((payment) => payment.method === 'cheque' && payment.division === cheque.division && payment.cheque && payment.cheque.status === 'pending' && !queuedClearIds.has(payment.id));
        if (stored) {
          queuedClearIds.add(stored.id);
          chequesToClear.push({
            paymentId: stored.id,
            cheque: { ...stored.cheque, status: 'cleared', statusDate: date, clearedAccountId: account().id },
          });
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
  const [allDocuments, allPayments, allOpenings, allParties] = await Promise.all([
    store.list('documents'),
    store.list('payments'),
    store.list('openingBalances'),
    store.list('parties'),
  ]);
  const updates = allocateDemoPayments({
    documents: allDocuments,
    payments: allPayments,
    openingBalances: allOpenings,
    parties: allParties,
    asOf: today(),
  });
  for (const update of updates) {
    const payment = allPayments.find((row) => row.id === update.paymentId);
    if (!payment) continue;
    await store.update('payments', payment.id, { allocations: [...(payment.allocations || []), ...update.allocations] });
  }

  // Now that every voucher carries its allocations, clear the cheques that
  // came due during seeding. The clearing patch touches only the cheque
  // paper, so the C6 freeze on allocations is honoured, not bypassed.
  for (const clear of chequesToClear) {
    await store.update('payments', clear.paymentId, { cheque: clear.cheque });
  }

  await store.refreshDerivedStores();
  return true;
}
