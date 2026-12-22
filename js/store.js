// The business store: every write goes through here so that base fields, the outbox,
// the audit trail and document numbering are always consistent.

import { SYNCED_STORES, SCHEMA_VERSION } from './db.js';
import { normalizeArabic } from './domain/search.js';
import { computeDocumentTotals } from './domain/ledger.js';
import { computePartyBalances, computeAccountBalances } from './domain/ledger.js';
import { replayStock, stockShortages, negativeStockAfter, STOCK_OUT_TYPES } from './domain/stock.js';
import { DOCUMENT_TYPE_CODE, DIVISION_IDS, DIVISIONS, SHARED } from './config/divisions.js';
import { makeAuditRow } from './audit.js';
import { unitsForItem } from './domain/qty.js';
import { CHEQUE_STATUSES, PAYMENT_METHODS } from './domain/cheques.js';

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
  payments(data) {
    if (!Number.isInteger(data.amount) || data.amount <= 0) throw new StoreError('validation.amountRequired');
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
  if (input.paidNow && Number.isInteger(input.paidNow) && lines.length) {
    const totals = computeDocumentTotals(input);
    // Warning only: paying more than the invoice can be a genuine advance, and
    // aging now carries the excess as party credit instead of losing it.
    if (input.paidNow > totals.total) push(warnings, 'validation.paidNowExceedsTotal', 'paidNow');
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
  function notifySaved() {
    if (typeof document === 'undefined' || typeof CustomEvent !== 'function') return;
    document.dispatchEvent(new CustomEvent('pt:saved'));
  }

  // 3.3.19: editor-only fields (keys starting with «_», e.g. the conversion
  // hint's DOM node _hintNode added in 3.3.18) must never reach IndexedDB:
  // a DOM node is not structured-cloneable, so the put threw DataCloneError
  // and every feed document in طن/كيلو silently failed to save.
  function sanitizeDocumentLines(lines) {
    if (!Array.isArray(lines)) return lines;
    return lines.map((line) => {
      if (!line || typeof line !== 'object') return line;
      const clean = {};
      for (const [key, value] of Object.entries(line)) {
        if (!key.startsWith('_')) clean[key] = value;
      }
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
      division,
      summary,
      before,
    });
    await tx.put('auditLog', row);
    // The audit trail is append-only and must reach the other devices too, so its row
    // is queued in the SAME transaction as the business write it describes.
    await tx.put('outbox', outboxRow('auditLog', row, 'put'));
    return row;
  }

  async function list(storeName, options = {}) {
    const rows = await db.getAll(storeName);
    const filtered = options.includeDeleted ? rows : rows.filter((row) => !row.deletedAt);
    if (options.division) return filtered.filter((row) => row.division === options.division);
    return filtered;
  }

  async function get(storeName, id) {
    // a route without an id must land on a not-found state, not on an IndexedDB error
    if (id === undefined || id === null || id === '') return null;
    const row = await db.get(storeName, id);
    if (!row || row.deletedAt) return null;
    return row;
  }


  /**
   * The licence lock. The state is the owner's, kept on the server and cached here; while it
   * is on, nothing may be created, changed or deleted on this device. Reading is untouched.
   */
  let licenseLockedCache = null;
  async function licenseLocked() {
    if (licenseLockedCache === null) licenseLockedCache = Boolean(await getMeta('licenseLocked', false));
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
    if (storeName === 'items' && data && typeof data.name === 'string') {
      return { ...data, name: data.name.replace(/\s+/g, ' ').trim() };
    }
    return data;
  }

  async function create(storeName, data) {
    await assertWritable();
    data = cleanRecordName(storeName, data);
    const validator = STORE_VALIDATORS[storeName];
    if (validator) validator(data);
    const record = stampCreate(data);
    const txStores = storeName === 'documents'
      ? [storeName, 'outbox', 'auditLog', 'items']
      : [storeName, 'outbox', 'auditLog'];
    await db.tx(txStores, 'readwrite', async (tx) => {
      if (storeName === 'documents') {
        await assertStockInsideTx(tx, record, null);
        await assertNoDuplicateItemLinesInsideTx(tx, record);
      }
      await tx.put(storeName, record);
      await tx.put('outbox', outboxRow(storeName, record, 'put'));
      await auditInside(tx, {
        action: 'create',
        entity: storeName,
        entityId: record.id,
        division: record.division || record.scope || null,
        summary: `${storeName}: ${record.name || record.number || record.id}`,
      });
    });
    invalidate();
    notifySaved();
    return record;
  }

  async function update(storeName, id, patch, options = {}) {
    await assertWritable();
    patch = cleanRecordName(storeName, patch);
    const existing = await get(storeName, id);
    if (!existing) throw new StoreError('validation.recordNotFound');
    const merged = stampUpdate(existing, patch);
    const validator = STORE_VALIDATORS[storeName];
    if (validator) validator(merged);
    const txStores = storeName === 'documents'
      ? [storeName, 'outbox', 'auditLog', 'items']
      : [storeName, 'outbox', 'auditLog'];
    await db.tx(txStores, 'readwrite', async (tx) => {
      if (storeName === 'documents') {
        await assertStockInsideTx(tx, merged, existing);
        await assertNoDuplicateItemLinesInsideTx(tx, merged);
        await assertTimelineInsideTx(tx, merged, existing, options.allowNegativeStockTimeline === true);
      }
      await tx.put(storeName, merged);
      await tx.put('outbox', outboxRow(storeName, merged, 'put', {
        stockTimelineOverride: options.allowNegativeStockTimeline === true,
      }));
      await auditInside(tx, {
        action: 'update',
        entity: storeName,
        entityId: merged.id,
        division: merged.division || merged.scope || null,
        summary: options.summary || `${storeName}: ${merged.name || merged.number || merged.id}`,
        before: existing,
      });
    });
    invalidate();
    notifySaved();
    return merged;
  }

  async function remove(storeName, id, options = {}) {
    await assertWritable();
    const existing = await get(storeName, id);
    if (!existing) throw new StoreError('validation.recordNotFound');
    // A party or item with movements cannot be deleted: its documents would be
    // left pointing at «غير معروف» while still moving balances and stock. This
    // is checked before the typed confirmation so the refusal is never a
    // surprise after typing.
    if (storeName === 'parties' || storeName === 'items') {
      const documents = await list('documents');
      const payments = storeName === 'parties' ? await list('payments') : [];
      const used = storeName === 'parties'
        ? documents.some((document) => document.partyId === id)
          || payments.some((payment) => payment.partyId === id)
        : documents.some((document) => (document.lines || []).some((line) => line.itemId === id));
      if (used) throw new StoreError('validation.deleteHasMovements');
    }
    // Deleting is confirmed by the fixed edit/delete password (3.3.11):
    // typing the full name failed on hamza/taa/double-space details.
    if (options.confirmText !== undefined && !isEditDeletePassword(options.confirmText)) {
      throw new StoreError('validation.passwordMismatch');
    }
    const tombstone = stampUpdate(existing, { deletedAt: now() });
    const removeStores = storeName === 'documents'
      ? [storeName, 'outbox', 'auditLog', 'items'] : [storeName, 'outbox', 'auditLog'];
    await db.tx(removeStores, 'readwrite', async (tx) => {
      if (storeName === 'documents') {
        await assertTimelineInsideTx(tx, null, existing, options.allowNegativeStockTimeline === true);
      }
      await tx.put(storeName, tombstone);
      await tx.put('outbox', outboxRow(storeName, tombstone, 'delete', {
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
    notifySaved();
    return tombstone;
  }

  async function nextNumberInTx(tx, division, type) {
    const prefix = DIVISIONS[division] ? DIVISIONS[division].prefix : 'XX';
    const code = DOCUMENT_TYPE_CODE[type];
    const metaKey = `seq:${division}:${type}`;
    const row = await tx.get('meta', metaKey);
    const next = (row && Number(row.value) ? Number(row.value) : 0) + 1;
    await tx.put('meta', { key: metaKey, value: next });
    return `${prefix}-${code}-${localDeviceCode}-${String(next).padStart(4, '0')}`;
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
    const validation = validateDocument(payload, context);
    if (!validation.ok) throw new StoreError('validation.documentInvalid', validation);
    const record = await db.tx(['documents', 'outbox', 'auditLog', 'meta', 'items'], 'readwrite', async (tx) => {
      await assertStockInsideTx(tx, payload, null);
      await assertNoDuplicateItemLinesInsideTx(tx, payload);
      const number = await nextNumberInTx(tx, payload.division, payload.type);
      const created = stampCreate({
        ...payload,
        number,
        status: 'posted',
        lines: payload.lines.map((line, index) => ({ ...line, index })),
      });
      await tx.put('documents', created);
      await tx.put('outbox', outboxRow('documents', created, 'put'));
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
    notifySaved();
    return { record, warnings: validation.warnings };
  }

  async function updateDocument(id, patch, options = {}) {
    await assertWritable();
    const existing = await get('documents', id);
    if (!existing) throw new StoreError('validation.recordNotFound');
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
    const current = await settings();
    const validation = validateDocument(merged, {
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
    const record = await db.tx(['documents', 'outbox', 'auditLog', 'items'], 'readwrite', async (tx) => {
      await assertStockInsideTx(tx, merged, existing);
      await assertNoDuplicateItemLinesInsideTx(tx, merged);
      await assertTimelineInsideTx(tx, merged, existing, options.allowNegativeStockTimeline === true);
      const updated = stampUpdate(existing, clean);
      await tx.put('documents', updated);
      await tx.put('outbox', outboxRow('documents', updated, 'put', {
        stockTimelineOverride: options.allowNegativeStockTimeline === true,
      }));
      await auditInside(tx, {
        action: 'update',
        entity: 'documents',
        entityId: updated.id,
        division: updated.division,
        summary: `${updated.type} ${updated.number}`,
        before: existing,
      });
      return updated;
    });
    invalidate();
    notifySaved();
    return { record, warnings: validation.warnings };
  }

  async function deleteDocument(id, confirmPassword, options = {}) {
    await assertWritable();
    const existing = await get('documents', id);
    if (!existing) throw new StoreError('validation.recordNotFound');
    if (!isEditDeletePassword(confirmPassword)) throw new StoreError('validation.passwordMismatch');
    const tombstone = stampUpdate(existing, { deletedAt: now() });
    await db.tx(['documents', 'outbox', 'auditLog', 'items'], 'readwrite', async (tx) => {
      await assertTimelineInsideTx(tx, null, existing, options.allowNegativeStockTimeline === true);
      await tx.put('documents', tombstone);
      await tx.put('outbox', outboxRow('documents', tombstone, 'delete', {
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
  async function restoreConflictVersion(storeName, recordId, body) {
    await assertWritable();
    if (!body || typeof body !== 'object') throw new StoreError('validation.recordNotFound');
    const txStores = storeName === 'documents'
      ? [storeName, 'outbox', 'auditLog', 'items']
      : [storeName, 'outbox', 'auditLog'];
    const record = await db.tx(txStores, 'readwrite', async (tx) => {
      const existing = await tx.get(storeName, recordId);
      const timestamp = now();
      const restored = {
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
      if (storeName === 'documents') {
        await assertStockInsideTx(tx, restored, existing && !existing.deletedAt ? existing : null);
        await assertNoDuplicateItemLinesInsideTx(tx, restored);
      }
      await tx.put(storeName, restored);
      // `restore` tells the Worker this is a deliberate resurrection: a plain edit cannot
      // bring a deleted record back, only this path can.
      await tx.put('outbox', { ...outboxRow(storeName, restored, 'put'), restore: true });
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
  async function tombstoneByPassword(storeName, id, confirmPassword, summaryOf) {
    const existing = await db.get(storeName, id);
    if (!existing) throw new StoreError('validation.recordNotFound');
    if (!isEditDeletePassword(confirmPassword)) throw new StoreError('validation.passwordMismatch');
    // A party or item with movements cannot be deleted: its documents would be
    // left pointing at «غير معروف» while still moving balances and stock.
    if (storeName === 'parties' || storeName === 'items') {
      const documents = await list('documents');
      const payments = storeName === 'parties' ? await list('payments') : [];
      const used = storeName === 'parties'
        ? documents.some((document) => document.partyId === id)
          || payments.some((payment) => payment.partyId === id)
        : documents.some((document) => (document.lines || []).some((line) => line.itemId === id));
      if (used) throw new StoreError('validation.deleteHasMovements');
    }
    const tombstone = stampUpdate(existing, { deletedAt: now() });
    await db.tx([storeName, 'outbox', 'auditLog'], 'readwrite', async (tx) => {
      await tx.put(storeName, tombstone);
      await tx.put('outbox', outboxRow(storeName, tombstone, 'delete'));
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

  async function deletePayment(id, confirmPassword) {
    await assertWritable();
    return tombstoneByPassword('payments', id, confirmPassword, (row) => `payment ${row.direction || ''} ${row.amount}`.trim());
  }

  async function deleteExpense(id, confirmPassword) {
    await assertWritable();
    return tombstoneByPassword('expenses', id, confirmPassword, (row) => `expense ${row.category || ''} ${row.amount}`.trim());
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
    const publicRow = await db.get('settings', 'public');
    const privateRow = await db.get('settings', 'private');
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

  async function saveSettings(part, patch) {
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
    const existing = await db.get('settings', part);
    const base = existing || stampCreate({ ...DEFAULT_SETTINGS[part], id: part });
    const merged = existing
      ? stampUpdate(existing, { ...patch })
      : { ...base, ...patch };
    await db.tx(['settings', 'outbox', 'auditLog'], 'readwrite', async (tx) => {
      await tx.put('settings', merged);
      await tx.put('outbox', outboxRow('settings', merged, 'put'));
      await auditInside(tx, {
        action: 'settings',
        entity: 'settings',
        entityId: part,
        division: null,
        summary: `settings:${part}`,
        before: existing,
      });
    });
    invalidate();
    notifySaved();
    return merged;
  }

  async function loadDataset() {
    if (cache) return cache;
    const snapshot = await db.readSnapshot(SYNCED_STORES);
    const dataset = {};
    for (const storeName of SYNCED_STORES) {
      dataset[storeName] = (snapshot[storeName] || []).filter((row) => !row.deletedAt);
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

  /** Rebuilds the local-only derived stores (cache only, never synced, never backed up). */
  async function refreshDerivedStores() {
    const dataset = await loadDataset();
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
  async function isPristineDefaults() {
    for (const storeName of BUSINESS_STORES) {
      const rows = (await db.getAll(storeName)).filter((row) => !row.deletedAt);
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

  /**
   * Drops the seeded default accounts together with the queue rows and audit rows that
   * seedDefaults() wrote for them, so a first pull can land the server's own accounts
   * without this device pushing two it invented. Only ever called when isPristineDefaults()
   * says nothing else exists on this device.
   */
  async function clearPristineDefaults() {
    const accounts = await db.getAll('accounts');
    const accountIds = new Set(accounts.map((row) => row.id));
    const audit = (await db.getAll('auditLog'))
      .filter((row) => row.entity === 'accounts' && accountIds.has(row.entityId));
    const auditIds = new Set(audit.map((row) => row.id));
    const queue = (await db.getAll('outbox'))
      .filter((row) => (row.store === 'accounts' && accountIds.has(row.recordId))
        || (row.store === 'auditLog' && auditIds.has(row.recordId)));
    await db.tx([...SYNCED_STORES, 'outbox'], 'readwrite', async (tx) => {
      for (const id of accountIds) await tx.remove('accounts', id);
      for (const id of auditIds) await tx.remove('auditLog', id);
      for (const row of queue) await tx.remove('outbox', row.id);
    });
    invalidate();
    return { accounts: accountIds.size, auditRows: auditIds.size, queueRows: queue.length };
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
    for (const storeName of BUSINESS_STORES) {
      const rows = await db.getAll(storeName);
      if (rows.some((row) => !row.deletedAt)) return false;
    }
    return true;
  }

  async function counts() {
    const out = {};
    for (const storeName of SYNCED_STORES) {
      out[storeName] = (await db.getAll(storeName)).filter((row) => !row.deletedAt).length;
    }
    return out;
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
    update,
    remove,
    licenseLocked,
    setLicenseLocked,
    assertWritable,
    createDocument,
    updateDocument,
    deleteDocument,
    restoreConflictVersion,
    deletePayment,
    deleteExpense,
    loadDataset,
    derived,
    computeDerived,
    refreshDerivedStores,
    pendingChangeCount,
    counts,
    isEmpty,
    isPristineDefaults,
    preparePairing,
    clearPristineDefaults,
    documentTotals,
    auditInside,
    notifySaved,
    outboxRow,
    stampCreate,
    stampUpdate,
    newId,
    nextNumberInTx,
    SHARED,
  };
}
