// The business store: every write goes through here so that base fields, the outbox,
// the audit trail and document numbering are always consistent.

import { SYNCED_STORES, SCHEMA_VERSION } from './db.js';
import { normalizeArabic } from './domain/search.js';
import { computeDocumentTotals } from './domain/ledger.js';
import { computePartyBalances, computeAccountBalances, planAllocationRepair, allocationAnomalies, canonicalAllocations, paymentSettles } from './domain/ledger.js';
import { formatMoney } from './domain/money.js';
import { planFingerprint } from './domain/bulk-apply.js';
import { replayStock, stockShortages, negativeStockAfter, purchaseCreditExcess, STOCK_OUT_TYPES } from './domain/stock.js';
import { DOCUMENT_TYPE_CODE, DIVISION_IDS, DIVISIONS, SHARED } from './config/divisions.js';
import { makeAuditRow } from './audit.js';
import { unitsForItem, conversionChangeLocked, toBaseQty3 } from './domain/qty.js';
import { CHEQUE_STATUSES, PAYMENT_METHODS, chequeStatus } from './domain/cheques.js';
import { normalizeLegacyBody, storeRule, validateBody } from './sync/rules.js';
import { SESSION_KEY } from './auth/session.js';

// Fixed password guarding every delete and every edit of an existing record
// (3.3.11, owner's decision). Typed masked (stars) in the UI; Arabic-Indic
// digits are accepted as the same digits.
export const EDIT_DELETE_PASSWORD = '55';

export function isEditDeletePassword(value) {
  const normalized = String(value == null ? '' : value).trim()
    .replace(/[\u0660-\u0669]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[\u06f0-\u06f9]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0));
  return normalized === EDIT_DELETE_PASSWORD;
}

// One id per page load (= per tab). BroadcastChannel does not echo to the
// channel OBJECT that posted, but main.js listens on a second channel object
// in the same tab, so without a sender id every save warned its own tab
// «saved in another tab». Receivers ignore their own sender id.
export const TAB_ID = (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function')
  ? globalThis.crypto.randomUUID()
  : `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`;

export class StoreError extends Error {
  constructor(code, details) {
    super(code);
    this.name = 'StoreError';
    this.code = code;
    this.details = details || null;
  }
}

export function newId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export const DEFAULT_STAMP = '1970-01-01T00:00:00.000Z';

/** A real calendar date in YYYY-MM-DD form (2026-13-45 is not one). */
export function isValidDateText(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!match) return false;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.getUTCFullYear() === Number(match[1])
    && date.getUTCMonth() === Number(match[2]) - 1
    && date.getUTCDate() === Number(match[3]);
}

export const DEFAULT_SETTINGS = {
  public: {
    businessName: 'تجارة مستلزمات الدواجن',
    // The home screen's own identity. Empty means the app's own name and tagline, which is
    // exactly what a fresh book shows today.
    homeName: '',
    homeTagline: '',
    activity: 'الكتاكيت والعلف والأدوية',
    logoDataUrl: '',
    phone: '',
    phones: [],
    whatsapp: '',
    address: '',
    commercialRegister: '',
    taxNumber: '',
    email: '',
    footerNote: 'شكراً لتعاملكم معنا',
    invoiceTerms: '',
    showInvoiceBalances: true,
    signatureReceiver: 'المستلم',
    signatureAccountant: 'المحاسب',
  },
  private: {
    theme: 'auto',
    // Selling without stock is closed (owner's decision, 2026-12-20): the store refuses
    // any sale beyond the available quantity. The field stays in the synced shape so
    // older devices' settings rows still validate, but it is always false now and
    // nothing reads it to allow a sale.
    negativeStockAllowed: false,
    chicksDefaultTracksStock: true,
    nearExpiryThresholds: [30, 60, 90],
    // M3 credit terms (brief 3.2): customers 35 days, suppliers 30, both editable.
    creditDaysCustomer: 35,
    creditDaysSupplier: 30,
    // 'receipt' = a cheque reduces the party balance from the day it is handed over;
    // 'clearing' = only once it is cleared. Switching only changes how balances are
    // computed from the stored cheque records; it never rewrites a record.
    chequeBalanceAt: 'receipt',
    // M4: userId -> display name, so documents and the audit trail show a person, not an id
    userNames: {},
    // Medicines expiry is optional on purchases (3.3.11): a line may carry a
    // month/year for FEFO and alerts, or none at all. The old required flag is
    // kept only so old settings rows and sync rules stay valid; nothing reads it.
    medsExpiryRequired: false,
    // showInvoiceBalances lives on the public row only: it is a property of the printed sheet,
    // and the print reads settings.public. A private copy used to exist and controlled nothing.
    categories: {
      shared: ['إيجار', 'رواتب', 'كهرباء ومياه', 'اتصالات وإنترنت', 'صيانة', 'مواصلات', 'أخرى'],
      direct: {
        chicks: ['نقل', 'أخرى'],
        feed: ['نقل', 'أخرى'],
        meds: ['نقل', 'أخرى'],
      },
    },
    quickUnlock: { enabled: false, salt: '', hash: '', iterations: 0 },
    divisionNames: { chicks: 'الكتاكيت', feed: 'العلف', meds: 'الأدوية' },
  },
};

/** The two accounts every fresh workspace starts with (brief 3.5). */
export const DEFAULT_ACCOUNTS = [
  { name: 'الخزنة (نقدي)', kind: 'cash', scope: 'shared', division: 'shared', openingBalance: 0, active: true },
  { name: 'بنك مصر', kind: 'bank', scope: 'shared', division: 'shared', openingBalance: 0, active: true },
];

const STORE_VALIDATORS = {
  parties(data) {
    if (!data.name || !String(data.name).trim()) throw new StoreError('validation.partyNameRequired');
    if (!DIVISION_IDS.includes(data.division)) throw new StoreError('validation.divisionRequired');
    if (!data.isCustomer && !data.isSupplier) throw new StoreError('validation.partyRoleRequired');
    if (data.creditDays !== undefined && data.creditDays !== null && data.creditDays !== ''
      && (!Number.isInteger(data.creditDays) || data.creditDays < 1 || data.creditDays > 365)) {
      throw new StoreError('validation.creditDaysInvalid');
    }
  },
  items(data) {
    if (!data.name || !String(data.name).trim()) throw new StoreError('validation.itemNameRequired');
    if (!DIVISION_IDS.includes(data.division)) throw new StoreError('validation.divisionRequired');
    if (!data.baseUnit) throw new StoreError('validation.baseUnitRequired');
    // Prices are integer piasters, so a fractional price (10.50) is stored exactly;
    // anything that is not a non-negative integer here is a bug upstream, not a price.
    for (const key of ['defaultSalePrice', 'defaultCost']) {
      const value = data[key];
      if (value !== undefined && value !== null && (!Number.isInteger(value) || value < 0)) {
        throw new StoreError('validation.itemPriceInvalid');
      }
    }
    // «عدد الشكاير في الطن» and «وزن الشيكارة» accept whole and fractional values
    // (20 and 20.5 alike); zero or absent means "not set", negative is refused.
    const attrs = data.attrs || {};
    for (const key of ['bagsPerTon', 'packWeightKg', 'packSize']) {
      const value = attrs[key];
      if (value !== undefined && value !== null && value !== ''
        && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
        throw new StoreError('validation.itemAttrInvalid');
      }
      // A positive conversion datum below a thousandth cannot be entered
      // (three decimals) and would round its conversion denominator to
      // zero; refuse it here with a clear validation message instead.
      if ((key === 'bagsPerTon' || key === 'packWeightKg')
        && typeof value === 'number' && value > 0 && value < 0.001) {
        throw new StoreError('validation.itemAttrInvalid');
      }
    }
    for (const unit of data.altUnits || []) {
      if (!unit || typeof unit.factor !== 'number' || !Number.isFinite(unit.factor) || unit.factor <= 0) {
        throw new StoreError('validation.itemAttrInvalid');
      }
    }
  },
  accounts(data) {
    if (!data.name || !String(data.name).trim()) throw new StoreError('validation.accountNameRequired');
    if (!['cash', 'bank', 'postal'].includes(data.kind)) throw new StoreError('validation.accountKindRequired');
  },
  expenses(data) {
    if (!Number.isInteger(data.amount) || data.amount <= 0) throw new StoreError('validation.amountRequired');
    if (!data.date) throw new StoreError('validation.dateRequired');
    if (!isValidDateText(data.date)) throw new StoreError('validation.dateInvalid');
    if (!data.accountId) throw new StoreError('validation.accountRequired');
  },
  transfers(data) {
    if (!Number.isInteger(data.amount) || data.amount <= 0) throw new StoreError('validation.amountRequired');
    if (data.date && !isValidDateText(data.date)) throw new StoreError('validation.dateInvalid');
    if (!data.fromAccountId || !data.toAccountId) throw new StoreError('validation.accountRequired');
    if (data.fromAccountId === data.toAccountId) throw new StoreError('validation.transferSameAccount');
  },
  payments(data, context = {}) {
    if (!Number.isInteger(data.amount) || data.amount <= 0) throw new StoreError('validation.amountRequired');
    const allocationTouched = !context.patch
      || ['allocations', 'amount', 'discount', 'direction', 'role', 'partyId']
        .some((key) => key in context.patch);
    if (allocationTouched) {
      if (data.discount !== undefined && data.discount !== null
        && (!Number.isInteger(data.discount) || data.discount < 0)) {
        throw new StoreError('validation.amountRequired');
      }
      // Anomalous allocations are refused at write time, not absorbed:
      // pointed beyond the voucher's value, written on a refund voucher,
      // or a non-positive amount. Target validity (exists, same party,
      // an invoice of this side) is re-checked inside the transaction.
      if (allocationAnomalies({ payments: [data], checkTargets: false }).length) {
        throw new StoreError('validation.allocationInvalid');
      }
    }
    if (!data.partyId) throw new StoreError('validation.partyRequired');
    if (!['in', 'out'].includes(data.direction)) throw new StoreError('validation.directionRequired');
    if (data.date && !isValidDateText(data.date)) throw new StoreError('validation.dateInvalid');
    if (data.cheque && data.cheque.dueDate && !isValidDateText(data.cheque.dueDate)) throw new StoreError('validation.dateInvalid');
    const method = data.method || 'cash';
    if (!PAYMENT_METHODS.includes(method)) throw new StoreError('validation.methodRequired');
    if (method === 'cheque') {
      // A cheque has no account until it is cleared.
      if (!data.cheque || typeof data.cheque !== 'object') throw new StoreError('validation.chequeRequired');
      if (!data.cheque.dueDate) throw new StoreError('validation.chequeDueDateRequired');
      if (!CHEQUE_STATUSES.includes(data.cheque.status || 'pending')) throw new StoreError('validation.chequeStatusRequired');
    } else if (!data.accountId) {
      throw new StoreError('validation.accountRequired');
    }
  },
  recurringExpenseTemplates(data) {
    if (!Number.isInteger(data.amount) || data.amount <= 0) throw new StoreError('validation.amountRequired');
    if (!data.accountId) throw new StoreError('validation.accountRequired');
    if (!data.category) throw new StoreError('validation.categoryRequired');
    if (!Number.isInteger(data.dayOfMonth) || data.dayOfMonth < 1 || data.dayOfMonth > 28) {
      throw new StoreError('validation.dayOfMonthInvalid');
    }
  },
  openingBalances(data) {
    if (!data.partyId) throw new StoreError('validation.partyRequired');
    if (!Number.isInteger(data.amount)) throw new StoreError('validation.amountRequired');
    if (data.date && !isValidDateText(data.date)) throw new StoreError('validation.dateInvalid');
  },
};

/**
 * Validates a document against its division rules.
 * Returns { ok, errors: [{ code, field, index }], warnings: [{ code, field, index }] }.
 */
export function validateDocument(input, context = {}) {
  const errors = [];
  const warnings = [];
  const items = context.items || [];
  const parties = context.parties || [];
  const options = context.options || {};
  const push = (list, code, field, index, params) => list.push({
    code, field, index: index === undefined ? null : index, ...(params ? { params } : {}),
  });
  if (!DIVISION_IDS.includes(input.division)) push(errors, 'validation.divisionRequired', 'division');
  if (!DOCUMENT_TYPE_CODE[input.type]) push(errors, 'validation.typeRequired', 'type');
  if (!input.date) push(errors, 'validation.dateRequired', 'date');
  else if (!isValidDateText(input.date)) push(errors, 'validation.dateInvalid', 'date');
  if (input.dueDate && !isValidDateText(input.dueDate)) push(errors, 'validation.dateInvalid', 'dueDate');
  const party = parties.find((row) => row.id === input.partyId);
  if (!party) push(errors, 'validation.partyRequired', 'partyId');
  else if (party.division !== input.division) push(errors, 'validation.partyWrongDivision', 'partyId');
  else if (input.type === 'sale' || input.type === 'saleReturn' || input.type === 'compensation') {
    if (!party.isCustomer) push(errors, 'validation.partyNotCustomer', 'partyId');
  } else if (input.type === 'purchase' || input.type === 'purchaseReturn' || input.type === 'purchaseCredit') {
    if (!party.isSupplier) push(errors, 'validation.partyNotSupplier', 'partyId');
  }
  const lines = Array.isArray(input.lines) ? input.lines : [];
  if (lines.length === 0 && input.type !== 'purchaseCredit') push(errors, 'validation.linesRequired', 'lines');
  const divisionConfig = DIVISIONS[input.division];
  // One item, one line per document (owner's decision, 2026-12-22): the same
  // item may never repeat inside a single invoice — not even with a different
  // expiry/lot; the other expiry goes on a separate invoice. This applies to
  // every document type with item lines (sale, purchase, both returns,
  // compensation, purchase credit), on create and on edit alike.
  const seenItemIds = new Set();
  lines.forEach((line, index) => {
    const item = items.find((row) => row.id === line.itemId);
    if (!item) {
      push(errors, 'validation.itemRequired', 'lines', index);
      return;
    }
    if (seenItemIds.has(line.itemId)) {
      push(errors, 'validation.duplicateItemLine', 'lines', index, { item: item.name });
    } else {
      seenItemIds.add(line.itemId);
    }
    if (item.division !== input.division) push(errors, 'validation.itemWrongDivision', 'lines', index);
    if (!Number.isInteger(line.qty3) || line.qty3 <= 0) push(errors, 'validation.qtyRequired', 'lines', index);
    if (!Number.isInteger(line.unitPrice) || line.unitPrice < 0) push(errors, 'validation.priceRequired', 'lines', index);
    // A zero price can be genuine (a gift line), but it is far more often a
    // typing slip: warn visibly, never block.
    else if (line.unitPrice === 0) push(warnings, 'validation.zeroPrice', 'lines', index, { item: item.name });
    const unitOptions = unitsForItem(item);
    const chosenUnit = unitOptions.find((unit) => unit.name === line.unit);
    if (line.unit && !chosenUnit) push(errors, 'validation.unitUnknown', 'lines', index);
    // طن/كيلو are always offered for feed (3.3.17); without the item datum
    // behind the unit there is no honest conversion, so saving is refused
    // with the exact field to fill in instead of converting at a wrong rate.
    if (chosenUnit && chosenUnit.missing) {
      push(errors, chosenUnit.missing === 'bagsPerTon'
        ? 'validation.bagsPerTonMissing' : 'validation.packWeightMissing', 'lines', index);
    }
    // C1: a quantity so small it converts to zero base units (0.020 kg from a
    // 50 kg sack) must be refused on screen, never saved to poison stock replay.
    let baseQty3 = null;
    try { baseQty3 = toBaseQty3(item, line.qty3, line.unit); } catch { baseQty3 = null; }
    if (Number.isInteger(line.qty3) && line.qty3 > 0 && chosenUnit && !chosenUnit.missing
      && baseQty3 !== null && baseQty3 <= 0) {
      push(errors, 'validation.qtyTooSmall', 'lines', index, { item: item.name });
    }
    // Medicines expiry is optional (3.3.11): a purchase or purchase-return line
    // may carry an expiry month/year or none; batches without one are tracked
    // as «بدون تاريخ صلاحية» in stock, sales, returns and reports.
  });
  if (input.paidNow && !input.paidAccountId) push(errors, 'validation.paidAccountRequired', 'paidAccountId');
  if (input.paidNow && input.paidMethod && !['cash', 'transfer', 'postal'].includes(input.paidMethod)) {
    push(errors, 'validation.methodRequired', 'paidMethod');
  }
  if (input.paidNow && (!Number.isInteger(input.paidNow) || input.paidNow < 0)) push(errors, 'validation.amountRequired', 'paidNow');
  // A compensation / purchase credit moves no cash: a paidNow on it used to vanish
  // from the treasury and the balance while the statement counted it.
  if (input.paidNow && (input.type === 'compensation' || input.type === 'purchaseCredit')) {
    push(errors, 'validation.paidNowNotAllowed', 'paidNow');
  }
  if (lines.length) {
    const totals = computeDocumentTotals(input);
    // A discount written beyond the invoice is clamped to a zero total in
    // the figures; without a warning the excess vanishes silently and a
    // typing slip (an extra zero) looks like a deliberate free invoice.
    const discount = input.invoiceDiscount || null;
    if (discount && discount.type === 'amount' && Number.isInteger(discount.value)
      && discount.value > totals.subtotal) {
      push(warnings, 'validation.discountExceedsTotal', 'invoiceDiscount');
    }
    if (discount && discount.type === 'percent' && Number.isInteger(discount.value)
      && discount.value > 10000) {
      push(warnings, 'validation.discountExceedsTotal', 'invoiceDiscount');
    }
    // Warning only: paying more than the invoice can be a genuine advance, and
    // aging now carries the excess as party credit instead of losing it.
    if (input.paidNow && Number.isInteger(input.paidNow) && input.paidNow > totals.total) {
      push(warnings, 'validation.paidNowExceedsTotal', 'paidNow');
    }
  }
  // No sale without stock. The caller passes the live documents (and, on an edit, the
  // document being edited) so the check sees the real on-hand quantity; without them
  // there is nothing to check against and the store's commit-time re-check decides.
  if (Array.isArray(context.documents) && errors.length === 0) {
    for (const shortage of stockShortages({
      documents: context.documents,
      items,
      candidate: input,
      original: context.original || null,
    })) {
      push(errors, shortage.type === 'purchaseReturn' ? 'validation.insufficientStockReturn' : 'validation.insufficientStock', 'lines', null, {
        item: shortage.itemName,
        available: shortage.availableText,
        requested: shortage.requestedText,
      });
    }
    // A supplier discount notice may only draw on eligible purchases from
    // that supplier before it: dated before the purchase, written for more
    // quantity than was bought net of returns, or for more money than is
    // still undiscounted, it is refused here with the eligible figures —
    // never silently clipped in the profit and stock figures.
    for (const excess of purchaseCreditExcess({
      documents: context.documents,
      items,
      candidate: input,
      original: context.original || null,
    })) {
      push(errors, excess.isCandidate
        ? 'validation.purchaseCreditExceedsPurchases'
        : 'validation.purchaseCreditStrandsLater', 'lines', excess.index, {
        item: excess.itemName,
        eligibleQty: excess.eligibleQtyText,
        requestedQty: excess.requestedQtyText,
        eligibleAmount: excess.eligibleAmountText,
        requestedAmount: excess.requestedAmountText,
      });
    }
  }
  return { ok: errors.length === 0, errors, warnings };
}

export function createAppStore({ db, deviceId, userId, clock, deviceCode }) {
  const now = clock || (() => new Date().toISOString());
  const localDeviceCode = deviceCode || 'A';
  let cache = null;
  let derivedCache = null;

  function invalidate() {
    cache = null;
    derivedCache = null;
  }

  /**
   * Every business write announces itself, so the sync engine can queue a push three
   * seconds later without every view having to remember to say so. Views may still
   * dispatch it themselves; a duplicate only re-arms the same debounce.
   */
  let savedChannel = null;
  function notifySaved(detail) {
    if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
      document.dispatchEvent(new CustomEvent('pt:saved', { detail: detail || null }));
    }
    // The same save in ANOTHER tab: BroadcastChannel never echoes to the
    // sender, so the receiving tab knows its open editor (if any) is now
    // stale and its cached dataset must be dropped. The rev check inside
    // every update transaction is what refuses the stale save itself.
    if (typeof window !== 'undefined' && typeof window.BroadcastChannel === 'function') {
      try {
        if (!savedChannel) savedChannel = new window.BroadcastChannel('nomo:record-saved');
        savedChannel.postMessage({ kind: 'saved', senderId: TAB_ID, ...(detail || {}) });
      } catch { /* a closed channel must never fail a save */ }
    }
  }

  /**
   * Optimistic concurrency for two tabs editing the same record: an editor
   * draft carries the rev it was opened at (patch.rev, or options.expectedRev
   * for deletes). If the stored rev has moved — the other tab saved first —
   * the stale save is refused visibly instead of silently overwriting it.
   * A patch with no rev is a partial/internal update merged onto the current
   * row, and stays allowed.
   */
  function expectedRevOf(patch, options) {
    if (options && Number.isInteger(options.expectedRev)) return options.expectedRev;
    if (patch && Number.isInteger(patch.rev)) return patch.rev;
    return null;
  }
  function assertRevCurrent(storeName, id, current, expectedRev) {
    if (expectedRev === null || expectedRev === undefined) return;
    if (!current || Number(current.rev || 0) !== expectedRev) {
      throw new StoreError('validation.recordChangedElsewhere', { store: storeName, id });
    }
  }

  // Settings cards are separate drafts over ONE singleton row. Each draft
  // carries the values of only the fields it owns, as drawn; inside the
  // write transaction those fields must still hold the drawn values, or
  // another tab/device changed that card's field and this stale draft must
  // not stomp it. A sibling card's save (disjoint fields) neither refreshes
  // nor invalidates this draft — the old shared privateRev did both wrong:
  // a profile save reloaded it and let a stale categories draft overwrite.
  function sameSettingValue(a, b) {
    if (Object.is(a, b)) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => Object.prototype.hasOwnProperty.call(b, key)
      && sameSettingValue(a[key], b[key]));
  }
  function assertSettingsBaseCurrent(part, current, baseValues) {
    if (!baseValues || typeof baseValues !== 'object') return;
    for (const [key, base] of Object.entries(baseValues)) {
      const fallback = DEFAULT_SETTINGS[part] ? DEFAULT_SETTINGS[part][key] : undefined;
      const held = current && current[key] !== undefined ? current[key] : fallback;
      if (!sameSettingValue(held, base)) {
        throw new StoreError('validation.recordChangedElsewhere', { store: 'settings', id: part, field: key });
      }
    }
  }

  // Group cards (division names, expense categories, expiry thresholds)
  // own a whole object/list, so a whole-field base refused a second tab's
  // DISJOINT edit — one tab renamed «الكتاكيت», the other «العلف», and the
  // second save died with «تعذّر الحفظ» and no way out but abandoning the
  // draft. Those cards instead pass options.mergeFields: a three-way merge
  // spec judged per sub-field/group/item inside the same write
  // transaction, against the row as it stands at commit.
  //   { kind: 'record', base, children: { key: spec } } — per-key merge;
  //     a child without its own spec is a plain value.
  //   { kind: 'set', base } — list merge: this draft's additions and
  //     removals relative to base are applied onto the current list, so
  //     disjoint adds/removes from two tabs both land and the same name
  //     added twice lands once. Order is the draft's when the other tab
  //     did not touch the list.
  //   { kind: 'value', base } — one leaf: unchanged on either side takes
  //     the other side; changed to the same thing takes it; changed to
  //     two different things is a real conflict and throws, naming the
  //     path so the card can say WHICH name clashed and offer a way out.
  function mergeSettingValue(part, field, path, current, draft, spec) {
    if (draft === undefined) return current;
    const base = spec ? spec.base : undefined;
    const kind = (spec && spec.kind) || 'value';
    if (kind === 'set') {
      const baseList = Array.isArray(base) ? base : [];
      const currentList = Array.isArray(current) ? current : [];
      const draftList = Array.isArray(draft) ? draft : [];
      const inList = (list, item) => list.some((row) => sameSettingValue(row, item));
      const sameSet = (a, b) => a.length === b.length && a.every((item) => inList(b, item));
      const dedupe = (list) => list.filter((item, index) => !inList(list.slice(0, index), item));
      if (sameSet(currentList, baseList)) return dedupe([...draftList]);
      const removed = baseList.filter((item) => !inList(draftList, item));
      const added = draftList.filter((item) => !inList(baseList, item));
      return dedupe([...currentList.filter((item) => !inList(removed, item)), ...added]);
    }
    if (kind === 'record') {
      const baseObj = base && typeof base === 'object' ? base : {};
      const currentObj = current && typeof current === 'object' ? current : {};
      const draftObj = draft && typeof draft === 'object' ? draft : {};
      const children = (spec && spec.children) || {};
      const mergedRecord = {};
      for (const key of new Set([...Object.keys(baseObj), ...Object.keys(currentObj), ...Object.keys(draftObj)])) {
        const childSpec = { ...(children[key] || { kind: 'value' }), base: baseObj[key] };
        const value = mergeSettingValue(part, field, [...path, key], currentObj[key], draftObj[key], childSpec);
        if (value !== undefined) mergedRecord[key] = value;
      }
      return mergedRecord;
    }
    if (sameSettingValue(current, base)) return draft;
    if (sameSettingValue(draft, base)) return current;
    if (sameSettingValue(current, draft)) return current;
    throw new StoreError('validation.recordChangedElsewhere', {
      store: 'settings', id: part, field, path,
    });
  }
  // A legacy/synced row may lack nested keys settings() fills from the
  // defaults when drawing the card (a missing direct.meds list, a missing
  // division name). The merge must judge against that same filled shape,
  // or the missing branch reads as «the other tab emptied it» and the
  // defaults the user sees are dropped by their own save. Only absent
  // keys fill; an explicitly emptied list/name stays emptied.
  function fillSettingDefaults(held, fallback) {
    if (held === undefined) return fallback;
    if (!held || !fallback || typeof held !== 'object' || typeof fallback !== 'object'
      || Array.isArray(held) || Array.isArray(fallback)) return held;
    const filled = { ...held };
    for (const key of Object.keys(fallback)) {
      filled[key] = fillSettingDefaults(held[key], fallback[key]);
    }
    return filled;
  }
  function mergeSettingsFields(part, current, patch, mergeFields) {
    if (!mergeFields || typeof mergeFields !== 'object') return patch;
    const next = { ...patch };
    for (const [key, spec] of Object.entries(mergeFields)) {
      const fallback = DEFAULT_SETTINGS[part] ? DEFAULT_SETTINGS[part][key] : undefined;
      const held = fillSettingDefaults(current ? current[key] : undefined, fallback);
      next[key] = mergeSettingValue(part, key, [key], held, patch ? patch[key] : undefined, spec);
    }
    return next;
  }

  // One live opening balance per party+role. The editor searches outside
  // any transaction when it opens, so two tabs can both see «none» and both
  // create — the balance then sums both rows and doubles. The uniqueness
  // check therefore lives inside the creation/update transaction itself.
  // Historical duplicates already in the book are left alone (they sum, as
  // before); only a write that would ADD a second live row is refused, and
  // editing one of two historical rows in place stays allowed.
  async function assertOpeningBalanceUniqueInTx(tx, candidate, selfId) {
    if (!candidate || candidate.deletedAt) return;
    const rows = await tx.getAll('openingBalances');
    const clash = rows.some((row) => row && !row.deletedAt && row.id !== selfId
      && row.partyId === candidate.partyId && row.role === candidate.role);
    if (!clash) return;
    const self = selfId ? rows.find((row) => row && row.id === selfId) : null;
    const alreadyDuplicate = Boolean(self && !self.deletedAt
      && self.partyId === candidate.partyId && self.role === candidate.role);
    if (!alreadyDuplicate) throw new StoreError('validation.openingBalanceExists');
  }

  // CB-21 cheap guard: one live expense per (recurringTemplateId, month).
  // The month-posting sheet checks alreadyPosted once when it opens, so
  // two tabs (or a stale sheet) both posted the rent/salaries twice. The
  // check therefore lives inside the write transaction, like the opening
  // balance guard above: a second posting of the same template+month is
  // refused whole. A deleted posting frees the month again, plain
  // expenses (no template) are untouched, and editing a historical
  // duplicate in place (same template+month as itself) stays allowed —
  // only moving a row INTO a month another live row already holds refuses.
  async function assertRecurringExpenseUniqueInTx(tx, candidates, selfId = null) {
    const wanted = (candidates || []).filter((row) => row && !row.deletedAt
      && row.recurringTemplateId && typeof row.date === 'string' && row.date.length >= 7);
    if (!wanted.length) return;
    const keyOf = (row) => `${row.recurringTemplateId}\u0000${row.date.slice(0, 7)}`;
    const seen = new Set();
    for (const row of wanted) {
      if (seen.has(keyOf(row))) throw new StoreError('expenses.alreadyPosted');
      seen.add(keyOf(row));
    }
    const existing = await tx.getAll('expenses');
    const self = selfId ? existing.find((row) => row && row.id === selfId) : null;
    for (const row of wanted) {
      if (self && !self.deletedAt && keyOf(self) === keyOf(row)) continue;
      const clash = existing.some((other) => other && !other.deletedAt
        && other.id !== selfId && other.id !== row.id
        && other.recurringTemplateId && typeof other.date === 'string'
        && keyOf(other) === keyOf(row));
      if (clash) throw new StoreError('expenses.alreadyPosted');
    }
  }

  // 3.3.19: editor-only fields (keys starting with «_», e.g. the conversion
  // hint's DOM node _hintNode added in 3.3.18) must never reach IndexedDB:
  // a DOM node is not structured-cloneable, so the put threw DataCloneError
  // and every feed document in طن/كيلو silently failed to save.
  function sanitizeDocumentLines(lines) {
    if (!Array.isArray(lines)) return lines;
    return lines.map((line, index) => {
      if (!line || typeof line !== 'object') return line;
      const clean = {};
      for (const [key, value] of Object.entries(line)) {
        if (!key.startsWith('_')) clean[key] = value;
      }
      clean.index = index;
      return clean;
    });
  }

  function stampCreate(data) {
    const timestamp = now();
    return {
      ...data,
      id: data.id || newId(),
      createdAt: timestamp,
      updatedAt: timestamp,
      createdBy: userId,
      updatedBy: userId,
      deviceId,
      deletedAt: null,
      rev: 1,
    };
  }

  function stampUpdate(existing, patch) {
    const timestamp = now();
    const merged = { ...existing, ...patch };
    merged.id = existing.id;
    merged.createdAt = existing.createdAt;
    merged.createdBy = existing.createdBy;
    merged.updatedAt = timestamp;
    merged.updatedBy = userId;
    merged.deviceId = deviceId;
    merged.rev = (existing.rev || 1) + 1;
    merged.deletedAt = patch.deletedAt !== undefined ? patch.deletedAt : (existing.deletedAt || null);
    return merged;
  }

  function outboxRow(storeName, record, op, options = {}) {
    return {
      // A receipt edit/delete the user explicitly confirmed after the timeline
      // warning carries its override to the Worker, which otherwise refuses a
      // change that starves an earlier sale. Never set for an oversell.
      ...(options.stockTimelineOverride === true ? { stockTimelineOverride: true } : {}),
      // A logo shrink carries the fingerprint of the logo it shrank to
      // the Worker, which refuses it over a newer server logo.
      ...(typeof options.logoShrinkOf === 'string' && options.logoShrinkOf
        ? {
          logoShrinkOf: options.logoShrinkOf,
          // Fields edited disjointly after the shrink queued: if the
          // shrink loses to a newer logo, exactly these fields are
          // rebased onto the landed logo instead of the whole stale body.
          logoShrinkFields: Array.isArray(options.logoShrinkFields)
            ? [...new Set(options.logoShrinkFields.filter((key) => typeof key === 'string' && key && key !== 'logoDataUrl' && key !== 'rev'))]
            : [],
        } : {}),
      // Fields rebased onto a landed winner (a rejected disjoint field,
      // or an explicit logo chosen while a batch was in flight) ride
      // over every later landing and every whole-row replacement until
      // the row is acknowledged: they live only in this row's body once
      // the winner has overwritten local settings.
      ...(Array.isArray(options.logoCarriedFields) && options.logoCarriedFields.length
        ? {
          logoCarriedFields: [...new Set(options.logoCarriedFields
            .filter((key) => typeof key === 'string' && key && key !== 'rev'
              && key !== 'quickUnlock' && key !== 'userNames'))],
        } : {}),
      // Per-field edit times for BOTH settings rows: a field the user
      // touched AFTER a server winner was saved rides over that winner
      // when it lands; a field touched before it does not, so an
      // explicit logo (or a disjoint edit) queued before the pull never
      // reverts winner fields the user never touched after it. The
      // device-only fields are never touch-stamped and never carried.
      ...(options.settingsFieldAt && typeof options.settingsFieldAt === 'object'
        && Object.keys(options.settingsFieldAt).length
        ? {
          settingsFieldAt: Object.fromEntries(Object.entries(options.settingsFieldAt)
            .filter(([key]) => key !== 'quickUnlock' && key !== 'userNames')),
        } : {}),
      // The value each touched field held before its first queued edit:
      // a composite field (categories, division names, thresholds) can
      // then merge three-way against a landed winner instead of riding
      // whole over a disjoint sub-field the winner changed.
      ...(options.settingsFieldBase && typeof options.settingsFieldBase === 'object'
        && Object.keys(options.settingsFieldBase).length
        ? {
          settingsFieldBase: Object.fromEntries(Object.entries(options.settingsFieldBase)
            .filter(([key]) => key !== 'quickUnlock' && key !== 'userNames')),
        } : {}),
      // One row per record: a second write before the first is pushed replaces it, so the
      // queue can never send an older body after a newer one. The key is stable on purpose.
      id: `${storeName}\u0000${record.id}`,
      store: storeName,
      recordId: record.id,
      rev: record.rev,
      op: op || (record.deletedAt ? 'delete' : 'put'),
      at: record.updatedAt,
      body: record,
    };
  }

  // H9: one outbox row per record, so a second write before the push
  // replaces the first — but two flags on the queued row are instructions
  // to the Worker that the new write did not revoke: `restore` (deliberate
  // resurrection of a deleted record) and `stockTimelineOverride` (the
  // user explicitly confirmed the timeline warning). Replacing the row
  // whole used to drop both, so editing a restored record offline got it
  // deleted again on sync, and editing an override purchase got it
  // refused insufficient-stock. Every outbox write in this store goes
  // through here so no path can forget. A delete drops `restore` (the
  // resurrection is being undone on purpose); the override rides along.
  // P0-03: the frozen facts of a cheque body, for deciding whether a
  // coalescing write steps over a state the Worker must see.
  function chequeFrozenKey(body) {
    if (!body || body.method !== 'cheque' || !body.cheque) return null;
    return JSON.stringify([
      body.direction, body.role || null, body.partyId,
      Math.trunc(body.amount || 0), Math.trunc(body.discount || 0),
      canonicalAllocations(body.allocations),
    ]);
  }
  async function putOutbox(tx, row) {
    const queued = await tx.get('outbox', row.id);
    const merged = { ...row };
    if (queued && queued.restore === true && row.op === 'put') merged.restore = true;
    if (queued && queued.stockTimelineOverride === true) merged.stockTimelineOverride = true;
    // P0-03/CB-05: cleared -> pending (legal undo) then cancel/edit/delete
    // offline coalesced into ONE row whose final body the Worker judged
    // straight against `cleared` and refused cheque-locked forever. The
    // intermediate body rides the row as `chequeViaBody`: the Worker
    // validates stored -> via -> final as the legal sequence it was.
    // The via that matters is the FIRST `pending` body: stored settled ->
    // that pending (frozen facts still the stored ones) -> anything is
    // legal, however many later steps coalesce. A note edit on the settled
    // cheque BEFORE the undo used to pin the via to that settled body, and
    // the pending step was then stepped over and lost (CB-05) — so a
    // settled via is upgraded to its pending form (same frozen facts,
    // exactly the undo step) once the queued body has passed pending,
    // while an already-pending via is kept earliest and never replaced.
    if (row.store === 'payments' && queued) {
      const via = queued.chequeViaBody && queued.chequeViaBody.cheque
        ? queued.chequeViaBody : null;
      const queuedBody = queued.body && queued.body.method === 'cheque'
        && queued.body.cheque && !queued.body.deletedAt ? queued.body : null;
      const steppedOver = queuedBody && (Boolean(row.body && row.body.deletedAt)
        || chequeStatus(queuedBody) !== chequeStatus(row.body)
        || chequeFrozenKey(queuedBody) !== chequeFrozenKey(row.body));
      if (via && chequeStatus(via) === 'pending') {
        merged.chequeViaBody = via;
      } else if (queuedBody && chequeStatus(queuedBody) === 'pending'
        && (steppedOver || via)) {
        merged.chequeViaBody = via ? {
          ...via,
          cheque: {
            ...via.cheque, status: 'pending', statusDate: null,
            clearedDate: null, clearedAccountId: null, wasCleared: false,
          },
        } : queuedBody;
      } else if (via) {
        merged.chequeViaBody = via;
      } else if (steppedOver) {
        merged.chequeViaBody = queuedBody;
      }
    }
    await tx.put('outbox', merged);
    return merged;
  }

  // C6: a settled cheque (cleared/bounced/cancelled) is final paper. The
  // money already landed (or definitively did not), so everything that
  // says WHOSE money it was and WHERE it was pointed is frozen:
  // direction, role, party, allocations, amount, discount and method.
  // Only note/date/paper details and the allowed status transitions
  // (cheques.js ALLOWED_TRANSITIONS) may still move. The old lock froze
  // only method/amount/discount, so a cleared customer cheque could be
  // flipped into a supplier payment and drain the bank twice.
  const CHEQUE_ALLOWED_TRANSITIONS = {
    pending: ['cleared', 'bounced', 'cancelled'],
    cleared: ['pending', 'bounced'],
    bounced: [],
    cancelled: ['pending'],
  };
  function isSettledCheque(record) {
    return Boolean(record && record.method === 'cheque' && record.cheque
      && ['cleared', 'bounced', 'cancelled'].includes(chequeStatus(record)));
  }
  function assertChequeEditAllowed(existing, merged) {
    if (!existing || existing.method !== 'cheque' || !existing.cheque) return;
    const from = chequeStatus(existing);
    const to = merged && merged.method === 'cheque' && merged.cheque
      ? chequeStatus(merged) : null;
    if (to !== null && to !== from
      && !(CHEQUE_ALLOWED_TRANSITIONS[from] || []).includes(to)) {
      throw new StoreError('validation.chequeLocked');
    }
    // Settling is not a chance to rewrite the paper either: a pending
    // cheque cleared/bounced/cancelled in the same patch that flips its
    // party or direction would bypass the freeze above.
    if (from === 'pending' && !(to && to !== 'pending')) return;
    const frozen = merged.method !== 'cheque'
      || merged.direction !== existing.direction
      || (merged.role || null) !== (existing.role || null)
      || merged.partyId !== existing.partyId
      || Math.trunc(merged.amount || 0) !== Math.trunc(existing.amount || 0)
      || Math.trunc(merged.discount || 0) !== Math.trunc(existing.discount || 0)
      || JSON.stringify(canonicalAllocations(merged.allocations))
        !== JSON.stringify(canonicalAllocations(existing.allocations));
    if (frozen) throw new StoreError('validation.chequeLocked');
    // Same status: the clearing/bounce facts are money movements too —
    // moving clearedAccountId/clearedDate/statusDate would move the
    // treasury entry without any transition authorising it.
    if (to === from && from !== 'pending') {
      for (const key of ['clearedAccountId', 'clearedDate', 'statusDate', 'wasCleared']) {
        if ((merged.cheque[key] || null) !== (existing.cheque[key] || null)) {
          throw new StoreError('validation.chequeLocked');
        }
      }
    }
  }
  function assertChequeDeletable(record) {
    if (isSettledCheque(record)) throw new StoreError('validation.chequeLocked');
  }

  // C8: the server caps defaultCostHistory at 200 entries; appending one
  // per cost change locked an active item's cost forever after ~6 months
  // of daily price moves. Same-day changes merge into one entry, and the
  // history trims to a safe 180: the oldest entry stays as the baseline
  // (documents before the kept window price at it) plus the newest 179.
  const COST_HISTORY_LIMIT = 180;
  function normalizeCostHistory(history) {
    const byDay = new Map();
    for (const entry of Array.isArray(history) ? history : []) {
      if (!entry || typeof entry.at !== 'string') continue;
      const at = /^\d{4}-\d{2}-\d{2}$/.test(entry.at) ? `${entry.at}T00:00:00.000Z` : entry.at;
      if (!Number.isFinite(Date.parse(at))) continue;
      byDay.set(at.slice(0, 10), { at, value: Math.trunc(entry.value || 0) });
    }
    const rows = [...byDay.values()].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    if (rows.length <= COST_HISTORY_LIMIT) return rows;
    return [rows[0], ...rows.slice(rows.length - (COST_HISTORY_LIMIT - 1))];
  }

  // C12: legacy settings rows carry date-only stamps (YYYY-MM-DD). The
  // server requires full ISO in fieldUpdatedAt, so a date-only stamp is
  // widened to that day's UTC midnight — normalised, never re-dated.
  function normalizeStamp(value) {
    if (typeof value !== 'string' || !value) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return isValidDateText(value) ? `${value}T00:00:00.000Z` : null;
    }
    return Number.isFinite(Date.parse(value)) ? value : null;
  }

  async function auditInside(tx, { action, entity, entityId, division, summary, before }) {
    const at = now();
    const row = makeAuditRow({
      id: newId(),
      at,
      userId,
      deviceId,
      action,
      entity,
      entityId,
      // Only a real division may stamp the audit row: a scope like 'default'
      // (allocation policies) used to land here and heal to null at sync, so
      // this device read a different audit row than every other device.
      division: DIVISION_IDS.includes(division) || division === SHARED ? division : null,
      summary,
      before,
    });
    await tx.put('auditLog', row);
    // The audit trail is append-only and must reach the other devices too, so its row
    // is queued in the SAME transaction as the business write it describes.
    await putOutbox(tx, outboxRow('auditLog', row, 'put'));
    return row;
  }

  async function list(storeName, options = {}) {
    // Every read presents the healed legacy shape — the same shape sync and
    // import write — so an old/imported row reads identically before and
    // after a sync round-trip, and on a device that never syncs at all.
    const rows = (await db.getAll(storeName)).map((row) => normalizeLegacyBody(storeName, row));
    const filtered = options.includeDeleted ? rows : rows.filter((row) => !row.deletedAt);
    if (options.division) return filtered.filter((row) => row.division === options.division);
    return filtered;
  }

  async function get(storeName, id) {
    // a route without an id must land on a not-found state, not on an IndexedDB error
    if (id === undefined || id === null || id === '') return null;
    const row = await db.get(storeName, id);
    if (!row || row.deletedAt) return null;
    return normalizeLegacyBody(storeName, row);
  }


  /**
   * The licence lock. The state is the owner's, kept on the server and cached here; while it
   * is on, nothing may be created, changed or deleted on this device. Reading is untouched.
   */
  let licenseLockedCache = null;
  async function licenseLocked() {
    // Read through to meta every time: unlinking (clearSession) and
    // another tab can change the lock under this store instance, and a
    // stale cached «locked» would keep an unlinked device read-only
    // until reload. One meta read per write check is negligible.
    licenseLockedCache = Boolean(await getMeta('licenseLocked', false));
    return licenseLockedCache;
  }
  async function setLicenseLocked(locked) {
    const next = Boolean(locked);
    const previous = await licenseLocked();
    if (next === previous) return previous;
    licenseLockedCache = next;
    await setMeta('licenseLocked', next);
    if (typeof document !== 'undefined') {
      document.dispatchEvent(new CustomEvent('pt:license', { detail: { locked: next } }));
    }
    return previous;
  }
  /**
   * The licence answer of a sync request, written ONLY while this device is
   * still linked to that request's workspace — checked and written in ONE
   * meta transaction. Checking first and writing after (setLicenseLocked)
   * left a window another tab's unlink could commit inside: clearSession
   * cleared the lock, then the landing answer wrote it back over the
   * unlinked book. IndexedDB serialises overlapping readwrite transactions,
   * so here the unlink either commits first (the session row read below
   * already says so, and nothing is written) or after (its own clear
   * overwrites this write). A missing session row is not an unlink — a
   * session handed to the engine without persisting — matching the
   * engine's stillLinkedTo. Returns whether the answer was applied.
   */
  async function setLicenseLockedIfLinked(workspaceId, locked) {
    if (!workspaceId) return false;
    const next = Boolean(locked);
    let applied = false;
    let previous = null;
    await db.tx(['meta'], 'readwrite', async (tx) => {
      const sessionRow = await tx.get('meta', SESSION_KEY);
      if (sessionRow && (!sessionRow.value || sessionRow.value.workspaceId !== workspaceId)) return;
      const lockRow = await tx.get('meta', 'licenseLocked');
      previous = Boolean(lockRow && lockRow.value);
      applied = true;
      if (previous !== next) await tx.put('meta', { key: 'licenseLocked', value: next });
    });
    if (applied) {
      licenseLockedCache = next;
      if (previous !== next && typeof document !== 'undefined') {
        document.dispatchEvent(new CustomEvent('pt:license', { detail: { locked: next } }));
      }
    }
    return applied;
  }
  async function assertWritable() {
    if (await licenseLocked()) throw new StoreError('validation.licenseReadOnly');
  }

  /**
   * Commit-time duplicate-line re-check (3.3.20), run INSIDE the write
   * transaction on every document save path — editor create/edit, the generic
   * create/update, and conflict-version restore — so no path through this
   * store can persist the same item twice in one document, even if a caller
   * skipped validateDocument. Throwing aborts the transaction: nothing is
   * saved, no number is consumed, no outbox or audit row is written.
   * Historical documents already stored with a repeated item are untouched
   * (reading, printing, deleting them still works); only a new save that
   * still carries the repeat is refused, naming the item, until the lines
   * are merged or split into a separate invoice.
   */
  async function assertNoDuplicateItemLinesInsideTx(tx, candidate) {
    if (!candidate || !Array.isArray(candidate.lines)) return;
    const seen = new Set();
    const duplicateIndexes = [];
    candidate.lines.forEach((line, index) => {
      if (!line || !line.itemId) return;
      if (seen.has(line.itemId)) duplicateIndexes.push(index);
      else seen.add(line.itemId);
    });
    if (!duplicateIndexes.length) return;
    const items = await tx.getAll('items');
    throw new StoreError('validation.documentInvalid', {
      ok: false,
      warnings: [],
      errors: duplicateIndexes.map((index) => {
        const item = items.find((row) => row.id === candidate.lines[index].itemId);
        return {
          code: 'validation.duplicateItemLine',
          field: 'lines',
          index,
          params: { item: item ? item.name : candidate.lines[index].itemId },
        };
      }),
    });
  }

  /**
   * Commit-time stock re-check, run INSIDE the write transaction so two tabs (or a
   * tab and a sync pull) cannot both pass a stale pre-check and oversell together.
   * Throwing here aborts the transaction: no document, no number consumed, no outbox
   * row, no audit row — the refused sale leaves no trace in stock, treasury or the
   * customer's balance.
   */
  async function assertStockInsideTx(tx, candidate, original) {
    if (!candidate) return;
    // Every document line quantity is positive; the sign comes from the document type
    // (a return is a positive quantity coming back). A non-positive line can only arrive
    // through a crafted body — a restored conflict version or a hand-made sync push —
    // where it would mask an oversell in the aggregation (sell 15, line −6, net 9), or
    // invent stock (a purchase return of −100). Refuse it at commit, for every type,
    // exactly as validateDocument already refuses it in the editor.
    const badLines = (Array.isArray(candidate.lines) ? candidate.lines : [])
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => !line || !Number.isInteger(line.qty3) || line.qty3 <= 0);
    if (badLines.length) {
      throw new StoreError('validation.documentInvalid', {
        ok: false,
        warnings: [],
        errors: badLines.map(({ index }) => ({
          code: 'validation.qtyRequired',
          field: 'lines',
          index,
        })),
      });
    }
    if (!STOCK_OUT_TYPES.includes(candidate.type)) return;
    const [documents, items] = await Promise.all([
      tx.getAll('documents'),
      tx.getAll('items'),
    ]);
    const shortages = stockShortages({
      documents: documents.filter((row) => !row.deletedAt),
      items: items.filter((row) => !row.deletedAt),
      candidate,
      original: original || null,
    });
    if (shortages.length) {
      throw new StoreError('validation.documentInvalid', {
        ok: false,
        warnings: [],
        errors: shortages.map((shortage) => ({
          code: shortage.type === 'purchaseReturn' ? 'validation.insufficientStockReturn' : 'validation.insufficientStock',
          field: 'lines',
          index: null,
          params: {
            item: shortage.itemName,
            available: shortage.availableText,
            requested: shortage.requestedText,
          },
        })),
      });
    }
  }

  /**
   * Commit-time discount-notice re-check, inside the write transaction on
   * every document save path (editor create/edit, generic create/update,
   * conflict restore), for the same reason as the stock re-check: no path
   * may persist an إشعار خصم beyond the eligible purchases from its supplier
   * before it — by date, quantity or cumulative amount — and no edit may
   * push a later notice beyond them either. Throwing aborts the
   * transaction: nothing is saved and no number is consumed. A historical
   * excess notice already stored is untouched by reading or deleting it;
   * editing it is refused until it is brought within the eligible figures.
   */
  async function assertPurchaseCreditInsideTx(tx, candidate, original) {
    const basis = (doc) => doc && ['purchase', 'purchaseReturn', 'purchaseCredit'].includes(doc.type) && !doc.deletedAt;
    if (!basis(candidate) && !basis(original)) return;
    const [documents, items] = await Promise.all([
      tx.getAll('documents'),
      tx.getAll('items'),
    ]);
    const excesses = purchaseCreditExcess({
      documents: documents.filter((row) => !row.deletedAt),
      items: items.filter((row) => !row.deletedAt),
      candidate,
      original: original || null,
    });
    if (excesses.length) {
      throw new StoreError('validation.documentInvalid', {
        ok: false,
        warnings: [],
        errors: excesses.map((excess) => ({
          code: excess.isCandidate
            ? 'validation.purchaseCreditExceedsPurchases'
            : 'validation.purchaseCreditStrandsLater',
          field: 'lines',
          index: excess.index,
          params: {
            item: excess.itemName,
            eligibleQty: excess.eligibleQtyText,
            requestedQty: excess.requestedQtyText,
            eligibleAmount: excess.eligibleAmountText,
            requestedAmount: excess.requestedAmountText,
          },
        })),
      });
    }
  }

  /**
   * Receipt-side timeline guard: editing or deleting a purchase / sale return
   * so an earlier sale loses its cover (date moved past the sale, quantity cut,
   * delete covered only by a later purchase) deepens the chronological
   * negative. The editor warns and confirms explicitly; without that explicit
   * override the commit layer refuses, so no other path can do it silently.
   * A documented legitimate correction stays possible through the override.
   */
  async function assertTimelineInsideTx(tx, candidate, original, allowOverride) {
    if (allowOverride) return false;
    const [documents, items] = await Promise.all([
      tx.getAll('documents'),
      tx.getAll('items'),
    ]);
    const rows = negativeStockAfter({
      documents: documents.filter((row) => !row.deletedAt),
      items: items.filter((row) => !row.deletedAt),
      candidate: candidate || null,
      original: original || null,
    });
    if (rows.length) {
      throw new StoreError('validation.negativeStockTimeline', {
        ok: false,
        warnings: [],
        errors: rows.map((row) => ({
          code: 'validation.negativeStockTimeline',
          field: 'lines',
          index: null,
          params: { item: row.itemName, after: row.afterText },
        })),
      });
    }
    return false;
  }

  // Item names are stored with single spaces: a double space typed by mistake
  // used to make the saved name differ invisibly from what the list shows.
  function cleanRecordName(storeName, data) {
    if (!data || typeof data.name !== 'string') return data;
    if (storeName === 'items') {
      const name = data.name.replace(/\s+/g, ' ').trim();
      return { ...data, name, nameNormalized: normalizeArabic(name) };
    }
    // F-24: the byNormalized index and the synced row must follow a rename
    // on EDIT too, not only on create — centrally, so no editor can forget.
    if (storeName === 'parties') {
      return { ...data, nameNormalized: normalizeArabic(data.name) };
    }
    return data;
  }

  /**
   * Commit-time allocation target re-check, inside the write transaction:
   * every pointed row must name a live invoice of the same party and the
   * voucher's side. The shape/value/refund checks already ran in the
   * payments validator; this is the part that needs the book. Throwing
   * aborts the transaction — nothing is saved, no outbox or audit row.
   * Historical anomalous rows are untouched until an update touches the
   * allocation fields, so clearing a legacy cheque is never trapped.
   */
  async function assertAllocationsInsideTx(tx, payment) {
    if (!payment || !Array.isArray(payment.allocations) || !payment.allocations.length) return;
    const documents = await tx.getAll('documents');
    if (allocationAnomalies({ documents, payments: [payment] }).length) {
      throw new StoreError('validation.allocationInvalid');
    }
  }


  // H3: an invoice that vouchers already allocate to, or returns link
  // to, belongs to its party — changing partyId orphaned the allocations
  // (the new party's invoice read «مسددة» from the old party's money
  // while aging still showed it open). Lowering the total under what is
  // already allocated (plus linked-return credit) is refused the same
  // way. Only a WORSENING change is judged: a legacy row already below
  // the floor can still take a note edit, it just cannot sink further.
  // P0-06/P0-07 (30 Dec audit): the old early return (`newTotal >=
  // oldTotal`) let two worsening edits through — cutting the original
  // quantity (or swapping its item) under a linked return while raising
  // the price to keep the total, and raising paidNow over allocated +
  // return credit. Both are judged here, inside the write transaction,
  // on every edit path (editor, generic update, conflict restore).
  async function assertDocumentPartyAndTotalInsideTx(tx, existing, merged) {
    if (!existing || !merged || merged.deletedAt) return;
    const partyChanged = merged.partyId !== existing.partyId;
    const newTotal = computeDocumentTotals(merged).total;
    const oldTotal = computeDocumentTotals(existing).total;
    const newPaidNow = Math.max(0, Math.trunc(merged.paidNow || 0));
    const oldPaidNow = Math.max(0, Math.trunc(existing.paidNow || 0));
    const [payments, documents, items] = await Promise.all([
      tx.getAll('payments'), tx.getAll('documents'), tx.getAll('items'),
    ]);
    const livePayments = (payments || []).filter((row) => row && !row.deletedAt
      // CRIT-08: bounced/cancelled cheque allocations settle nothing and
      // must not lock the invoice forever.
      && !(row.method === 'cheque' && row.cheque
        && ['bounced', 'cancelled'].includes(chequeStatus(row))));
    const allocatedTo = (documentId) => livePayments
      .reduce((sum, row) => sum + (row.allocations || [])
        .filter((entry) => entry && entry.documentId === documentId)
        .reduce((inner, entry) => inner + Math.max(0, Math.trunc(entry.amount || 0)), 0), 0);
    const allocated = allocatedTo(existing.id);
    const linkedReturns = (documents || [])
      .filter((row) => row && !row.deletedAt && row.status !== 'draft'
        && row.id !== existing.id && row.sourceDocumentId === existing.id);
    if (partyChanged && (allocated > 0 || linkedReturns.length)) {
      throw new StoreError('validation.documentPartyLocked', {
        params: { allocated, linked: linkedReturns.length },
      });
    }
    // P0-06: the original must still cover what its linked returns took
    // back, per item in base units. Cutting the quantity under the
    // returned amount — or replacing the item so its quantity reads
    // zero — breaks the return's cap after the fact and is refused.
    // Only a cut is judged: a legacy original already under its return
    // can still take a note edit.
    const returnType = existing.type === 'sale' ? 'saleReturn'
      : existing.type === 'purchase' ? 'purchaseReturn' : null;
    if (returnType && linkedReturns.some((row) => row.type === returnType)) {
      const itemById = new Map((items || []).filter((row) => row && !row.deletedAt)
        .map((row) => [row.id, row]));
      const returnedByItem = new Map();
      const returnedValueByItem = new Map();
      for (const row of linkedReturns) {
        if (row.type !== returnType) continue;
        for (const [itemId, qty3] of baseQtyByItem(row, itemById)) {
          returnedByItem.set(itemId, (returnedByItem.get(itemId) || 0) + qty3);
        }
        for (const [itemId, value] of netValueByItem(row)) {
          returnedValueByItem.set(itemId, (returnedValueByItem.get(itemId) || 0) + value);
        }
      }
      const oldQty = baseQtyByItem(existing, itemById);
      const newQty = baseQtyByItem(merged, itemById);
      for (const [itemId, returnedQty3] of returnedByItem) {
        const availableQty3 = newQty.get(itemId) || 0;
        if (availableQty3 < returnedQty3 && availableQty3 < (oldQty.get(itemId) || 0)) {
          const item = itemById.get(itemId);
          throw new StoreError('validation.documentBelowLinkedReturns', {
            params: {
              item: item ? item.name : itemId,
              availableQty3, requestedQty3: returnedQty3,
              linked: linkedReturns.filter((row) => row.type === returnType)
                .map((row) => row.number || row.id).join('، '),
            },
          });
        }
      }
      // A1, from the other side: cutting the original's price (or raising
      // its invoice discount) under what its linked returns already took
      // back in VALUE strands them exactly as cutting quantity does. Only
      // a deepening excess is judged, so a legacy stranded return does not
      // trap a note edit of the original.
      const oldValue = netValueByItem(existing);
      const newValue = netValueByItem(merged);
      for (const [itemId, returnedQty3] of returnedByItem) {
        const returnedValue = returnedValueByItem.get(itemId) || 0;
        const excessOf = (qty3, value) => (qty3 > 0
          ? { num: BigInt(returnedValue) * BigInt(qty3) - BigInt(returnedQty3) * BigInt(value), den: BigInt(qty3) }
          : { num: BigInt(returnedValue), den: 1n });
        const before = excessOf(oldQty.get(itemId) || 0, oldValue.get(itemId) || 0);
        const after = excessOf(newQty.get(itemId) || 0, newValue.get(itemId) || 0);
        if (after.num > after.den && after.num * before.den > before.num * after.den) {
          const item = itemById.get(itemId);
          const availableQty3 = newQty.get(itemId) || 0;
          const allowed = availableQty3 > 0
            ? Math.max(0, Math.floor((returnedQty3 * (newValue.get(itemId) || 0)) / availableQty3))
            : 0;
          throw new StoreError('validation.returnValueExceedsOriginal', {
            params: {
              item: item ? item.name : itemId,
              allowed: formatMoney(allowed), requested: formatMoney(returnedValue),
            },
          });
        }
      }
    }
    // P0-07 + HIGH-06: allocated + linked-return credit still owed back
    // + paidNow may never exceed the total — judged when the total drops
    // OR paidNow rises (the two worsening directions), so a legacy row
    // already over the floor is not trapped on a note edit.
    if (newTotal < oldTotal || newPaidNow > oldPaidNow) {
      const returnCredit = linkedReturns
        .filter((row) => !returnType || row.type === returnType)
        .reduce((sum, row) => sum + Math.max(0,
          computeDocumentTotals(row).total
          - Math.max(0, Math.trunc(row.paidNow || 0))
          - allocatedTo(row.id)), 0);
      if (newTotal < allocated + returnCredit + newPaidNow) {
        throw new StoreError('validation.documentTotalBelowAllocations', {
          params: { allocated: allocated + newPaidNow, returnCredit, total: newTotal },
        });
      }
    }
  }

  // H7: a return may not exceed what is left of its original. Linked to
  // a source invoice, the cap is that invoice's quantity per item minus
  // the returns already linked to it. Unlinked, the cap is the party's
  // net sold (saleReturn) / net purchased (purchaseReturn) per item —
  // where that history exists. With no history at all the goods may
  // predate the program, so the editor's explicit warning stays the
  // guard there instead of a hard block inventing a refusal.
  // Net value per item: line net after line and invoice discounts — the
  // money a return of that item may at most give back.
  function netValueByItem(document) {
    const totals = new Map();
    for (const line of computeDocumentTotals(document).lines) {
      if (!line || !line.itemId) continue;
      totals.set(line.itemId, (totals.get(line.itemId) || 0)
        + Math.trunc(line.netAfterInvoiceDiscount || 0));
    }
    for (const [itemId, value] of totals) totals.set(itemId, Math.max(0, value));
    return totals;
  }
  function baseQtyByItem(document, itemById) {
    const totals = new Map();
    for (const line of (document && document.lines) || []) {
      if (!line || !line.itemId) continue;
      const item = itemById.get(line.itemId);
      const qty3 = item
        ? toBaseQty3(item, Math.trunc(line.qty3 || 0), line.unit || item.baseUnit)
        : Math.trunc(line.qty3 || 0);
      totals.set(line.itemId, (totals.get(line.itemId) || 0) + qty3);
    }
    return totals;
  }
  async function assertReturnCapInsideTx(tx, candidate, original) {
    if (!candidate || candidate.deletedAt) return;
    if (candidate.type !== 'saleReturn' && candidate.type !== 'purchaseReturn') return;
    const sourceType = candidate.type === 'saleReturn' ? 'sale' : 'purchase';
    const [documents, items] = await Promise.all([
      tx.getAll('documents'), tx.getAll('items'),
    ]);
    const itemById = new Map((items || []).filter((row) => row && !row.deletedAt)
      .map((row) => [row.id, row]));
    const live = (documents || []).filter((row) => row && !row.deletedAt && row.status !== 'draft'
      && row.id !== candidate.id && !(original && row.id === original.id));
    const requested = baseQtyByItem(candidate, itemById);
    const refuse = (itemId, availableQty3, requestedQty3) => {
      const item = itemById.get(itemId);
      throw new StoreError('validation.returnExceedsOriginal', {
        params: {
          item: item ? item.name : itemId,
          availableQty3, requestedQty3,
        },
      });
    };
    // A1: quantity was capped, value was not — a return priced above its
    // original invented party credit and negative profit with one typing
    // slip. The value cap is per item, net of line/invoice discounts on
    // both sides, judged as an exact fraction (BigInt) with one piaster
    // of line-rounding tolerance. valueExcess(row) maps itemId to
    // { num, den, allowed, requested }: excess piasters = num / den.
    let valueExcess;
    if (candidate.sourceDocumentId) {
      const source = (documents || []).find((row) => row && row.id === candidate.sourceDocumentId);
      if (!source || source.deletedAt) throw new StoreError('validation.referenceDeleted');
      if (source.type !== sourceType || source.partyId !== candidate.partyId
        || source.division !== candidate.division) {
        throw new StoreError('validation.returnExceedsOriginal', {
          params: { item: '', availableQty3: 0, requestedQty3: 0 },
        });
      }
      const sourceQty = baseQtyByItem(source, itemById);
      const sourceValue = netValueByItem(source);
      const alreadyReturned = new Map();
      const alreadyValue = new Map();
      for (const row of live) {
        if (row.type !== candidate.type || row.sourceDocumentId !== source.id) continue;
        for (const [itemId, qty3] of baseQtyByItem(row, itemById)) {
          alreadyReturned.set(itemId, (alreadyReturned.get(itemId) || 0) + qty3);
        }
        for (const [itemId, value] of netValueByItem(row)) {
          alreadyValue.set(itemId, (alreadyValue.get(itemId) || 0) + value);
        }
      }
      for (const [itemId, qty3] of requested) {
        const remaining = (sourceQty.get(itemId) || 0) - (alreadyReturned.get(itemId) || 0);
        if (qty3 > remaining) refuse(itemId, Math.max(0, remaining), qty3);
      }
      valueExcess = (row) => {
        const rowQty = baseQtyByItem(row, itemById);
        const rowValue = netValueByItem(row);
        const out = new Map();
        for (const itemId of new Set([...rowQty.keys(), ...rowValue.keys()])) {
          const qty3 = rowQty.get(itemId) || 0;
          const value = rowValue.get(itemId) || 0;
          const sQty = sourceQty.get(itemId) || 0;
          const sValue = sourceValue.get(itemId) || 0;
          const aQty = alreadyReturned.get(itemId) || 0;
          const aValue = alreadyValue.get(itemId) || 0;
          // Cumulative proportional cap: everything returned so far plus
          // this row may not pass the original net value of the quantity
          // returned so far plus this row — a partial return above the
          // original unit price is refused, not only a full one.
          let entry;
          if (sQty > 0) {
            const allowedNum = BigInt(aQty + qty3) * BigInt(sValue) - BigInt(aValue) * BigInt(sQty);
            entry = {
              num: BigInt(value) * BigInt(sQty) - allowedNum,
              den: BigInt(sQty),
              allowed: Math.max(0, Number(allowedNum / BigInt(sQty))),
              requested: value,
            };
          } else {
            entry = { num: BigInt(value), den: 1n, allowed: 0, requested: value };
          }
          const cumulativeAllowed = sValue - aValue;
          if (BigInt(value - cumulativeAllowed) * entry.den > entry.num) {
            entry = {
              num: BigInt(value - cumulativeAllowed), den: 1n,
              allowed: Math.max(0, cumulativeAllowed), requested: value,
            };
          }
          out.set(itemId, entry);
        }
        return out;
      };
    } else {
      const net = new Map();
      const historyItems = new Set();
      const pools = new Map();
      const poolFor = (itemId) => {
        if (!pools.has(itemId)) {
          pools.set(itemId, {
            sourceQty: 0, sourceValue: 0, returnedQty: 0, returnedValue: 0,
            maxValue: 0, maxQty: 0,
          });
        }
        return pools.get(itemId);
      };
      for (const row of live) {
        if (row.partyId !== candidate.partyId || row.division !== candidate.division) continue;
        const sign = row.type === sourceType ? 1 : row.type === candidate.type ? -1 : 0;
        if (!sign) continue;
        const rowQty = baseQtyByItem(row, itemById);
        const rowValue = netValueByItem(row);
        for (const itemId of new Set([...rowQty.keys(), ...rowValue.keys()])) {
          historyItems.add(itemId);
          const qty3 = rowQty.get(itemId) || 0;
          const value = rowValue.get(itemId) || 0;
          net.set(itemId, (net.get(itemId) || 0) + sign * qty3);
          const pool = poolFor(itemId);
          if (sign > 0) {
            pool.sourceQty += qty3;
            pool.sourceValue += value;
            // Highest original net unit price for the item: returning at
            // the dearest batch's price is legitimate, above it is not.
            if (qty3 > 0 && (pool.maxQty === 0
              || BigInt(value) * BigInt(pool.maxQty) > BigInt(pool.maxValue) * BigInt(qty3))) {
              pool.maxValue = value;
              pool.maxQty = qty3;
            }
          } else {
            pool.returnedQty += qty3;
            pool.returnedValue += value;
          }
        }
      }
      // HIGH-05: history is per item. An item this party never traded may
      // predate the program (editor warning is the guard); a traded item is
      // capped at its net quantity.
      for (const [itemId, qty3] of requested) {
        if (!historyItems.has(itemId)) continue;
        const available = Math.max(0, net.get(itemId) || 0);
        if (qty3 > available) refuse(itemId, available, qty3);
      }
      valueExcess = (row) => {
        const rowQty = baseQtyByItem(row, itemById);
        const rowValue = netValueByItem(row);
        const out = new Map();
        for (const itemId of new Set([...rowQty.keys(), ...rowValue.keys()])) {
          if (!historyItems.has(itemId)) continue;
          const qty3 = rowQty.get(itemId) || 0;
          const value = rowValue.get(itemId) || 0;
          const pool = poolFor(itemId);
          let entry;
          if (pool.maxQty > 0) {
            const allowedNum = BigInt(qty3) * BigInt(pool.maxValue);
            entry = {
              num: BigInt(value) * BigInt(pool.maxQty) - allowedNum,
              den: BigInt(pool.maxQty),
              allowed: Math.max(0, Number(allowedNum / BigInt(pool.maxQty))),
              requested: value,
            };
          } else {
            entry = { num: BigInt(value), den: 1n, allowed: 0, requested: value };
          }
          // Cumulative cap: returned value in total may not pass the
          // total net value ever sold/bought of the item.
          const cumulativeAllowed = pool.sourceValue - pool.returnedValue;
          if (BigInt(value - cumulativeAllowed) * entry.den > entry.num) {
            entry = {
              num: BigInt(value - cumulativeAllowed), den: 1n,
              allowed: Math.max(0, cumulativeAllowed), requested: value,
            };
          }
          out.set(itemId, entry);
        }
        return out;
      };
    }
    // A legacy return already over the value cap is not trapped on a note
    // edit or an improvement; deepening its excess is refused. Moving it
    // to another party/source is a new judgement, no allowance carried.
    const comparable = original && original.type === candidate.type
      && original.partyId === candidate.partyId
      && original.division === candidate.division
      && (original.sourceDocumentId || null) === (candidate.sourceDocumentId || null);
    const before = comparable ? valueExcess(original) : new Map();
    for (const [itemId, entry] of valueExcess(candidate)) {
      if (entry.num <= entry.den) continue; // within one piaster of rounding
      const previous = before.get(itemId);
      if (previous && entry.num * previous.den <= previous.num * entry.den) continue;
      const item = itemById.get(itemId);
      throw new StoreError('validation.returnValueExceedsOriginal', {
        params: {
          item: item ? item.name : itemId,
          allowed: formatMoney(entry.allowed),
          requested: formatMoney(entry.requested),
        },
      });
    }
  }

  /**
   * A2: a settlement discount settles debt like cash, so a discount larger
   * than the debt left after the paid amount invented party credit that
   * silently ate future invoices. Cap: discount <= max(0, debt - amount),
   * where debt is the party's whole-book balance on the voucher's side
   * before this voucher (opening balances included, other vouchers
   * counted on receipt so two pending cheques cannot each discount the
   * same debt). The paid amount alone may still exceed the debt — that
   * is a genuine advance. A legacy excess voucher is not trapped on a
   * note edit; deepening the excess is refused.
   */
  async function assertSettlementDiscountInsideTx(tx, candidate, original) {
    if (!candidate || candidate.deletedAt) return;
    const discount = Math.trunc(candidate.discount || 0);
    if (discount <= 0 || !paymentSettles(candidate)) return;
    const role = candidate.role === 'supplier' || candidate.role === 'customer'
      ? candidate.role
      : (candidate.direction === 'out' ? 'supplier' : 'customer');
    const [documents, payments, openingBalances, items] = await Promise.all([
      tx.getAll('documents'), tx.getAll('payments'),
      tx.getAll('openingBalances'), tx.getAll('items'),
    ]);
    const others = (payments || []).filter((row) => row && !row.deletedAt
      && row.id !== candidate.id && !(original && row.id === original.id));
    const balances = computePartyBalances({
      parties: [{ id: candidate.partyId }],
      openingBalances, documents, payments: others, items,
    }, { chequeBalanceAt: 'receipt' });
    const entry = balances.get(candidate.partyId) || { customer: 0, supplier: 0 };
    const debt = Math.max(0, Math.trunc(entry[role] || 0));
    const excessOf = (row) => Math.trunc(row.discount || 0)
      - Math.max(0, debt - Math.max(0, Math.trunc(row.amount || 0)));
    const excess = excessOf(candidate);
    if (excess <= 0) return;
    // The original's excess is an allowance only while its discount was
    // actually settling: a cancelled/bounced cheque's discount counted
    // for nothing, so reviving it is judged fresh against today's debt.
    const originalCounted = original && !(original.method === 'cheque' && original.cheque
      && ['bounced', 'cancelled'].includes(chequeStatus(original)));
    const comparable = original && !original.deletedAt && originalCounted
      && original.partyId === candidate.partyId
      && (original.role || null) === (candidate.role || null)
      && original.direction === candidate.direction;
    if (comparable && excess <= excessOf(original)) return;
    throw new StoreError('validation.settlementDiscountExceedsDebt', {
      params: {
        allowed: formatMoney(Math.max(0, debt - Math.max(0, Math.trunc(candidate.amount || 0)))),
        requested: formatMoney(discount),
        debt: formatMoney(debt),
      },
    });
  }

  // Root guard against the whole divergence class (live 28 Dec 2026: the app
  // accepted completing a conversion datum, the Worker refused it, and the
  // client met rejected rows): every record the app saves must already pass
  // the Worker's own shape + cross-field rules, judged here before the write
  // with a clear Arabic refusal — never saved locally then rejected on sync.
  // Tombstones stay exempt: deleting a legacy row is the cleanup.
  function assertServerShape(storeName, record) {
    if (!record || record.deletedAt || !storeRule(storeName)) return;
    const body = normalizeLegacyBody(storeName, record);
    const validation = validateBody(storeName, body);
    let reason = validation.ok ? null : validation.reason;
    // A legacy row missing its base timestamps is healed by stampUpdate on
    // the next edit; trapping every edit on it helps nobody.
    if (reason === 'invalid-field:createdAt' || reason === 'invalid-field:updatedAt') reason = null;
    if (!reason && storeName === 'documents') {
      if (body.status === undefined) reason = 'missing-field:status';
      else if (body.status !== 'posted') reason = 'invalid-field:status';
      else if (!body.partyId) reason = 'missing-field:partyId';
      else if ((body.type === 'compensation' || body.type === 'purchaseCredit')
        && Number(body.paidNow) > 0) reason = 'paid-now-not-allowed';
      else if (Number(body.paidNow) > 0 && body.paidMethod
        && !['cash', 'transfer', 'postal'].includes(body.paidMethod)) reason = 'invalid-field:paidMethod';
      else if (Number(body.paidNow) > 0 && !body.paidAccountId) reason = 'missing-field:paidAccountId';
    }
    if (!reason && storeName === 'transfers' && body.fromAccountId
      && body.fromAccountId === body.toAccountId) reason = 'same-account-transfer';
    if (!reason && storeName === 'payments') {
      if (body.method !== 'cheque' && !body.accountId) reason = 'missing-field:accountId';
      else if (body.method === 'cheque' && !(body.cheque && typeof body.cheque === 'object')) reason = 'missing-field:cheque';
    }
    if (reason) {
      throw new StoreError('validation.serverShapeInvalid', { params: { reason }, reason });
    }
  }

  // References the Worker refuses when the target is a known tombstone
  // (reference-deleted:<field>): judged here on save so an edit pointing at
  // a deleted account/source/party refuses on screen, not after sync. A
  // ghost target the device never held still passes, exactly as the Worker.
  async function assertReferencesAlive(storeName, record, reader = db) {
    if (!record || record.deletedAt) return;
    const refs = [];
    if (storeName === 'documents') {
      if (record.paidAccountId) refs.push(['accounts', record.paidAccountId]);
      if (record.sourceDocumentId) refs.push(['documents', record.sourceDocumentId]);
    }
    if (storeName === 'payments') {
      if (record.partyId) refs.push(['parties', record.partyId]);
      if (record.accountId) refs.push(['accounts', record.accountId]);
      if (record.cheque && record.cheque.clearedAccountId) refs.push(['accounts', record.cheque.clearedAccountId]);
    }
    if (storeName === 'expenses' || storeName === 'recurringExpenseTemplates') {
      if (record.accountId) refs.push(['accounts', record.accountId]);
    }
    if (storeName === 'transfers') {
      if (record.fromAccountId) refs.push(['accounts', record.fromAccountId]);
      if (record.toAccountId) refs.push(['accounts', record.toAccountId]);
    }
    for (const [targetStore, targetId] of refs) {
      const target = await reader.get(targetStore, targetId);
      if (target && target.deletedAt) throw new StoreError('validation.referenceDeleted');
    }
    // A voucher/opening in a division the party has left is refused by the
    // Worker (party-division-moved); the document editor already checks it.
    if ((storeName === 'payments' || storeName === 'openingBalances') && record.partyId && record.division) {
      const party = await reader.get('parties', record.partyId);
      if (party && !party.deletedAt && party.division !== record.division) {
        throw new StoreError('validation.partyWrongDivision');
      }
    }
  }

  async function create(storeName, data) {
    await assertWritable();
    data = cleanRecordName(storeName, data);
    if (storeName === 'items' && !Array.isArray(data.defaultCostHistory)) {
      data = { ...data, defaultCostHistory: [{ at: now(), value: Math.trunc(data.defaultCost || 0) }] };
    }
    if (storeName === 'items' && Array.isArray(data.defaultCostHistory)) {
      data = { ...data, defaultCostHistory: normalizeCostHistory(data.defaultCostHistory) };
    }
    // H4: one allocation row per invoice from the first write.
    if (storeName === 'payments' && Array.isArray(data.allocations)) {
      if (data.allocations.some((row) => !row || !Number.isInteger(row.amount) || row.amount <= 0)) {
        throw new StoreError('validation.allocationInvalid');
      }
      data = { ...data, allocations: canonicalAllocations(data.allocations) };
    }
    const validator = STORE_VALIDATORS[storeName];
    if (validator) validator(data);
    if (storeName === 'documents') {
      await assertReturnCapInsideTx(db, data, null);
      const validation = validateDocument(data, {
        items: await list('items'), parties: await list('parties'), documents: await list('documents'),
      });
      if (!validation.ok) throw new StoreError('validation.documentInvalid', validation);
    }
    const record = stampCreate(data);
    assertServerShape(storeName, record);
    await assertReferencesAlive(storeName, record);
    const txStores = storeName === 'documents'
      ? [storeName, 'outbox', 'auditLog', 'items', 'payments']
      : storeName === 'payments'
        ? [storeName, 'outbox', 'auditLog', 'documents', 'openingBalances', 'items']
        : [storeName, 'outbox', 'auditLog'];
    await db.tx(txStores, 'readwrite', async (tx) => {
      if (storeName === 'documents') {
        await assertReturnCapInsideTx(tx, record, null);
        await assertStockInsideTx(tx, record, null);
        await assertNoDuplicateItemLinesInsideTx(tx, record);
        await assertPurchaseCreditInsideTx(tx, record, null);
      }
      if (storeName === 'payments') {
        await assertAllocationsInsideTx(tx, record);
        await assertSettlementDiscountInsideTx(tx, record, null);
      }
      if (storeName === 'openingBalances') await assertOpeningBalanceUniqueInTx(tx, record, null);
      if (storeName === 'expenses') await assertRecurringExpenseUniqueInTx(tx, [record]);
      await tx.put(storeName, record);
      await putOutbox(tx, outboxRow(storeName, record, 'put'));
      await auditInside(tx, {
        action: 'create',
        entity: storeName,
        entityId: record.id,
        division: record.division || record.scope || null,
        summary: `${storeName}: ${record.name || record.number || record.id}`,
      });
    });
    invalidate();
    notifySaved({ store: storeName, id: record.id, rev: record.rev });
    return record;
  }

  /**
   * Atomic batch create: every record validates and lands in ONE
   * transaction, or none does. Month posting of recurring expenses used to
   * create one by one, so a failure mid-list left the first expenses saved
   * and a second press duplicated them.
   */
  async function createMany(storeName, rows) {
    await assertWritable();
    const validator = STORE_VALIDATORS[storeName];
    const records = (rows || []).map((data) => {
      const cleaned = cleanRecordName(storeName, data);
      if (validator) validator(cleaned);
      return stampCreate(cleaned);
    });
    for (const record of records) { assertServerShape(storeName, record); await assertReferencesAlive(storeName, record); }
    if (!records.length) return records;
    const batchStores = storeName === 'payments'
      ? [storeName, 'outbox', 'auditLog', 'documents', 'openingBalances', 'items']
      : storeName === 'documents'
        ? [storeName, 'outbox', 'auditLog', 'items']
        : [storeName, 'outbox', 'auditLog'];
    await db.tx(batchStores, 'readwrite', async (tx) => {
      if (storeName === 'expenses') await assertRecurringExpenseUniqueInTx(tx, records);
      for (const record of records) {
        // Judged one by one against the rows already put in this same
        // transaction: two returns/discounts each inside its cap but
        // together over it refuse, and the abort saves none of them.
        if (storeName === 'documents') await assertReturnCapInsideTx(tx, record, null);
        if (storeName === 'payments') {
          await assertAllocationsInsideTx(tx, record);
          await assertSettlementDiscountInsideTx(tx, record, null);
        }
        await tx.put(storeName, record);
        await putOutbox(tx, outboxRow(storeName, record, 'put'));
        await auditInside(tx, {
          action: 'create',
          entity: storeName,
          entityId: record.id,
          division: record.division || record.scope || null,
          summary: `${storeName}: ${record.name || record.number || record.id}`,
        });
      }
    });
    invalidate();
    notifySaved();
    return records;
  }

  async function update(storeName, id, patch, options = {}) {
    await assertWritable();
    patch = cleanRecordName(storeName, patch);
    // A patch carrying deletedAt IS a delete, whatever the caller called
    // it: it must pass the same live-reference check as remove() inside
    // its transaction, or update becomes the orphaning back door around
    // every guarded delete path. deletedAt: null (the editor shape) is
    // an ordinary edit.
    const tombstoning = Boolean(patch && patch.deletedAt);
    const existing = await get(storeName, id);
    if (!existing) {
      // Deleted in another tab while this editor was open: say so, instead
      // of a bare not-found over a record the user is looking at.
      const raw = await db.get(storeName, id);
      if (raw && raw.deletedAt && expectedRevOf(patch, options) !== null) {
        throw new StoreError('validation.recordChangedElsewhere', { store: storeName, id });
      }
      throw new StoreError('validation.recordNotFound');
    }
    const expectedRev = expectedRevOf(patch, options);
    assertRevCurrent(storeName, id, existing, expectedRev);
    if ((storeName === 'parties' || storeName === 'items')
      && patch.name === undefined && typeof existing.name === 'string'
      && existing.nameNormalized !== normalizeArabic(existing.name)) {
      patch = { ...patch, nameNormalized: normalizeArabic(existing.name) };
    }
    if (storeName === 'items' && patch.defaultCost !== undefined
      && Math.trunc(patch.defaultCost || 0) !== Math.trunc(existing.defaultCost || 0)
      && !Array.isArray(patch.defaultCostHistory)) {
      // Date the change so replay keeps pricing old documents at the old
      // default cost; a legacy item seeds its old value at the epoch.
      const history = Array.isArray(existing.defaultCostHistory) && existing.defaultCostHistory.length
        ? [...existing.defaultCostHistory]
        : [{ at: '1970-01-01T00:00:00.000Z', value: Math.trunc(existing.defaultCost || 0) }];
      history.push({ at: now(), value: Math.trunc(patch.defaultCost || 0) });
      patch = { ...patch, defaultCostHistory: normalizeCostHistory(history) };
    }
    if (storeName === 'items' && Array.isArray(patch.defaultCostHistory)) {
      patch = { ...patch, defaultCostHistory: normalizeCostHistory(patch.defaultCostHistory) };
    } else if (storeName === 'items' && Array.isArray(existing.defaultCostHistory)
      && existing.defaultCostHistory.length > COST_HISTORY_LIMIT) {
      // A legacy row already over the server cap heals on any edit,
      // instead of trapping every save on serverShapeInvalid forever.
      patch = { ...patch, defaultCostHistory: normalizeCostHistory(existing.defaultCostHistory) };
    }
    // H4: canonical allocations on every payment edit.
    if (storeName === 'payments' && Array.isArray(patch.allocations)) {
      if (patch.allocations.some((row) => !row || !Number.isInteger(row.amount) || row.amount <= 0)) {
        throw new StoreError('validation.allocationInvalid');
      }
      patch = { ...patch, allocations: canonicalAllocations(patch.allocations) };
    }
    if (storeName === 'parties') {
      // Removing a role that has movements would hide its balance from every
      // list and block editing its invoices (the picker filters by role).
      // Changing the division of a party with movements is refused the same
      // way an item's conversion is locked: its documents, vouchers and
      // opening balances belong to the old division, and moving the party
      // would strand them there (the server already refuses every division
      // change as an immutable field; this keeps the local book honest too).
      const removingCustomer = existing.isCustomer && patch.isCustomer === false;
      const removingSupplier = existing.isSupplier && patch.isSupplier === false;
      const changingDivision = patch.division !== undefined && patch.division !== existing.division;
      if (removingCustomer || removingSupplier || changingDivision) {
        const [documents, payments, openings] = await Promise.all([
          list('documents'), list('payments'), list('openingBalances'),
        ]);
        const sideTypes = {
          customer: ['sale', 'saleReturn', 'compensation'],
          supplier: ['purchase', 'purchaseReturn', 'purchaseCredit'],
        };
        const hasMovements = (role) => documents.some((doc) => doc.partyId === id && sideTypes[role].includes(doc.type))
          || payments.some((pay) => pay.partyId === id && pay.role === role)
          || openings.some((row) => row.partyId === id && row.role === role);
        if ((removingCustomer && hasMovements('customer'))
          || (removingSupplier && hasMovements('supplier'))) {
          throw new StoreError('validation.partyRoleHasMovements');
        }
        if (changingDivision
          && (documents.some((doc) => doc.partyId === id)
            || payments.some((pay) => pay.partyId === id)
            || openings.some((row) => row.partyId === id))) {
          throw new StoreError('validation.partyDivisionHasMovements');
        }
      }
    }
    const merged = stampUpdate(existing, patch);
    if (storeName === 'payments') {
      if (tombstoning) assertChequeDeletable(existing);
      else assertChequeEditAllowed(existing, merged);
    }
    if (storeName === 'items') {
      // Completing a missing conversion datum (empty -> value) stays allowed
      // even with movements; changing/clearing a recorded one — including a
      // stored alt-unit factor dropped by a name-only edit — does not.
      if (conversionChangeLocked(existing, merged)) {
        const documents = await list('documents');
        if (documents.some((document) => (document.lines || []).some((line) => line.itemId === id))) {
          throw new StoreError('validation.conversionLocked');
        }
      }
    }
    // H14: the allocation guards judge a CHANGE. The editor sends the
    // whole payload, so «allocations key present» used to re-judge a
    // legacy orphan allocation (its invoice deleted on another device)
    // on a note-only edit and trap the voucher forever.
    const allocationChanged = storeName === 'payments' && (
      JSON.stringify(canonicalAllocations(merged.allocations))
        !== JSON.stringify(canonicalAllocations(existing.allocations))
      || Math.trunc(merged.amount || 0) !== Math.trunc(existing.amount || 0)
      || Math.trunc(merged.discount || 0) !== Math.trunc(existing.discount || 0)
      || merged.direction !== existing.direction
      || (merged.role || null) !== (existing.role || null)
      || merged.partyId !== existing.partyId);
    const validator = STORE_VALIDATORS[storeName];
    // Deleting a historical row is the cleanup, not a new violation:
    // remove() never re-validates the row it tombstones, and neither
    // does a tombstone arriving through update.
    if (validator && !tombstoning) {
      validator(merged, {
        existing,
        patch: storeName === 'payments' && !allocationChanged ? {} : patch,
      });
    }
    if (!tombstoning) { assertServerShape(storeName, merged); await assertReferencesAlive(storeName, merged); }
    const allocationTouched = allocationChanged || (storeName === 'payments'
      && Array.isArray(patch.allocations)
      && Object.keys(patch).every((key) => key === 'allocations' || key === 'rev'));
    // Reviving a bounced/cancelled cheque makes its discount settle debt
    // again, so the discount cap is judged then too — a note edit or a
    // bounce/clear transition of an already-judged voucher is not.
    const chequeRevived = storeName === 'payments' && !tombstoning
      && existing.method === 'cheque' && merged.method === 'cheque'
      && ['bounced', 'cancelled'].includes(chequeStatus(existing))
      && !['bounced', 'cancelled'].includes(chequeStatus(merged));
    const discountJudged = storeName === 'payments' && !tombstoning
      && (allocationChanged || chequeRevived);
    const baseTxStores = storeName === 'documents'
      ? [storeName, 'outbox', 'auditLog', 'items', 'payments']
      : discountJudged
        ? [storeName, 'outbox', 'auditLog', 'documents', 'openingBalances', 'items']
        : allocationTouched
          ? [storeName, 'outbox', 'auditLog', 'documents']
          : [storeName, 'outbox', 'auditLog'];
    const txStores = tombstoning ? deleteTxStores(storeName, baseTxStores) : baseTxStores;
    await db.tx(txStores, 'readwrite', async (tx) => {
      // Re-read inside the transaction: a save from another tab that landed
      // while this one was validating must not be overwritten by a merge
      // computed from the older row.
      const current = await tx.get(storeName, id);
      if (!current || current.deletedAt
        || Number(current.rev || 0) !== Number(existing.rev || 0)) {
        throw new StoreError('validation.recordChangedElsewhere', { store: storeName, id });
      }
      if (tombstoning) await assertNoLiveReferencesInsideTx(tx, storeName, id, merged);
      if (storeName === 'documents') {
        if (tombstoning) {
          // Exactly deleteDocument's checks: the tombstone moves no
          // stock, but stranding a discount notice or an earlier sale
          // is still refused.
          await assertPurchaseCreditInsideTx(tx, null, existing);
          await assertTimelineInsideTx(tx, null, existing, options.allowNegativeStockTimeline === true);
        } else {
          await assertReturnCapInsideTx(tx, merged, existing);
          await assertStockInsideTx(tx, merged, existing);
          await assertNoDuplicateItemLinesInsideTx(tx, merged);
          await assertPurchaseCreditInsideTx(tx, merged, existing);
          await assertTimelineInsideTx(tx, merged, existing, options.allowNegativeStockTimeline === true);
          await assertDocumentPartyAndTotalInsideTx(tx, existing, merged);
        }
      }
      if (allocationTouched && !tombstoning) await assertAllocationsInsideTx(tx, merged);
      if (discountJudged) await assertSettlementDiscountInsideTx(tx, merged, existing);
      if (storeName === 'openingBalances') await assertOpeningBalanceUniqueInTx(tx, merged, id);
      if (storeName === 'expenses' && !tombstoning) {
        await assertRecurringExpenseUniqueInTx(tx, [merged], id);
      }
      await tx.put(storeName, merged);
      await putOutbox(tx, outboxRow(storeName, merged, tombstoning ? 'delete' : 'put', {
        stockTimelineOverride: options.allowNegativeStockTimeline === true,
      }));
      await auditInside(tx, {
        action: tombstoning ? 'delete' : 'update',
        entity: storeName,
        entityId: merged.id,
        division: merged.division || merged.scope || null,
        summary: options.summary || `${storeName}: ${merged.name || merged.number || merged.id}`,
        before: existing,
      });
    });
    invalidate();
    notifySaved({ store: storeName, id: merged.id, rev: merged.rev });
    return merged;
  }

  // Stores whose live rows can point at a record being deleted. The check
  // runs INSIDE the delete transaction on every delete path (remove,
  // deleteDocument, tombstoneByPassword, and a tombstone patch through
  // update/updateDocument), so no caller — screen, import
  // repair, or a future path — can orphan a reference the screens happen
  // to guard today: a party's opening balance, every money path into an
  // account, a voucher allocation or a linked return pointing at an
  // invoice. Tombstoned references do not block: they move nothing.
  const DELETE_REFERENCE_STORES = {
    parties: ['documents', 'payments', 'openingBalances'],
    items: ['documents'],
    accounts: ['payments', 'expenses', 'transfers', 'documents', 'recurringExpenseTemplates'],
    documents: ['payments', 'documents'],
  };
  function liveReferencesUsed(storeName, id, read) {
    let used = false;
    if (storeName === 'parties') {
      used = read.documents.some((row) => row.partyId === id)
        || read.payments.some((row) => row.partyId === id)
        || read.openingBalances.some((row) => row.partyId === id);
    } else if (storeName === 'items') {
      used = read.documents.some((row) => (row.lines || []).some((line) => line.itemId === id));
    } else if (storeName === 'accounts') {
      used = read.payments.some((row) => row.accountId === id
          || (row.cheque && row.cheque.clearedAccountId === id))
        || read.expenses.some((row) => row.accountId === id)
        || read.transfers.some((row) => row.fromAccountId === id || row.toAccountId === id)
        || read.documents.some((row) => row.paidAccountId === id)
        || read.recurringExpenseTemplates.some((row) => row.accountId === id);
    } else if (storeName === 'documents') {
      used = read.payments.some((row) => !(row.method === 'cheque' && row.cheque
          && ['bounced', 'cancelled'].includes(chequeStatus(row)))
        && (row.allocations || []).some((allocation) => allocation.documentId === id))
        || read.documents.some((row) => row.id !== id && row.sourceDocumentId === id);
    }
    return used;
  }
  // What blocks an invoice's deletion, named: the linked returns by
  // their document numbers, and each allocating voucher by its cheque
  // number (vouchers carry no number of their own) or its date. The
  // refusal message names them so the owner knows exactly what to
  // delete or edit first instead of hunting the link by hand.
  function linkedDocumentLabels(id, read) {
    const numbers = [];
    const labels = [];
    for (const row of read.documents || []) {
      if (row.id !== id && row.sourceDocumentId === id) {
        if (row.number) numbers.push(row.number);
        labels.push(row.number || row.id);
      }
    }
    for (const row of read.payments || []) {
      if (row.method === 'cheque' && row.cheque
        && ['bounced', 'cancelled'].includes(chequeStatus(row))) continue;
      if ((row.allocations || []).some((allocation) => allocation.documentId === id)) {
        if (row.number) numbers.push(row.number);
        labels.push(row.number
          || (row.cheque && row.cheque.number ? `شيك ${row.cheque.number}` : null)
          || (row.date ? `سند ${row.date}` : 'سند'));
      }
    }
    return { numbers, labels };
  }
  function deleteRefusal(storeName, id, read) {
    const details = { store: storeName, id };
    if (storeName === 'documents') {
      const { numbers, labels } = linkedDocumentLabels(id, read);
      details.linkedNumbers = numbers;
      details.linkedLabels = labels;
      if (labels.length) {
        const shown = labels.slice(0, 5).join('، ');
        const rest = labels.length > 5 ? ` وغيرها (${labels.length - 5})` : '';
        details.params = { linked: ` (المرتبطة: ${shown}${rest})` };
      }
    }
    return new StoreError('validation.deleteHasMovements', details);
  }
  // An account's own opening balance is a movement no other record
  // references: deleting the account would make that money vanish
  // from every total. Refused on the current row AND on the incoming
  // tombstone body, so zeroing (or raising) the opening inside the
  // delete patch itself does not slip past — edit it to zero first,
  // save, then delete. The server mirrors this
  // (delete-account-opening-balance).
  function assertAccountOpeningDeletable(storeName, id, current, incoming) {
    if (storeName !== 'accounts' || !current || current.deletedAt) return;
    if (Number(current.openingBalance || 0) !== 0
      || Number((incoming && incoming.openingBalance) || 0) !== 0) {
      throw new StoreError('validation.accountOpeningBalanceDelete', { store: storeName, id });
    }
  }
  async function assertNoLiveReferencesInsideTx(tx, storeName, id, incoming = null) {
    const referenceStores = DELETE_REFERENCE_STORES[storeName];
    if (!referenceStores) return;
    if (storeName === 'accounts') {
      assertAccountOpeningDeletable(storeName, id, await tx.get(storeName, id), incoming);
    }
    const alive = (rows) => (rows || []).filter((row) => row && !row.deletedAt);
    const read = {};
    for (const name of referenceStores) read[name] = alive(await tx.getAll(name));
    if (liveReferencesUsed(storeName, id, read)) throw deleteRefusal(storeName, id, read);
  }
  // The same verdict before the typed confirmation, so the refusal is
  // never a surprise after typing the password; the in-transaction
  // check above stays the authoritative one.
  async function assertNoLiveReferences(storeName, id) {
    const referenceStores = DELETE_REFERENCE_STORES[storeName];
    if (!referenceStores) return;
    if (storeName === 'accounts') {
      assertAccountOpeningDeletable(storeName, id, await get(storeName, id), null);
    }
    const read = {};
    for (const name of referenceStores) read[name] = await list(name);
    if (liveReferencesUsed(storeName, id, read)) throw deleteRefusal(storeName, id, read);
  }
  const deleteTxStores = (storeName, extra = []) => Array.from(new Set([
    storeName, 'outbox', 'auditLog', ...extra, ...(DELETE_REFERENCE_STORES[storeName] || []),
  ]));

  async function remove(storeName, id, options = {}) {
    await assertWritable();
    const existing = await get(storeName, id);
    if (!existing) throw new StoreError('validation.recordNotFound');
    if (storeName === 'payments') assertChequeDeletable(existing);
    await assertNoLiveReferences(storeName, id);
    // Deleting is confirmed by the fixed edit/delete password (3.3.11):
    // typing the full name failed on hamza/taa/double-space details.
    if (options.confirmText !== undefined && !isEditDeletePassword(options.confirmText)) {
      throw new StoreError('validation.passwordMismatch');
    }
    assertRevCurrent(storeName, id, existing, expectedRevOf(null, options));
    const tombstone = stampUpdate(existing, { deletedAt: now() });
    const removeStores = deleteTxStores(storeName, storeName === 'documents' ? ['items'] : []);
    await db.tx(removeStores, 'readwrite', async (tx) => {
      const current = await tx.get(storeName, id);
      if (!current || current.deletedAt
        || Number(current.rev || 0) !== Number(existing.rev || 0)) {
        throw new StoreError('validation.recordChangedElsewhere', { store: storeName, id });
      }
      await assertNoLiveReferencesInsideTx(tx, storeName, id);
      if (storeName === 'documents') {
        await assertPurchaseCreditInsideTx(tx, null, existing);
        await assertTimelineInsideTx(tx, null, existing, options.allowNegativeStockTimeline === true);
      }
      await tx.put(storeName, tombstone);
      await putOutbox(tx, outboxRow(storeName, tombstone, 'delete', {
        stockTimelineOverride: options.allowNegativeStockTimeline === true,
      }));
      await auditInside(tx, {
        action: 'delete',
        entity: storeName,
        entityId: tombstone.id,
        division: tombstone.division || tombstone.scope || null,
        summary: options.summary || `delete ${storeName}: ${tombstone.name || tombstone.number || tombstone.id}`,
        before: existing,
      });
    });
    invalidate();
    notifySaved({ store: storeName, id: tombstone.id, rev: tombstone.rev });
    return tombstone;
  }

  async function nextNumberInTx(tx, division, type) {
    const prefix = DIVISIONS[division] ? DIVISIONS[division].prefix : 'XX';
    const code = DOCUMENT_TYPE_CODE[type];
    const metaKey = `seq:${division}:${type}`;
    const row = await tx.get('meta', metaKey);
    let highest = row && Number(row.value) ? Number(row.value) : 0;
    // CB-09 cheap guard: after a device wipe + initialPull the meta
    // counter is gone but the pulled documents are here — issuing 0001
    // again collides on the server (duplicate-document-number). Resume
    // past the highest existing number for this exact prefix+device
    // (tombstones included: the server still holds that number), inside
    // the same transaction that writes the new document.
    const head = `${prefix}-${code}-${localDeviceCode}-`;
    for (const document of await tx.getAll('documents')) {
      const number = String((document && document.number) || '');
      if (!number.startsWith(head)) continue;
      const suffix = number.slice(head.length);
      if (/^\d+$/.test(suffix)) highest = Math.max(highest, Number(suffix));
    }
    const next = highest + 1;
    await tx.put('meta', { key: metaKey, value: next });
    return `${head}${String(next).padStart(4, '0')}`;
  }

  async function createDocument(input) {
    await assertWritable();
    const current = await settings();
    const context = {
      items: await list('items'),
      parties: await list('parties'),
      documents: await list('documents'),
      options: { ...(input.__options || {}) },
    };
    const payload = { ...input, lines: sanitizeDocumentLines(input.lines) };
    delete payload.__options;
    // Cap first: its refusal names the real limit, where the stock
    // shortage inside validateDocument would mask it for purchase returns.
    await assertReturnCapInsideTx(db, payload, null);
    const validation = validateDocument(payload, context);
    if (!validation.ok) throw new StoreError('validation.documentInvalid', validation);
    const record = await db.tx(
      ['documents', 'outbox', 'auditLog', 'meta', 'items', 'accounts', 'payments'],
      'readwrite', async (tx) => {
      await assertReturnCapInsideTx(tx, payload, null);
      await assertStockInsideTx(tx, payload, null);
      await assertNoDuplicateItemLinesInsideTx(tx, payload);
      await assertPurchaseCreditInsideTx(tx, payload, null);
      const number = await nextNumberInTx(tx, payload.division, payload.type);
      const created = stampCreate({
        ...payload,
        number,
        status: 'posted',
        lines: payload.lines.map((line, index) => ({ ...line, index })),
      });
      // H10: the editor path skipped the server-shape and live-reference
      // guards the generic create runs, so a 40k-char note or a deleted
      // paid account saved locally and was then refused by sync forever.
      // Judged inside the transaction on the exact row being written;
      // throwing aborts it, number included.
      assertServerShape('documents', created);
      await assertReferencesAlive('documents', created, tx);
      await tx.put('documents', created);
      await putOutbox(tx, outboxRow('documents', created, 'put'));
      await auditInside(tx, {
        action: 'create',
        entity: 'documents',
        entityId: created.id,
        division: created.division,
        summary: `${created.type} ${created.number}`,
      });
      return created;
    });
    invalidate();
    notifySaved({ store: 'documents', id: record.id, rev: record.rev });
    return { record, warnings: validation.warnings };
  }

  async function updateDocument(id, patch, options = {}) {
    await assertWritable();
    const existing = await get('documents', id);
    if (!existing) {
      const raw = await db.get('documents', id);
      if (raw && raw.deletedAt && expectedRevOf(patch, options) !== null) {
        throw new StoreError('validation.recordChangedElsewhere', { store: 'documents', id });
      }
      throw new StoreError('validation.recordNotFound');
    }
    assertRevCurrent('documents', id, existing, expectedRevOf(patch, options));
    const clean = { ...patch };
    if (clean.lines !== undefined) clean.lines = sanitizeDocumentLines(clean.lines);
    delete clean.id;
    delete clean.division;
    delete clean.type;
    delete clean.number;
    delete clean.createdAt;
    delete clean.createdBy;
    delete clean.status;
    const merged = { ...existing, ...clean };
    // A deletedAt patch is a delete (see update): same live-reference
    // check as deleteDocument, and no editor validation of a row that
    // is going away — deleteDocument never re-validates it either.
    const tombstoning = Boolean(clean.deletedAt);
    if (!tombstoning) await assertReturnCapInsideTx(db, merged, existing);
    const validation = tombstoning
      ? { ok: true, errors: [], warnings: [] }
      : validateDocument(merged, {
        items: await list('items'),
        parties: await list('parties'),
        documents: await list('documents'),
        original: existing,
        options: {
          allowMissingLot: true,
          ...(options.validation || {}),
        },
      });
    if (!validation.ok) throw new StoreError('validation.documentInvalid', validation);
    if (!tombstoning) { assertServerShape('documents', merged); await assertReferencesAlive('documents', merged); }
    const record = await db.tx(deleteTxStores('documents', ['items']), 'readwrite', async (tx) => {
      const current = await tx.get('documents', id);
      if (!current || current.deletedAt
        || Number(current.rev || 0) !== Number(existing.rev || 0)) {
        throw new StoreError('validation.recordChangedElsewhere', { store: 'documents', id });
      }
      if (tombstoning) {
        await assertNoLiveReferencesInsideTx(tx, 'documents', id);
        await assertPurchaseCreditInsideTx(tx, null, existing);
        await assertTimelineInsideTx(tx, null, existing, options.allowNegativeStockTimeline === true);
      } else {
        await assertReturnCapInsideTx(tx, merged, existing);
        await assertStockInsideTx(tx, merged, existing);
        await assertNoDuplicateItemLinesInsideTx(tx, merged);
        await assertPurchaseCreditInsideTx(tx, merged, existing);
        await assertTimelineInsideTx(tx, merged, existing, options.allowNegativeStockTimeline === true);
        await assertDocumentPartyAndTotalInsideTx(tx, existing, merged);
      }
      const updated = stampUpdate(existing, clean);
      await tx.put('documents', updated);
      await putOutbox(tx, outboxRow('documents', updated, tombstoning ? 'delete' : 'put', {
        stockTimelineOverride: options.allowNegativeStockTimeline === true,
      }));
      await auditInside(tx, {
        action: tombstoning ? 'delete' : 'update',
        entity: 'documents',
        entityId: updated.id,
        division: updated.division,
        summary: `${updated.type} ${updated.number}`,
        before: existing,
      });
      return updated;
    });
    invalidate();
    notifySaved({ store: 'documents', id: record.id, rev: record.rev });
    return { record, warnings: validation.warnings };
  }

  async function deleteDocument(id, confirmPassword, options = {}) {
    await assertWritable();
    const existing = await get('documents', id);
    if (!existing) throw new StoreError('validation.recordNotFound');
    assertRevCurrent('documents', id, existing, expectedRevOf(null, options));
    if (!isEditDeletePassword(confirmPassword)) throw new StoreError('validation.passwordMismatch');
    const tombstone = stampUpdate(existing, { deletedAt: now() });
    await db.tx(deleteTxStores('documents', ['items']), 'readwrite', async (tx) => {
      const current = await tx.get('documents', id);
      if (!current || current.deletedAt
        || Number(current.rev || 0) !== Number(existing.rev || 0)) {
        throw new StoreError('validation.recordChangedElsewhere', { store: 'documents', id });
      }
      await assertNoLiveReferencesInsideTx(tx, 'documents', id);
      await assertPurchaseCreditInsideTx(tx, null, existing);
      await assertTimelineInsideTx(tx, null, existing, options.allowNegativeStockTimeline === true);
      await tx.put('documents', tombstone);
      await putOutbox(tx, outboxRow('documents', tombstone, 'delete', {
        stockTimelineOverride: options.allowNegativeStockTimeline === true,
      }));
      await auditInside(tx, {
        action: 'delete',
        entity: 'documents',
        entityId: tombstone.id,
        division: tombstone.division,
        summary: `${existing.type} ${existing.number}`,
        before: existing,
      });
    });
    invalidate();
    notifySaved();
    return tombstone;
  }

  /**
   * Puts a losing conflict version back as a normal, queued edit — through the same
   * commit layer as every other write. A restored sale (or compensation) passes the
   * same in-transaction stock check as a new or edited invoice: lines aggregated,
   * tons converted, and the quantity the current version of this same document already
   * has out counts as available to it, so a legitimate restore is not refused for stock
   * its own current version is holding. A refused restore aborts the transaction —
   * no document, outbox or audit row changes — and the caller leaves the conflict
   * listed, so the version can be restored later once stock covers it. A tombstoned
   * current version holds no stock, so resurrecting a sale over it gets no floor.
   */
  function restoredConflictBody(existing, recordId, body, timestamp) {
    return {
      ...body,
      id: recordId,
      createdAt: (existing && existing.createdAt) || body.createdAt || timestamp,
      createdBy: (existing && existing.createdBy) || body.createdBy || userId,
      updatedAt: timestamp,
      updatedBy: userId,
      deviceId,
      deletedAt: null,
      rev: ((existing && existing.rev) || 0) + 1,
    };
  }

  /**
   * Every refusal a conflict restore can meet, judged through one reader:
   * the write transaction itself at commit, or the plain database for the
   * pre-check below. Same checks, same errors, either way — the pre-check
   * can never pass a restore the commit would refuse on the same data,
   * and the commit re-checks so a race between the two still refuses.
   */
  async function assertConflictRestoreChecks(reader, storeName, recordId, existing, restored) {
    if (storeName === 'payments' && Array.isArray(restored.allocations)) {
      restored.allocations = canonicalAllocations(restored.allocations);
    }
    if (storeName === 'items' && Array.isArray(restored.defaultCostHistory)) {
      restored.defaultCostHistory = normalizeCostHistory(restored.defaultCostHistory);
    }
    assertServerShape(storeName, restored);
    await assertReferencesAlive(storeName, restored, reader);
    if (storeName === 'documents') {
      await assertStockInsideTx(reader, restored, existing && !existing.deletedAt ? existing : null);
      await assertNoDuplicateItemLinesInsideTx(reader, restored);
      await assertPurchaseCreditInsideTx(reader, restored, existing && !existing.deletedAt ? existing : null);
      // Same chronological guard as an ordinary edit: a restored purchase
      // moved after the sale it covered must refuse, not starve it silently.
      await assertTimelineInsideTx(reader, restored, existing && !existing.deletedAt ? existing : null, false);
      if (existing && !existing.deletedAt) {
        await assertDocumentPartyAndTotalInsideTx(reader, existing, restored);
      }
      await assertReturnCapInsideTx(reader, restored, existing && !existing.deletedAt ? existing : null);
    }
    if (storeName === 'payments') {
      // A restored voucher may not point at a deleted/foreign invoice,
      // and may not rewrite a settled cheque's frozen facts either.
      // Explicit owner conflict-restore is the deliberate exception to the cheque lock.
      await assertAllocationsInsideTx(reader, restored);
      await assertSettlementDiscountInsideTx(
        reader, restored, existing && !existing.deletedAt ? existing : null);
    }
    if (storeName === 'parties' && existing && restored.division !== existing.division) {
      // Same division lock as an ordinary edit: a restored version from
      // another division must not strand this party's movements.
      const [documents, payments, openings] = await Promise.all([
        reader.getAll('documents'), reader.getAll('payments'), reader.getAll('openingBalances'),
      ]);
      const alive = (rows) => (rows || []).filter((row) => row && !row.deletedAt && row.partyId === recordId);
      if (alive(documents).length || alive(payments).length || alive(openings).length) {
        throw new StoreError('validation.partyDivisionHasMovements');
      }
    }
    if (storeName === 'items' && existing && conversionChangeLocked(existing, restored)) {
      // A conflict restore is an edit like any other: it may complete a
      // missing conversion datum, never rewrite a recorded one under
      // existing movements. Throwing aborts the transaction, so the
      // conflict stays listed and nothing is queued.
      const documents = await reader.getAll('documents');
      if ((documents || []).some((document) => (document.lines || []).some((line) => line.itemId === recordId))) {
        throw new StoreError('validation.conversionLocked');
      }
    }
    if (storeName === 'openingBalances') await assertOpeningBalanceUniqueInTx(reader, restored, recordId);
  }

  /**
   * The restore's refusals, judged before anything is asked of the user:
   * the conflicts screen runs this first, so a version that can never be
   * restored (oversold, duplicated lines, stranded discount notice, a
   * locked division/conversion/opening, a licence-locked device) is
   * refused with its real reason instead of after a negative-treasury
   * confirmation for a write that will not happen. Writes nothing; the
   * restore itself re-checks inside its transaction.
   */
  async function checkConflictRestore(storeName, recordId, body) {
    await assertWritable();
    if (!body || typeof body !== 'object') throw new StoreError('validation.recordNotFound');
    const existing = await db.get(storeName, recordId);
    const restored = restoredConflictBody(existing, recordId, body, now());
    await assertConflictRestoreChecks(db, storeName, recordId, existing, restored);
  }

  async function restoreConflictVersion(storeName, recordId, body) {
    await assertWritable();
    if (!body || typeof body !== 'object') throw new StoreError('validation.recordNotFound');
    const txStores = [...new Set([storeName, 'outbox', 'auditLog', 'items', 'documents',
      'payments', 'openingBalances', 'accounts', 'parties'])];
    const record = await db.tx(txStores, 'readwrite', async (tx) => {
      const existing = await tx.get(storeName, recordId);
      const restored = restoredConflictBody(existing, recordId, body, now());
      await assertConflictRestoreChecks(tx, storeName, recordId, existing, restored);
      await tx.put(storeName, restored);
      // `restore` tells the Worker this is a deliberate resurrection: a plain edit cannot
      // bring a deleted record back, only this path can.
      await putOutbox(tx, { ...outboxRow(storeName, restored, 'put'), restore: true });
      await auditInside(tx, {
        action: 'update',
        entity: storeName,
        entityId: restored.id,
        division: restored.division || null,
        summary: `restore ${storeName}: ${restored.name || restored.number || restored.id}`,
        before: existing || null,
      });
      return restored;
    });
    invalidate();
    notifySaved();
    return record;
  }

  /**
   * A voucher or an expense is deleted the same way a document is: a tombstone that syncs,
   * an audit row, and a typed confirmation. Everything that reads balances recomputes from
   * the live rows, so the money effect goes with it: the party balance, the treasury, and
   * the remaining amount of any invoice the voucher had settled.
   */
  async function tombstoneByPassword(storeName, id, confirmPassword, summaryOf, options = {}) {
    // get(), not db.get(): a tombstone is already deleted, and deleting it
    // again used to bump rev and write fresh audit/outbox rows (H10).
    const existing = await get(storeName, id);
    if (!existing) throw new StoreError('validation.recordNotFound');
    if (storeName === 'payments') assertChequeDeletable(existing);
    assertRevCurrent(storeName, id, existing, expectedRevOf(null, options));
    if (!isEditDeletePassword(confirmPassword)) throw new StoreError('validation.passwordMismatch');
    const tombstone = stampUpdate(existing, { deletedAt: now() });
    await db.tx(deleteTxStores(storeName), 'readwrite', async (tx) => {
      const current = await tx.get(storeName, id);
      if (!current || current.deletedAt
        || Number(current.rev || 0) !== Number(existing.rev || 0)) {
        throw new StoreError('validation.recordChangedElsewhere', { store: storeName, id });
      }
      await assertNoLiveReferencesInsideTx(tx, storeName, id);
      await tx.put(storeName, tombstone);
      await putOutbox(tx, outboxRow(storeName, tombstone, 'delete'));
      await auditInside(tx, {
        action: 'delete',
        entity: storeName,
        entityId: tombstone.id,
        division: tombstone.division || (tombstone.scope && tombstone.scope !== 'shared' ? tombstone.scope : null),
        summary: summaryOf(existing),
        before: existing,
      });
    });
    invalidate();
    notifySaved();
    return tombstone;
  }

  async function deletePayment(id, confirmPassword, options = {}) {
    await assertWritable();
    return tombstoneByPassword('payments', id, confirmPassword, (row) => `payment ${row.direction || ''} ${row.amount}`.trim(), options);
  }

  async function deleteExpense(id, confirmPassword, options = {}) {
    await assertWritable();
    return tombstoneByPassword('expenses', id, confirmPassword, (row) => `expense ${row.category || ''} ${row.amount}`.trim(), options);
  }

  async function getMeta(key, fallback = null) {
    const row = await db.get('meta', key);
    return row ? row.value : fallback;
  }

  async function setMeta(key, value) {
    await db.put('meta', { key, value });
    return value;
  }

  /**
   * Default settings rows carry DEFAULT_STAMP and rev 0: they are older than any real
   * edit, so a device can never let its own defaults beat the server's settings. They
   * are never pushed either (the engine skips them).
   * A linked device passes deferDefaults until its first pull has finished, so it does
   * not create its own defaults while the server's settings are still on the way.
   */
  function defaultSettingsRow(part) {
    return {
      ...DEFAULT_SETTINGS[part],
      id: part,
      createdAt: DEFAULT_STAMP,
      updatedAt: DEFAULT_STAMP,
      createdBy: 'system-default',
      updatedBy: 'system-default',
      deviceId: null,
      deletedAt: null,
      rev: 0,
    };
  }

  async function ensureMeta(options = {}) {
    const schema = await getMeta('schemaVersion', null);
    if (schema !== SCHEMA_VERSION) await setMeta('schemaVersion', SCHEMA_VERSION);
    if (!(await getMeta('deviceId', null))) await setMeta('deviceId', deviceId);
    if (!(await getMeta('deviceCode', null))) await setMeta('deviceCode', localDeviceCode);
    if (!(await getMeta('installedAt', null))) await setMeta('installedAt', now());
    if ((await getMeta('hasSyncedBefore', null)) === null) await setMeta('hasSyncedBefore', false);
    if (options.deferDefaults) return;
    const publicSettings = await db.get('settings', 'public');
    if (!publicSettings) await db.put('settings', defaultSettingsRow('public'));
    const privateSettings = await db.get('settings', 'private');
    if (!privateSettings) await db.put('settings', defaultSettingsRow('private'));
  }

  /**
   * M3 defaults: one cash account and one bank account, created only when the workspace
   * has no account at all. On a LINKED device this runs only after the first pull, so a
   * device can never overwrite the server's accounts with its own defaults.
   */
  async function seedDefaults(options = {}) {
    if (options.linked && !(await getMeta('hasSyncedBefore', false))) return { created: 0, skipped: 'before-first-pull' };
    const existing = await db.getAll('accounts');
    if (existing.length > 0) return { created: 0 };
    const seeded = [];
    for (const account of DEFAULT_ACCOUNTS) {
      seeded.push(await create('accounts', { ...account }));
    }
    return { created: seeded.length, accounts: seeded };
  }

  async function settings() {
    const publicRow = normalizeLegacyBody('settings', await db.get('settings', 'public'));
    const privateRow = normalizeLegacyBody('settings', await db.get('settings', 'private'));
    return {
      public: { ...DEFAULT_SETTINGS.public, ...(publicRow || {}) },
      private: {
        ...DEFAULT_SETTINGS.private,
        ...(privateRow || {}),
        // Closed for good: a settings row written before the rule (or by an older
        // device) may still say true; it must never reopen selling without stock.
        negativeStockAllowed: false,
        categories: {
          shared: (privateRow && privateRow.categories && privateRow.categories.shared) || DEFAULT_SETTINGS.private.categories.shared,
          direct: {
            chicks: (privateRow && privateRow.categories && privateRow.categories.direct && privateRow.categories.direct.chicks) || DEFAULT_SETTINGS.private.categories.direct.chicks,
            feed: (privateRow && privateRow.categories && privateRow.categories.direct && privateRow.categories.direct.feed) || DEFAULT_SETTINGS.private.categories.direct.feed,
            meds: (privateRow && privateRow.categories && privateRow.categories.direct && privateRow.categories.direct.meds) || DEFAULT_SETTINGS.private.categories.direct.meds,
          },
        },
        quickUnlock: { ...DEFAULT_SETTINGS.private.quickUnlock, ...((privateRow && privateRow.quickUnlock) || {}) },
        divisionNames: { ...DEFAULT_SETTINGS.private.divisionNames, ...((privateRow && privateRow.divisionNames) || {}) },
      },
      rows: { public: publicRow, private: privateRow },
    };
  }

  async function saveSettings(part, patch, options = {}) {
    await assertWritable();
    if (patch && patch.negativeStockAllowed !== undefined) {
      patch = { ...patch, negativeStockAllowed: false };
    }
    // credit terms are whole days; a value that arrives as a fraction (0.35 for 35) is
    // rounded rather than stored as-is
    if (patch && (patch.creditDaysCustomer !== undefined || patch.creditDaysSupplier !== undefined)) {
      const fixed = { ...patch };
      for (const key of ['creditDaysCustomer', 'creditDaysSupplier']) {
        if (fixed[key] === undefined) continue;
        const value = Number(fixed[key]);
        fixed[key] = Number.isFinite(value) ? (value > 0 && value < 1 ? Math.round(value * 100) : Math.round(value)) : fixed[key];
      }
      patch = fixed;
    }
    // The read, the draft-base check and the merge all happen inside ONE
    // transaction, on the row as it stands at commit: a card draft carries
    // options.baseValues (the fields it owns, as drawn) and is refused if
    // another tab/device changed one of those fields meanwhile, while a
    // sibling card's disjoint save merges cleanly underneath it. A group
    // card carries options.mergeFields instead (see mergeSettingValue):
    // disjoint sub-field/group/item edits from two tabs merge, and only a
    // same-leaf clash is refused. A patch rev (older callers/tests) still
    // means the whole row must not have moved. Internal partial saves
    // (logo shrink, demo seed) pass neither and merge onto the current
    // row, never a pre-transaction snapshot.
    let merged = null;
    await db.tx(['settings', 'outbox', 'auditLog'], 'readwrite', async (tx) => {
      const current = await tx.get('settings', part);
      if (patch && Number.isInteger(patch.rev)) {
        assertRevCurrent('settings', part, current, patch.rev);
      }
      assertSettingsBaseCurrent(part, current, options.baseValues);
      const effectivePatch = mergeSettingsFields(part, current, patch, options.mergeFields);
      merged = current
        ? stampUpdate(current, { ...effectivePatch })
        : { ...stampCreate({ ...DEFAULT_SETTINGS[part], id: part }), ...effectivePatch, id: part };
      // A disjoint settings edit queued after a logo shrink replaces the
      // outbox row whole; without carrying the shrink fingerprint over,
      // the queued shrink would lose its server-side guard and stomp a
      // newer server logo after all. An explicit new logo drops it:
      // that edit is the owner's, judged by the normal conflict rules.
      let logoShrinkOf = part === 'public' ? options.logoShrinkOf : undefined;
      let logoShrinkFields = logoShrinkOf ? [] : undefined;
      let logoCarriedFields;
      const queued = await tx.get('outbox', `settings\u0000${part}`);
      // Fields that may carry a stamp/touch time: the synced settings
      // fields themselves. The device-only fields (quickUnlock,
      // userNames) are never stamped, never touch-timed, never carried,
      // so they cannot ride a rebase or leave in a stamp map.
      const settingsRule = storeRule('settings') || {};
      const stampable = new Set(Object.keys(settingsRule.fields || {})
        .filter((key) => key !== 'fieldUpdatedAt'));
      const neverStamp = new Set(settingsRule.neverSync || []);
      const cloneValue = (value) => (value && typeof value === 'object'
        ? JSON.parse(JSON.stringify(value)) : value);
      // Accumulate per-field edit times (and first-touch bases) across
      // queued saves, on BOTH settings rows. A logo SHRINK is not an
      // explicit choice, so it never stamps the logo field: the
      // fingerprint guard judges it, not the clock.
      const settingsFieldAt = {
        ...(queued && queued.settingsFieldAt && typeof queued.settingsFieldAt === 'object'
          ? queued.settingsFieldAt : {}),
      };
      const settingsFieldBase = {
        ...(queued && queued.settingsFieldBase && typeof queued.settingsFieldBase === 'object'
          ? queued.settingsFieldBase : {}),
      };
      for (const key of Object.keys(settingsFieldAt)) {
        if (!stampable.has(key) || neverStamp.has(key)) delete settingsFieldAt[key];
        else {
          const normalized = normalizeStamp(settingsFieldAt[key]);
          if (normalized) settingsFieldAt[key] = normalized;
          else delete settingsFieldAt[key];
        }
      }
      for (const key of Object.keys(settingsFieldBase)) {
        if (!stampable.has(key) || neverStamp.has(key)) delete settingsFieldBase[key];
      }
      for (const key of Object.keys(effectivePatch || {})) {
        if (!stampable.has(key) || neverStamp.has(key)) continue;
        if (key === 'logoDataUrl' && options.logoShrinkOf) continue;
        if (!(key in settingsFieldAt) && current && key in current) {
          settingsFieldBase[key] = cloneValue(current[key]);
        }
        settingsFieldAt[key] = merged.updatedAt;
      }
      if (queued) {
        // Carried fields (rebased disjoint fields, an explicit logo or
        // its clearing) may live ONLY in the queued/rejected row's body:
        // a landed winner overwrote local settings, so replacing the
        // row whole from local would silently drop them. Preserve every
        // carried field this patch does not itself touch, and keep the
        // marker until the row is acknowledged. A field the patch does
        // touch is superseded by the patch and drops off the marker.
        const carried = new Set([
          ...(Array.isArray(queued.logoCarriedFields) ? queued.logoCarriedFields : []),
          ...(Array.isArray(queued.logoShrinkFields) ? queued.logoShrinkFields : []),
        ].filter((field) => stampable.has(field) && !neverStamp.has(field)));
        const kept = [];
        for (const field of carried) {
          if (patch && patch[field] !== undefined) continue;
          if (queued.body && field in queued.body
            && JSON.stringify(queued.body[field]) !== JSON.stringify(current && current[field])) {
            merged[field] = queued.body[field];
          }
          kept.push(field);
        }
        if (kept.length) logoCarriedFields = kept;
        if (part === 'public' && !logoShrinkOf && !(patch && patch.logoDataUrl !== undefined)
          && typeof queued.logoShrinkOf === 'string' && queued.logoShrinkOf) {
          // If the local logo already moved off the queued shrink body
          // (a newer logo landed over it), this edit is already based
          // on the landed logo: the fingerprint is obsolete and must
          // not ride along to be judged against a logo it never shrank.
          if ((current && current.logoDataUrl) === (queued.body && queued.body.logoDataUrl)) {
            logoShrinkOf = queued.logoShrinkOf;
            logoShrinkFields = [
              ...(Array.isArray(queued.logoShrinkFields) ? queued.logoShrinkFields : []),
              ...Object.keys(effectivePatch || {}),
            ].filter((field) => stampable.has(field) && !neverStamp.has(field));
          }
        }
      }
      {
        // Stamp each touched field ON the row itself, on BOTH settings
        // rows: pull delivers only the latest settings row, so another
        // device judging an edit made after a first winner (but before
        // a second winner that never touched the field) needs when that
        // field last changed on the server, not the row's updatedAt. A
        // shrink never stamps the logo (fingerprint judges it); carried
        // fields keep their original touch time; device-only fields
        // are never stamped.
        const priorStamps = current && current.fieldUpdatedAt
          && typeof current.fieldUpdatedAt === 'object' ? current.fieldUpdatedAt : null;
        const stamps = {};
        for (const [key, at] of Object.entries(priorStamps || {})) {
          // C12: a legacy date-only stamp widens to full ISO instead of
          // poisoning every future settings save on the server.
          const normalized = normalizeStamp(at);
          if (stampable.has(key) && !neverStamp.has(key) && normalized) stamps[key] = normalized;
        }
        // A field with no stamp yet — above all every untouched field
        // on the first stamped save of a pre-upgrade row — baselines at
        // the PREVIOUS row's updatedAt, never at this save: this save
        // did not change that field, so stamping it now would make a
        // disjoint edit made on another device before this save (but
        // after the previous row) look older than a field nobody here
        // touched, and it would revert silently from the book. The
        // touched-field loop below then stamps exactly what this save
        // changed, so a later same-field save still wins. A brand-new
        // row asserts its defaults at creation, so it baselines there.
        const priorAt = (current && normalizeStamp(current.updatedAt)) || merged.updatedAt;
        for (const key of Object.keys(merged)) {
          if (!stampable.has(key) || neverStamp.has(key)) continue;
          if (!(key in stamps)) stamps[key] = priorAt;
        }
        for (const key of Object.keys(effectivePatch || {})) {
          if (!stampable.has(key) || neverStamp.has(key)) continue;
          if (key === 'logoDataUrl' && options.logoShrinkOf) continue;
          stamps[key] = merged.updatedAt;
        }
        for (const field of logoCarriedFields || []) {
          if (patch && patch[field] !== undefined) continue;
          const at = normalizeStamp(queued && queued.settingsFieldAt && queued.settingsFieldAt[field])
            || normalizeStamp(queued && queued.body && queued.body.fieldUpdatedAt
              && queued.body.fieldUpdatedAt[field]);
          if (at) stamps[field] = at;
        }
        if (Object.keys(stamps).length) merged.fieldUpdatedAt = stamps;
        else delete merged.fieldUpdatedAt;
      }
      await tx.put('settings', merged);
      await putOutbox(tx, outboxRow('settings', merged, 'put', {
        logoShrinkOf, logoShrinkFields, logoCarriedFields, settingsFieldAt, settingsFieldBase,
      }));
      await auditInside(tx, {
        action: 'settings',
        entity: 'settings',
        entityId: part,
        division: null,
        summary: `settings:${part}`,
        before: current || null,
      });
    });
    invalidate();
    notifySaved({ store: 'settings', id: part, rev: merged.rev });
    return merged;
  }

  async function loadDataset() {
    if (cache) return cache;
    const snapshot = await db.readSnapshot(SYNCED_STORES);
    const dataset = {};
    for (const storeName of SYNCED_STORES) {
      dataset[storeName] = (snapshot[storeName] || [])
        .map((row) => normalizeLegacyBody(storeName, row))
        .filter((row) => !row.deletedAt);
    }
    dataset.settingsPublic = dataset.settings.find((row) => row.id === 'public') || null;
    dataset.settingsPrivate = dataset.settings.find((row) => row.id === 'private') || null;
    cache = dataset;
    return dataset;
  }

  function computeDerived(dataset) {
    const stock = replayStock({ documents: dataset.documents, items: dataset.items });
    const chequeBalanceAt = (dataset.settingsPrivate && dataset.settingsPrivate.chequeBalanceAt) || 'receipt';
    const partyBalances = computePartyBalances(dataset, { chequeBalanceAt });
    const accountBalances = computeAccountBalances(dataset);
    return { stock, partyBalances, accountBalances, chequeBalanceAt, builtAt: now() };
  }

  async function derived() {
    if (derivedCache) return derivedCache;
    const dataset = await loadDataset();
    derivedCache = computeDerived(dataset);
    return derivedCache;
  }

  /**
   * Fingerprint of everything computeDerived reads. The derived stores are
   * a write-only cache (nothing reads stockMovements/aggregates back), so
   * rebuilding them on every boot was pure cost: replay + clear + rewrite
   * of every movement (F-18). When the stamp's fingerprint still matches,
   * the rebuild is skipped; derived() still computes fresh in memory.
   */
  function derivedFingerprint(dataset) {
    let hash = 0x811c9dc5;
    const mix = (text) => {
      for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
      }
    };
    mix(`cheque:${(dataset.settingsPrivate && dataset.settingsPrivate.chequeBalanceAt) || 'receipt'};`);
    for (const storeName of ['parties', 'items', 'documents', 'payments', 'openingBalances', 'accounts', 'transfers', 'expenses']) {
      mix(`${storeName}:`);
      for (const row of dataset[storeName] || []) mix(JSON.stringify(row));
      mix(';');
    }
    return (hash >>> 0).toString(16);
  }

  /** Rebuilds the local-only derived stores (cache only, never synced, never backed up). */
  async function refreshDerivedStores() {
    const dataset = await loadDataset();
    const fingerprint = derivedFingerprint(dataset);
    const stamp = await db.get('aggregates', 'derived').catch(() => null);
    if (stamp && stamp.fingerprint === fingerprint && stamp.schemaVersion === SCHEMA_VERSION) {
      return derivedCache;
    }
    const computed = computeDerived(dataset);
    derivedCache = computed;
    const movements = computed.stock.movements.map((movement) => ({ ...movement, id: movement.id }));
    // One transaction: an interruption can never leave an empty movement cache
    // beside a fresh aggregates stamp.
    await db.tx(['stockMovements', 'aggregates'], 'readwrite', async (tx) => {
      await tx.clear('stockMovements');
      if (movements.length) tx.putMany('stockMovements', movements);
      await tx.put('aggregates', {
        id: 'derived',
        builtAt: computed.builtAt,
        movementCount: movements.length,
        documentCount: dataset.documents.length,
        schemaVersion: SCHEMA_VERSION,
        fingerprint,
      });
    });
    return computed;
  }

  async function pendingChangeCount() {
    return db.count('outbox');
  }

  const BUSINESS_STORES = SYNCED_STORES.filter((name) => name !== 'settings' && name !== 'auditLog');

  /**
   * True when the device holds nothing but the two accounts every fresh workspace starts
   * with, exactly as seeded: default name/kind/scope, zero opening balance, rev 1, alive.
   * seedDefaults() writes those with an outbox row and an audit row, so isEmpty() says
   * "not empty" on a brand-new device and a login would warn him about data he does not
   * have. This is the narrower question the login flow needs to ask.
   */
  /**
   * Settings edited on this device before it ever linked. Such a device is
   * NOT pristine and NOT empty for linking purposes: treating it as a fresh
   * device let its settings queue behind the first pull (kept local, cursor
   * past the owner's row) and then push over the workspace settings.
   */
  async function hasEditedSettingsInTx(tx) {
    const rows = await tx.getAll('settings');
    return rows.some((row) => row && !row.deletedAt
      && !(Number(row.rev || 0) === 0 && row.updatedAt === DEFAULT_STAMP
        && row.createdBy === 'system-default'));
  }

  async function hasEditedSettings() {
    return db.tx(['settings'], 'readonly', (tx) => hasEditedSettingsInTx(tx));
  }

  async function isPristineDefaultsInTx(tx) {
    if (await hasEditedSettingsInTx(tx)) return false;
    for (const storeName of BUSINESS_STORES) {
      const rows = (await tx.getAll(storeName)).filter((row) => !row.deletedAt);
      if (storeName !== 'accounts') {
        if (rows.length) return false;
        continue;
      }
      if (rows.length > DEFAULT_ACCOUNTS.length) return false;
      const pristine = rows.every((row) => DEFAULT_ACCOUNTS.some((account) => account.name === row.name
        && account.kind === row.kind
        && account.scope === row.scope
        && account.division === row.division)
        && Number(row.openingBalance || 0) === 0
        && Number(row.rev || 1) === 1);
      if (!pristine) return false;
    }
    return true;
  }

  async function isPristineDefaults() {
    return db.tx([...SYNCED_STORES], 'readonly', (tx) => isPristineDefaultsInTx(tx));
  }

  async function isEmptyInTx(tx) {
    for (const storeName of BUSINESS_STORES) {
      const rows = await tx.getAll(storeName);
      if (rows.some((row) => !row.deletedAt)) return false;
    }
    return true;
  }

  /**
   * The additional-device landing decision, re-checked INSIDE the commit
   * transaction: the empty/pristine reading that chose the landing was
   * taken before the session commit, and another tab writing in between
   * must turn this into the not-empty decision instead of pulling over
   * (or clearing) its book. Throwing aborts the commit untouched.
   */
  async function assertLoginLandingInTx(tx, landing) {
    const edited = await hasEditedSettingsInTx(tx);
    const ok = landing === 'pristine'
      ? await isPristineDefaultsInTx(tx)
      : landing === 'empty'
        ? !edited && await isEmptyInTx(tx)
        : true;
    if (!ok) throw new StoreError('sync.loginBookChanged');
  }

  /**
   * Drops the seeded default accounts together with the queue rows and audit rows that
   * seedDefaults() wrote for them, so a first pull can land the server's own accounts
   * without this device pushing two it invented. Only ever called when isPristineDefaults()
   * says nothing else exists on this device.
   */
  /**
   * The same drop, inside a caller's transaction: the login decision
   * clears the pristine defaults and commits the session in ONE
   * transaction, so a reload between the two cannot strand the device
   * cleared-but-unlinked. Reads happen inside the transaction too.
   */
  async function clearPristineDefaultsInTx(tx) {
    // Re-prove pristine inside the transaction before deleting anything:
    // a real account another tab added after the landing reading must
    // never be cleared as if it were a seeded default.
    await assertLoginLandingInTx(tx, 'pristine');
    const accounts = await tx.getAll('accounts');
    const accountIds = new Set(accounts.map((row) => row.id));
    const audit = (await tx.getAll('auditLog'))
      .filter((row) => row.entity === 'accounts' && accountIds.has(row.entityId));
    const auditIds = new Set(audit.map((row) => row.id));
    const queue = (await tx.getAll('outbox'))
      .filter((row) => (row.store === 'accounts' && accountIds.has(row.recordId))
        || (row.store === 'auditLog' && auditIds.has(row.recordId)));
    for (const id of accountIds) await tx.remove('accounts', id);
    for (const id of auditIds) await tx.remove('auditLog', id);
    for (const row of queue) await tx.remove('outbox', row.id);
    return { accounts: accountIds.size, auditRows: auditIds.size, queueRows: queue.length };
  }

  async function clearPristineDefaults() {
    const result = await db.tx([...SYNCED_STORES, 'outbox'], 'readwrite',
      (tx) => clearPristineDefaultsInTx(tx));
    invalidate();
    return result;
  }

  /** Validate a virgin device and, on success, commit its pairing session and discard
   * only the outbox/audit records for the automatically seeded accounts. No network
   * requests run in this transaction. Re-check after the network operation, so a
   * concurrent tab cannot have its data deleted or merged into the linked workspace. */
  async function preparePairing(session, base) {
    const result = await db.tx([...SYNCED_STORES, 'outbox', 'recordSync', 'meta'], session ? 'readwrite' : 'readonly', async (tx) => {
      if ((await tx.get('meta', 'syncSession'))?.value?.workspaceId
        || (await tx.get('meta', 'hasSyncedBefore'))?.value
        || (await tx.get('meta', 'syncCursor'))?.value
        || await tx.count('recordSync')) return false;
      for (const name of BUSINESS_STORES) {
        if (name !== 'accounts' && await tx.count(name)) return false;
      }
      const settings = await tx.getAll('settings');
      if (settings.some((row) => !['public', 'private'].includes(row.id) || row.rev !== 0
        || row.createdBy !== 'system-default' || row.updatedBy !== 'system-default' || row.deletedAt)) return false;
      const accounts = await tx.getAll('accounts');
      const templates = new Set();
      const ids = new Set();
      for (const row of accounts) {
        const template = DEFAULT_ACCOUNTS.find((entry) => Object.entries(entry).every(([key, value]) => row[key] === value));
        if (!template || templates.has(template) || row.rev !== 1 || row.deletedAt !== null
          || row.createdAt !== row.updatedAt || row.deviceId !== deviceId
          || row.createdBy !== userId || row.updatedBy !== userId
          || Object.keys(row).length !== Object.keys(template).length + 8) return false;
        templates.add(template);
        ids.add(row.id);
      }
      const audit = await tx.getAll('auditLog');
      const auditIds = new Set();
      const audited = new Set();
      for (const row of audit) {
        if (row.action !== 'create' || row.entity !== 'accounts' || !ids.has(row.entityId)
          || audited.has(row.entityId) || row.rev !== 1 || row.deletedAt || row.deviceId !== deviceId
          || row.userId !== userId) return false;
        auditIds.add(row.id);
        audited.add(row.entityId);
      }
      if (audited.size !== accounts.length) return false;
      const queue = await tx.getAll('outbox');
      if (queue.length !== accounts.length + audit.length || queue.some((row) => row.op !== 'put' || row.rev !== 1
        || row.rejected || !(row.store === 'accounts' && ids.has(row.recordId)
          || row.store === 'auditLog' && auditIds.has(row.recordId)))) return false;
      if (session) {
        const done = tx.transaction;
        try {
          for (const row of accounts) await tx.remove('accounts', row.id);
          for (const row of audit) await tx.remove('auditLog', row.id);
          for (const row of queue) await tx.remove('outbox', row.id);
          await tx.put('meta', { key: 'apiBase', value: base });
          await tx.put('meta', { key: 'deviceCode', value: session.deviceCode });
          await tx.put('meta', { key: 'deviceId', value: session.deviceId });
          await tx.put('meta', { key: 'syncSession', value: session });
          await tx.put('meta', { key: 'linkedByCode', value: true });
        } catch (error) {
          try { done.abort(); } catch { /* transaction already aborted by IndexedDB */ }
          // Let db.tx await the aborted transaction and report the error.
          return false;
        }
      }
      return true;
    });
    if (result && session) invalidate();
    return result;
  }

  /** True when no business record exists (settings and audit rows do not count). */
  async function isEmpty() {
    return db.tx([...SYNCED_STORES], 'readonly', (tx) => isEmptyInTx(tx));
  }

  async function counts() {
    const out = {};
    for (const storeName of SYNCED_STORES) {
      out[storeName] = (await db.getAll(storeName)).filter((row) => !row.deletedAt).length;
    }
    return out;
  }

  /**
   * Per-party distribution, atomically and staleness-proof — the same
   * contract as the bulk distribution: inside ONE transaction the plan is
   * recomputed from the reads it will write against, and if it is not the
   * plan the user was shown (a voucher edited, an invoice settled by sync
   * while the password sheet was open), nothing is written at all. Every
   * voucher, its outbox row and its audit row land together or not at all;
   * the old loop of separate updates could leave half a distribution behind.
   */
  async function applyPartyAllocation({ partyId, role, plan, asOf, chequeBalanceAt, summary }) {
    await assertWritable();
    if (!plan || !(plan.rows || []).length) return 0;
    const previewPrint = planFingerprint(plan);
    let applied = 0;
    await db.tx(['documents', 'payments', 'openingBalances', 'items', 'settings', 'outbox', 'auditLog'], 'readwrite', async (tx) => {
      const [documents, payments, openingBalances, items, settingsPrivate] = await Promise.all([
        tx.getAll('documents'),
        tx.getAll('payments'),
        tx.getAll('openingBalances'),
        tx.getAll('items'),
        tx.get('settings', 'private'),
      ]);
      const alive = (rows) => (rows || []).filter((row) => !row.deletedAt);
      const live = planAllocationRepair({
        partyId,
        role,
        documents: alive(documents),
        payments: alive(payments),
        openingBalances: alive(openingBalances),
        items: alive(items),
        asOf,
      }, { chequeBalanceAt: chequeBalanceAt
        || (settingsPrivate && settingsPrivate.chequeBalanceAt) || 'receipt' });
      if (!live.rows.length || planFingerprint(live) !== previewPrint) {
        throw new StoreError('parties.distributeStale');
      }
      const byId = new Map(payments.map((payment) => [payment.id, payment]));
      for (const row of live.rows) {
        const existing = byId.get(row.paymentId);
        if (!existing || existing.deletedAt) throw new StoreError('parties.distributeStale');
        if (isSettledCheque(existing)) throw new StoreError('validation.chequeLocked');
        // H4: existing split rows and the new spread merge into one row
        // per invoice; duplicates used to break the voucher editor.
        const allocations = canonicalAllocations([...(row.existing || []),
          ...row.allocations.map((allocation) => ({
            documentId: allocation.documentId, amount: allocation.amount,
          }))]);
        const pointed = allocations.reduce((sum, entry) => sum + Math.max(0, Math.trunc(entry.amount || 0)), 0);
        // Pointed may reach amount + settlement discount: the discount
        // settles debt like the cash (see planAllocationRepair).
        if (pointed > Math.trunc(existing.amount || 0) + Math.trunc(existing.discount || 0)) throw new StoreError('parties.distributeStale');
        const merged = stampUpdate(existing, { allocations });
        assertServerShape('payments', merged);
        byId.set(merged.id, merged);
        await tx.put('payments', merged);
        await putOutbox(tx, outboxRow('payments', merged, 'put'));
        await auditInside(tx, {
          action: 'update',
          entity: 'payments',
          entityId: merged.id,
          division: merged.division || merged.scope || null,
          summary: summary || 'parties.distributeSummary',
          before: existing,
        });
        applied += row.applied;
      }
    });
    invalidate();
    notifySaved();
    return applied;
  }

  async function documentTotals(document) {
    return computeDocumentTotals(document);
  }

  return {
    db,
    deviceId,
    userId,
    now,
    invalidate,
    ensureMeta,
    getMeta,
    setMeta,
    settings,
    saveSettings,
    seedDefaults,
    list,
    get,
    create,
    createMany,
    update,
    remove,
    licenseLocked,
    setLicenseLocked,
    setLicenseLockedIfLinked,
    assertWritable,
    createDocument,
    updateDocument,
    deleteDocument,
    checkConflictRestore,
    restoreConflictVersion,
    deletePayment,
    deleteExpense,
    loadDataset,
    derived,
    computeDerived,
    refreshDerivedStores,
    derivedFingerprint,
    pendingChangeCount,
    counts,
    isEmpty,
    isPristineDefaults,
    hasEditedSettings,
    preparePairing,
    clearPristineDefaults,
    clearPristineDefaultsInTx,
    assertLoginLandingInTx,
    documentTotals,
    applyPartyAllocation,
    auditInside,
    notifySaved,
    outboxRow,
    putOutbox,
    stampCreate,
    stampUpdate,
    newId,
    nextNumberInTx,
    SHARED,
  };
}
