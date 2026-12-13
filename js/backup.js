// Backup centre logic: export/import with checksum, validation, demo seed data.
import { SOURCE_STORES, SCHEMA_VERSION } from './db.js';
import { store, newId, nowIso, todayStr } from './store.js';
import { normalizeArabic } from './domain/search.js';

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function buildBackup() {
  const payload = store.snapshotPayload();
  const checksum = await sha256Hex(JSON.stringify(payload.stores));
  return { app: 'ptApp', kind: 'backup', schemaVersion: SCHEMA_VERSION, exportedAt: payload.exportedAt, checksum, stores: payload.stores };
}

export function downloadText(filename, text, type = 'application/json') {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export async function exportBackup(auto = false) {
  const backup = await buildBackup();
  const date = todayStr();
  const name = auto ? `backup-auto-${date}.json` : `backup-${date}.json`;
  downloadText(name, JSON.stringify(backup, null, 1));
  await store.saveMeta({ lastBackupAt: nowIso() });
  return name;
}

export async function shareBackup() {
  const backup = await buildBackup();
  const text = JSON.stringify(backup, null, 1);
  const date = todayStr();
  // Some browsers reject application/json in share; share a .txt copy of same content.
  const file = new File([text], `backup-${date}.txt`, { type: 'text/plain' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    await navigator.share({ files: [file], title: 'نسخة احتياطية' });
    await store.saveMeta({ lastBackupAt: nowIso() });
    return true;
  }
  downloadText(`backup-${date}.json`, text);
  await store.saveMeta({ lastBackupAt: nowIso() });
  return false;
}

export async function parseAndValidateBackup(text) {
  let obj;
  try { obj = JSON.parse(text); } catch { throw new Error('invalid-json'); }
  if (!obj || obj.app !== 'ptApp' || !obj.stores || typeof obj.stores !== 'object') {
    throw new Error('invalid-structure');
  }
  if (typeof obj.schemaVersion !== 'number' || obj.schemaVersion > SCHEMA_VERSION) {
    throw new Error('invalid-schema');
  }
  for (const s of SOURCE_STORES) {
    if (obj.stores[s] != null && !Array.isArray(obj.stores[s])) throw new Error('invalid-store');
  }
  if (obj.checksum) {
    const actual = await sha256Hex(JSON.stringify(obj.stores));
    if (actual !== obj.checksum) throw new Error('checksum-mismatch');
  }
  const counts = {};
  for (const s of SOURCE_STORES) counts[s] = (obj.stores[s] || []).filter((r) => !r.deletedAt).length;
  return { backup: obj, counts };
}

export async function importBackup(backup) {
  // Imported records get new revs so (in M2) they sync like normal edits; never bypass outbox.
  const stores = {};
  for (const s of SOURCE_STORES) {
    stores[s] = (backup.stores[s] || []).map((r) => ({ ...r, rev: (r.rev || 1) + 1, updatedAt: nowIso() }));
  }
  await store.replaceAll(stores);
}

// --- Demo data: deterministic, ~3 months, all three divisions (ptDemo DB only) ---
export async function seedDemoData() {
  const rnd = mulberry32(42);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const stores = {};
  for (const s of SOURCE_STORES) stores[s] = [];
  const base = (fields) => ({
    id: newId(), createdAt: nowIso(), updatedAt: nowIso(), createdBy: 'owner',
    updatedBy: 'owner', deviceId: 'demo', deletedAt: null, rev: 1, ...fields,
  });
  const account = base({ name: 'الخزينة الرئيسية', kind: 'cash', scope: 'shared', openingBalance: 5000000, active: true });
  stores.accounts.push(account);
  stores.settings.push(base({
    id: 'settings', businessName: 'النخبة لصحة الحيوان (تجريبي)', logo: null,
    sharedCategories: ['إيجار', 'رواتب', 'كهرباء ومياه', 'اتصالات وإنترنت', 'صيانة', 'مواصلات', 'أخرى'],
    directCategories: ['نقل', 'تحميل وتفريغ', 'عمولات', 'تالف وفاقد', 'أخرى'],
    allowNegativeStock: true, nearExpiryDays: [30, 60, 90], closedMonths: [],
    divisionNames: {}, divisionColours: {},
  }));
  const catalog = {
    chicks: {
      customers: ['أحمد علي', 'محمود حسن', 'الحاج سيد', 'مزرعة النور'],
      suppliers: ['معمل الأمل', 'معمل الوادي'],
      items: [
        { name: 'كتكوت أبيض', baseUnit: 'كتكوت', altUnits: [{ name: 'ألف', factor: 1000 }], cost: 1800, price: 2300, attrs: { strain: 'روس', hatchery: 'معمل الأمل' } },
        { name: 'كتكوت ساسو', baseUnit: 'كتكوت', altUnits: [{ name: 'ألف', factor: 1000 }], cost: 1500, price: 2000, attrs: { strain: 'ساسو', hatchery: 'معمل الوادي' } },
      ],
      qty: [500, 1000, 2000, 3000],
    },
    feed: {
      customers: ['أحمد علي', 'خالد منصور', 'مزرعة البركة', 'عمرو سامي'],
      suppliers: ['مصنع العلف الحديث', 'شركة الأعلاف المتحدة'],
      items: [
        { name: 'علف بادي 23%', baseUnit: 'كيلو', altUnits: [{ name: 'شيكارة', factor: 50 }, { name: 'طن', factor: 1000 }], cost: 2200, price: 2600, attrs: { stage: 'بادي', packWeightKg: 50 } },
        { name: 'علف نامي 21%', baseUnit: 'كيلو', altUnits: [{ name: 'شيكارة', factor: 50 }, { name: 'طن', factor: 1000 }], cost: 2100, price: 2500, attrs: { stage: 'نامي', packWeightKg: 50 } },
        { name: 'علف ناهي 19%', baseUnit: 'كيلو', altUnits: [{ name: 'شيكارة', factor: 50 }, { name: 'طن', factor: 1000 }], cost: 2000, price: 2400, attrs: { stage: 'ناهي', packWeightKg: 50 } },
      ],
      qty: [500, 1000, 2000],
    },
    meds: {
      customers: ['صيدلية بيطرية الشفاء', 'د. محمد رضا', 'مزرعة النور'],
      suppliers: ['شركة الأدوية البيطرية', 'مخزن الدواء الحديث'],
      items: [
        { name: 'أموكسيسيلين 70%', baseUnit: 'عبوة', altUnits: [], cost: 45000, price: 60000, attrs: { activeIngredient: 'أموكسيسيلين', manufacturer: 'النخبة', form: 'بودرة' } },
        { name: 'بايوتيساسين 150جم', baseUnit: 'عبوة', altUnits: [], cost: 38000, price: 52000, attrs: { activeIngredient: 'لينكومايسين + سبكتينومايسين', manufacturer: 'النخبة', form: 'بودرة' } },
        { name: 'فيتامينات مركبة', baseUnit: 'عبوة', altUnits: [], cost: 20000, price: 30000, attrs: { activeIngredient: 'فيتامينات', manufacturer: 'الوادي', form: 'سائل' } },
      ],
      qty: [10, 20, 50],
    },
  };
  const prefixes = { chicks: 'CH', feed: 'FD', meds: 'MD' };
  const counters = {};
  const nextNum = (div, type) => {
    const k = `${div}|${type}`;
    counters[k] = (counters[k] || 0) + 1;
    const tp = { sale: 'S', purchase: 'P' }[type];
    return `${prefixes[div]}-${tp}-A-${String(counters[k]).padStart(4, '0')}`;
  };
  const today = new Date();
  const dateStr = (daysAgo) => {
    const d = new Date(today.getTime() - daysAgo * 86400000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  for (const [div, cat] of Object.entries(catalog)) {
    const customers = cat.customers.map((name) => {
      const p = base({ division: div, name, nameNormalized: normalizeArabic(name), phone: '01000000000', address: '', notes: '', creditLimit: null, isCustomer: true, isSupplier: false, linkGroupId: null });
      stores.parties.push(p); return p;
    });
    const suppliers = cat.suppliers.map((name) => {
      const p = base({ division: div, name, nameNormalized: normalizeArabic(name), phone: '01000000000', address: '', notes: '', creditLimit: null, isCustomer: false, isSupplier: true, linkGroupId: null });
      stores.parties.push(p); return p;
    });
    const items = cat.items.map((spec) => {
      const it = base({
        division: div, name: spec.name, nameNormalized: normalizeArabic(spec.name),
        baseUnit: spec.baseUnit, altUnits: spec.altUnits,
        defaultSalePrice: spec.price, defaultCost: spec.cost, minStock: 0,
        tracksStock: true, active: true, attrs: spec.attrs,
      });
      stores.items.push(it); return { ...it, _cost: spec.cost, _price: spec.price };
    });
    for (let daysAgo = 88; daysAgo >= 0; daysAgo -= 2) {
      const date = dateStr(daysAgo);
      // purchase every ~6 days
      if (daysAgo % 6 === 0) {
        const lines = items.map((it) => {
          const q = pick(cat.qty) * 2;
          return {
            itemId: it.id, qty3: q * 1000, qtyInUnit3: q * 1000, unit: it.baseUnit,
            unitPrice: it._cost, discountType: 'none', discountValue: 0,
            lotNo: div === 'meds' ? 'L' + (100 + daysAgo) : '',
            expiry: div === 'meds' ? dateStr(daysAgo - 240) : '', linkedDocId: null,
          };
        });
        const total = lines.reduce((a, l) => a + (l.qty3 / 1000) * l.unitPrice, 0);
        stores.documents.push(base({
          type: 'purchase', division: div, partyId: pick(suppliers).id,
          number: nextNum(div, 'purchase'), date, dueDate: dateStr(daysAgo - 30),
          lines, invoiceDiscount: 0, paidNow: Math.round(total * 0.5),
          paidAccountId: account.id, notes: '', status: 'posted',
        }));
      }
      // sales most days
      const saleLines = [pick(items)].map((it) => {
        const q = pick(cat.qty);
        return {
          itemId: it.id, qty3: q * 1000, qtyInUnit3: q * 1000, unit: it.baseUnit,
          unitPrice: it._price, discountType: 'none', discountValue: 0,
          lotNo: '', expiry: '', linkedDocId: null,
        };
      });
      const sTotal = saleLines.reduce((a, l) => a + (l.qty3 / 1000) * l.unitPrice, 0);
      stores.documents.push(base({
        type: 'sale', division: div, partyId: pick(customers).id,
        number: nextNum(div, 'sale'), date, dueDate: dateStr(daysAgo - 15),
        lines: saleLines, invoiceDiscount: 0,
        paidNow: rnd() > 0.4 ? sTotal : Math.round(sTotal * 0.4),
        paidAccountId: account.id, notes: '', status: 'posted',
      }));
      if (daysAgo % 9 === 0) {
        stores.payments.push(base({
          division: div, partyId: pick(customers).id, direction: 'in', role: 'customer',
          amount: 200000 + Math.floor(rnd() * 500000), discount: 0,
          accountId: account.id, method: 'cash', date, note: '', allocations: [],
        }));
      }
      if (daysAgo % 11 === 0) {
        stores.expenses.push(base({
          scope: div, category: 'نقل', amount: 30000 + Math.floor(rnd() * 40000),
          date, accountId: account.id, note: '', recurringTemplateId: null,
        }));
      }
    }
  }
  for (let m = 2; m >= 0; m--) {
    const d = new Date(today.getFullYear(), today.getMonth() - m, 1);
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
    stores.expenses.push(base({ scope: 'shared', category: 'إيجار', amount: 800000, date, accountId: account.id, note: '', recurringTemplateId: null }));
    stores.expenses.push(base({ scope: 'shared', category: 'رواتب', amount: 1500000, date, accountId: account.id, note: '', recurringTemplateId: null }));
  }
  for (const [k, seq] of Object.entries(counters)) {
    stores.counters.push(base({ id: k, seq }));
  }
  await store.replaceAll(stores, { skipSnapshot: true });
}

function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
