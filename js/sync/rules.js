// Store rules: the ONE definition of what the server accepts, which scope each store
// lives in, and which fields can never change after creation.
//
// The block between RULES-DATA BEGIN and RULES-DATA END is copied verbatim into
// backend/worker.js (which has no imports and cannot load this module). The block
// between RULES-CODE BEGIN and RULES-CODE END is copied there too, so the client and
// the server reject exactly the same bodies. tests/sync.rules.test.mjs fails the build
// when the two copies drift apart.
//
// Scope kinds:
//   division  the row belongs to one division (row[scopeField], default 'division');
//             the value 'shared' or an empty value means every member may see it.
//   shared    workspace-wide configuration (accounts, transfers, allocation policies).
//   owner     owner-only (settings 'private').
//   public    every signed-in member of the workspace (settings 'public').
//   by-record settings: the scope depends on the record id.

// ===== RULES-DATA BEGIN =====
export const SYNC_LIMITS = {
  // M3 protocol guard. The client sends PROTOCOL_VERSION on pull/push; the server
  // returns minClientProtocol from /health and /me. A client below the minimum pauses
  // sync (reads and local work continue) and shows 'يلزم تحديث التطبيق'.
  // Bump minClientProtocol whenever a synced record changes shape in a way an old
  // client could damage by writing. Protocol 4 (3.3.6): an item's alt-unit factor may
  // be fractional (20.5 sacks per ton) and the server refuses sales beyond the stock
  // on hand; an older client truncates the factor and would oversell, so it must
  // update before it syncs again. Protocol 5 (3.3.26): items carry
  // defaultCostHistory, and the conversion-lock / discount-notice guards assume
  // a client that surfaces pull rejections and dates default-cost changes; a
  // 3.3.22 device would silently diverge on a locked conversion and rewrite
  // past profit by editing the default cost, so it must update (close/open
  // twice) before it syncs again. Local work continues while sync is paused.
  minClientProtocol: 5,
  protocolVersion: 5,
  maxChangesPerPush: 200,
  maxPushBytes: 1048576,
  // CPU-safe page caps (free-tier 10ms): the client follows hasMore/nextSeq,
  // so a smaller page only costs one more request, never correctness.
  maxPullLimit: 200,
  defaultPullLimit: 100,
  clockSkewMs: 300000,
  tokenTtlSeconds: 86400,
  pinMinLength: 6,
  pinMaxLength: 128,
  // Workers rejects PBKDF2 above 100000 iterations (NotSupportedError). Never raise it
  // without checking the runtime again; never lower it without saying so.
  pinIterations: 100000,
  maxStringLength: 4000,
  maxTextLength: 40000,
  maxLinesPerDocument: 300,
  maxMoney: 1000000000000,
  maxDevicesPerWorkspace: 26 * 27,
};

export const DIVISION_VALUES = ['chicks', 'feed', 'meds', 'shared'];

export const DOCUMENT_TYPE_VALUES = ['sale', 'purchase', 'saleReturn', 'purchaseReturn', 'compensation', 'purchaseCredit'];

export const BASE_FIELDS = {
  id: 'id',
  createdAt: 'timestamp',
  updatedAt: 'timestamp',
  createdBy: 'string|null',
  updatedBy: 'string|null',
  deviceId: 'string|null',
  deletedAt: 'timestamp|null',
  rev: 'int',
};

// Immutable on every store: the identity of a document, and who created it when.
export const IMMUTABLE_FIELDS = ['division', 'type', 'number', 'createdAt', 'createdBy'];

// Identity never changes, with one exception: the two settings rows are one per workspace
// ('public' and 'private'), so their creation stamp and author identify nothing — the id does.
// A restore that brings the file's own createdAt/createdBy must not be refused as a change of
// identity. division, type and number stay locked on every row without exception.
export const IMMUTABLE_EXEMPT = { settings: { ids: ['public', 'private'], fields: ['createdAt', 'createdBy'] } };

export const STORE_RULES = {
  parties: {
    scope: 'division',
    fields: {
      division: 'division',
      name: 'string',
      nameNormalized: 'string',
      phone: 'string',
      address: 'string',
      notes: 'text',
      creditLimit: 'moneyNonNeg|null',
      creditDays: 'int|null',
      isCustomer: 'bool',
      isSupplier: 'bool',
      linkGroupId: 'id|null',
    },
    required: ['division', 'name'],
  },
  openingBalances: {
    scope: 'division',
    fields: {
      division: 'division',
      partyId: 'id',
      role: 'role',
      amount: 'money',
      date: 'date|null',
    },
    required: ['partyId', 'role'],
  },
  items: {
    scope: 'division',
    fields: {
      division: 'division',
      name: 'string',
      nameNormalized: 'string',
      baseUnit: 'string',
      altUnits: 'altUnits',
      defaultSalePrice: 'moneyNonNeg|null',
      defaultCost: 'moneyNonNeg|null',
      defaultCostHistory: 'costHistory',
      minStock: 'int|null',
      tracksStock: 'bool',
      active: 'bool',
      attrs: 'attrs',
    },
    required: ['division', 'name', 'baseUnit'],
  },
  documents: {
    scope: 'division',
    fields: {
      division: 'division',
      type: 'docType',
      number: 'string',
      date: 'date',
      dueDate: 'date|null',
      partyId: 'id',
      lines: 'lines',
      invoiceDiscount: 'invoiceDiscount',
      paidNow: 'moneyNonNeg|null',
      paidAccountId: 'id|null',
      paidMethod: 'string|null',
      notes: 'text',
      sourceDocumentId: 'id|null',
      status: 'string',
    },
    required: ['division', 'type', 'number', 'date'],
    // Extracted into real columns so the database itself refuses a duplicate number.
    extract: { type: 'type', number: 'number' },
    unique: ['division', 'type', 'number'],
  },
  payments: {
    scope: 'division',
    fields: {
      division: 'division',
      partyId: 'id',
      role: 'role',
      direction: 'direction',
      amount: 'moneyPos',
      discount: 'moneyNonNeg|null',
      // A cheque has no account until it is cleared, so accountId is optional for it.
      accountId: 'id|null',
      method: 'string',
      cheque: 'cheque|null',
      date: 'date',
      note: 'text',
      allocations: 'allocations',
    },
    required: ['partyId', 'direction', 'amount', 'date'],
  },
  accounts: {
    scope: 'division',
    fields: {
      division: 'division',
      scope: 'string',
      name: 'string',
      kind: 'accountKind',
      openingBalance: 'money',
      active: 'bool',
    },
    required: ['name', 'kind'],
  },
  transfers: {
    scope: 'shared',
    fields: {
      fromAccountId: 'id',
      toAccountId: 'id',
      amount: 'moneyNonNeg',
      date: 'date',
      note: 'text',
    },
    required: ['fromAccountId', 'toAccountId', 'amount', 'date'],
  },
  expenses: {
    scope: 'division',
    scopeField: 'scope',
    fields: {
      scope: 'scopeValue',
      category: 'string',
      amount: 'moneyNonNeg',
      date: 'date',
      accountId: 'id',
      note: 'text',
      recurringTemplateId: 'id|null',
    },
    required: ['scope', 'amount', 'date', 'accountId'],
  },
  recurringExpenseTemplates: {
    scope: 'division',
    scopeField: 'scope',
    fields: {
      scope: 'scopeValue',
      category: 'string',
      amount: 'moneyNonNeg',
      dayOfMonth: 'dayOfMonth',
      accountId: 'id',
      active: 'bool',
    },
    required: ['scope', 'amount', 'accountId'],
  },
  allocationPolicies: {
    scope: 'shared',
    fields: {
      scope: 'string',
      method: 'allocationMethod',
      basisPoints: 'basisPoints',
      effectiveFrom: 'date',
    },
    required: ['scope', 'method', 'effectiveFrom'],
  },
  auditLog: {
    scope: 'division',
    fields: {
      at: 'timestamp',
      userId: 'string',
      deviceId: 'string',
      action: 'string',
      entity: 'string',
      entityId: 'string',
      division: 'division|null',
      summary: 'text',
      before: 'json',
    },
    required: ['at', 'action', 'entity', 'entityId'],
  },
  settings: {
    scope: 'by-record',
    scopes: { public: 'public', private: 'owner' },
    fields: {
      businessName: 'string',
      activity: 'string',
      // The home screen's own identity: the client's name and line instead of «نمو» and its
      // tagline. Both are optional and empty means the app's own.
      homeName: 'string',
      homeTagline: 'string',
      logoDataUrl: 'text',
      phone: 'string',
      phones: 'json',
      whatsapp: 'string',
      address: 'string',
      commercialRegister: 'string',
      taxNumber: 'string',
      email: 'string',
      footerNote: 'text',
      invoiceTerms: 'text',
      showInvoiceBalances: 'bool',
      signatureReceiver: 'string',
      signatureAccountant: 'string',
      // Accepted but never written by this build: an older device's settings body still
      // carries it, and rejecting a whole settings row over one dead field is worse than
      // storing it. It stays here so both copies of this table stay identical.
      digits: 'string',
      theme: 'string',
      negativeStockAllowed: 'bool',
      chicksDefaultTracksStock: 'bool',
      nearExpiryThresholds: 'intArray',
      creditDaysCustomer: 'int|null',
      creditDaysSupplier: 'int|null',
      chequeBalanceAt: 'string',
      medsExpiryRequired: 'bool',
      categories: 'json',
      divisionNames: 'json',
      // Per-field edit stamps on both settings rows: pull delivers only
      // the latest settings row, so a field edited after a first winner
      // but before a second winner (which never touched it) can only be
      // judged against when THAT field last changed on the server. The
      // device-only fields below are never stamped.
      fieldUpdatedAt: 'fieldStamps',
    },
    // What lives on one device and must never leave it, not even inside a synced settings
    // row: the quick-unlock secret, and the id -> name map. userNames is a local display
    // cache for «أنشأها» on printed documents and for the audit report — the names come from
    // the server's own user list — so sending it only gets the whole row rejected.
    neverSync: ['quickUnlock', 'userNames'],
    // What must not be written into a backup file either: only the secret. The name map is
    // not a secret and belongs in his own backup, so it survives an export and a restore.
    neverBackup: ['quickUnlock'],
  },
};
// ===== RULES-DATA END =====

// ===== RULES-CODE BEGIN =====
const TYPE_CHECKS = {
  id: (value) => typeof value === 'string' && value.length > 0 && value.length <= 120 && /^[A-Za-z0-9_:.@-]+$/.test(value),
  string: (value) => typeof value === 'string' && value.length <= SYNC_LIMITS.maxStringLength,
  text: (value) => typeof value === 'string' && value.length <= SYNC_LIMITS.maxTextLength,
  date: (value) => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  },
  int: (value) => Number.isInteger(value) && Math.abs(value) <= SYNC_LIMITS.maxMoney,
  money: (value) => Number.isInteger(value) && Math.abs(value) <= SYNC_LIMITS.maxMoney,
  timestamp: (value) => typeof value === 'string' && value.length <= 40
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) && !Number.isNaN(Date.parse(value)),
  moneyPos: (value) => Number.isInteger(value) && value > 0 && value <= SYNC_LIMITS.maxMoney,
  moneyNonNeg: (value) => Number.isInteger(value) && value >= 0 && value <= SYNC_LIMITS.maxMoney,
  dayOfMonth: (value) => Number.isInteger(value) && value >= 1 && value <= 28,
  bool: (value) => typeof value === 'boolean',
  division: (value) => DIVISION_VALUES.indexOf(value) !== -1,
  role: (value) => value === 'customer' || value === 'supplier',
  direction: (value) => value === 'in' || value === 'out',
  accountKind: (value) => value === 'cash' || value === 'bank' || value === 'postal',
  scopeValue: (value) => value === 'shared' || value === 'chicks' || value === 'feed' || value === 'meds',
  docType: (value) => DOCUMENT_TYPE_VALUES.indexOf(value) !== -1,
  allocationMethod: (value) => ['fixedPercent', 'salesShare', 'equal', 'none'].indexOf(value) !== -1,
  intArray: (value) => Array.isArray(value) && value.length <= 20 && value.every((row) => Number.isInteger(row)),
  costHistory: (value) => Array.isArray(value) && value.length <= 200 && value.every((row) => isPlainObject(row)
    && typeof row.at === 'string' && row.at.length <= 40
    && Number.isInteger(row.value) && row.value >= 0 && row.value <= SYNC_LIMITS.maxMoney),
  altUnits: (value) => Array.isArray(value) && value.length <= 20 && value.every((row) => isPlainObject(row)
    && typeof row.name === 'string' && row.name.length <= 60
    && typeof row.factor === 'number' && Number.isFinite(row.factor) && row.factor > 0
    && row.factor <= 1000000),
  attrs: (value) => isPlainObject(value) && Object.keys(value).length <= 200
    && Object.keys(value).every((key) => {
      const item = value[key];
      return typeof item === 'string' ? item.length <= 4000 : typeof item === 'number' ? Number.isFinite(item) : typeof item === 'boolean';
    }),
  // Line quantities are always positive; the sign comes from the document type
  // (a return is a positive quantity coming back). A non-positive line in a crafted
  // push would mask an oversell in the aggregation or invent stock, so it is refused
  // as invalid-field:lines — the same rule the app's editor already enforces.
  lines: (value) => Array.isArray(value) && value.length <= SYNC_LIMITS.maxLinesPerDocument && value.every((row) => isPlainObject(row)
    && TYPE_CHECKS.id(row.itemId)
    && Number.isInteger(row.index)
    && Number.isInteger(row.qty3) && row.qty3 > 0
    && (row.unit === undefined || row.unit === null || (typeof row.unit === 'string' && row.unit.length <= 60))
    && Number.isInteger(row.unitPrice) && row.unitPrice >= 0
    && (row.discountType === undefined || row.discountType === 'amount' || row.discountType === 'percent')
    && (row.discountValue === undefined || row.discountValue === null || (Number.isInteger(row.discountValue) && row.discountValue >= 0))
    && (row.lotNo === undefined || row.lotNo === null || (typeof row.lotNo === 'string' && row.lotNo.length <= 120))
    && (row.expiry === undefined || row.expiry === null || row.expiry === '' || TYPE_CHECKS.date(row.expiry))
    && (row.sourceLineIndex === undefined || row.sourceLineIndex === null || Number.isInteger(row.sourceLineIndex))),
  allocations: (value) => Array.isArray(value) && value.length <= 300 && value.every((row) => isPlainObject(row)
    && TYPE_CHECKS.id(row.documentId) && Number.isInteger(row.amount) && row.amount > 0),
  cheque: (value) => isPlainObject(value)
    && (value.number === undefined || value.number === null || (typeof value.number === 'string' && value.number.length <= 60))
    && (value.bankName === undefined || value.bankName === null || (typeof value.bankName === 'string' && value.bankName.length <= 120))
    && TYPE_CHECKS.date(value.dueDate)
    && ['pending', 'cleared', 'bounced', 'cancelled'].indexOf(value.status) !== -1
    && (value.statusDate === undefined || value.statusDate === null || TYPE_CHECKS.date(value.statusDate))
    && (value.status !== 'cleared' || (TYPE_CHECKS.date(value.statusDate) && TYPE_CHECKS.id(value.clearedAccountId)))
    && (value.clearedAccountId === undefined || value.clearedAccountId === null || TYPE_CHECKS.id(value.clearedAccountId)),
  invoiceDiscount: (value) => isPlainObject(value)
    && (value.type === 'amount' || value.type === 'percent')
    && (value.value === null || value.value === undefined || (Number.isInteger(value.value) && value.value >= 0)),
  basisPoints: (value) => value === null || (isPlainObject(value)
    && Object.keys(value).every((key) => ['chicks', 'feed', 'meds'].indexOf(key) !== -1)
    && Object.keys(value).every((key) => Number.isInteger(value[key]))),
  json: (value) => value === null || isPlainObject(value) || Array.isArray(value),
  fieldStamps: (value) => isPlainObject(value) && Object.keys(value).length <= 40
    && Object.keys(value).every((key) => /^[A-Za-z][A-Za-z0-9]*$/.test(key)
      && TYPE_CHECKS.timestamp(value[key])),
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function checkType(type, value) {
  if (type.endsWith('|null')) {
    // The app writes '' for an optional date the user cleared (dueDate), so an empty
    // string counts as "no value" here exactly like null.
    if (value === null || value === '') return true;
    return checkType(type.slice(0, -5), value);
  }
  const check = TYPE_CHECKS[type];
  return check ? check(value) : false;
}

export function storeRule(store) {
  return Object.prototype.hasOwnProperty.call(STORE_RULES, store) ? STORE_RULES[store] : null;
}


/**
 * Historical bodies written by 3.3.5/3.3.6 (or restored from an old backup) can
 * carry shapes the tightened 3.3.7 checks would otherwise strand forever at the
 * first seed: date-only stamps, a null stock flag, a cheque cleared before the
 * account/date were recorded, zero allocations, a month-end template day, or a
 * negative optional default the old editor let through. Normalising those
 * shapes — identically on the client before push and on the Worker before
 * validation — lets a legitimate old book seed, while genuinely corrupt values
 * (negative prices, junk dates, unknown fields, a negative voucher) still fail
 * validateBody below. The normalised body is what gets stored and pulled back,
 * so the legacy shape heals instead of being re-rejected on every sync.
 */
const NUMERIC_ATTR_KEYS = ['packWeightKg', 'bagsPerTon', 'packSize'];
const TEXT_ATTR_KEYS = ['strain', 'stage', 'packUnit', 'activeIngredient', 'manufacturer'];

/** A number written as text (Western or Arabic-Indic digits) -> the number, else null. */
function legacyNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim()
    .replace(/[٠-٩]/g, (digit) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)))
    .replace(/٫/g, '.')
    .replace(/٬/g, '');
  if (!/^-?\d+(\.\d+)?$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Item attrs from an old book (the 23 Dec first-seed rejections): untouched
 * optional attrs written as null, numbers written as text, a number in a
 * text attr, a nested legacy value, or attrs itself not an object. Every
 * value is preserved — a nested value as its JSON text, a non-numeric value
 * in a numeric attr under a `legacy<Key>` key — so healing never loses data
 * and conversion maths only ever sees real numbers.
 */
function normalizeAttrs(attrs) {
  let source = attrs;
  if (Array.isArray(source)) {
    const pairs = source.filter((row) => Array.isArray(row) && typeof row[0] === 'string');
    source = pairs.length === source.length && source.length
      ? Object.fromEntries(pairs)
      : { legacy: JSON.stringify(source) };
  } else if (!isPlainObject(source)) {
    source = source === null || source === undefined ? {} : { legacy: String(source) };
  }
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === null || value === undefined) continue;
    if (NUMERIC_ATTR_KEYS.indexOf(key) !== -1) {
      if (value === '') continue;
      const parsed = legacyNumber(value);
      if (parsed !== null) { out[key] = parsed; continue; }
      out[`legacy${key.charAt(0).toUpperCase()}${key.slice(1)}`] = isPlainObject(value) || Array.isArray(value)
        ? JSON.stringify(value) : String(value);
      continue;
    }
    if (TEXT_ATTR_KEYS.indexOf(key) !== -1 && typeof value !== 'string') {
      out[key] = isPlainObject(value) || Array.isArray(value) ? JSON.stringify(value) : String(value);
      continue;
    }
    out[key] = isPlainObject(value) || Array.isArray(value) ? JSON.stringify(value) : value;
  }
  return out;
}

/** A legacy expiry in any written shape -> YYYY-MM-DD, or the value untouched. */
function normalizeExpiry(value) {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (/^\d{4}-\d{2}$/.test(text)) {
    const [year, month] = text.split('-').map(Number);
    if (month >= 1 && month <= 12) {
      return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    }
    return value;
  }
  const dmy = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmy) {
    const candidate = `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
    return TYPE_CHECKS.date(candidate) ? candidate : value;
  }
  const ymd = text.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
  if (ymd) {
    const candidate = `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`;
    return TYPE_CHECKS.date(candidate) ? candidate : value;
  }
  return value;
}

export function normalizeLegacyBody(store, body) {
  if (!isPlainObject(body)) return body;
  const out = { ...body };
  const stamp = (value) => (typeof value === 'string' && TYPE_CHECKS.date(value)
    ? `${value}T00:00:00.000Z` : value);
  for (const key of ['createdAt', 'updatedAt', 'deletedAt', 'at']) {
    if (key in out) out[key] = stamp(out[key]);
  }
  const nonNegOrNull = (key) => {
    if (Number.isInteger(out[key]) && out[key] < 0) out[key] = null;
  };
  if (store === 'parties') {
    nonNegOrNull('creditLimit');
    if (Number.isInteger(out.creditDays) && out.creditDays < 0) out.creditDays = null;
  }
  if (store === 'items') {
    // Absent/null historically meant "tracked" everywhere stock is replayed.
    if (out.tracksStock === null) out.tracksStock = true;
    if (out.active === null) out.active = true;
    nonNegOrNull('defaultSalePrice');
    nonNegOrNull('defaultCost');
    if (Number.isInteger(out.minStock) && out.minStock < 0) out.minStock = null;
    if ('attrs' in out) out.attrs = normalizeAttrs(out.attrs);
  }
  if (store === 'documents') {
    if (Number.isInteger(out.paidNow) && out.paidNow < 0) out.paidNow = 0;
    if (out.invoiceDiscount === null) out.invoiceDiscount = { type: 'amount', value: 0 };
    if (isPlainObject(out.invoiceDiscount)) {
      const discount = legacyNumber(out.invoiceDiscount.value);
      if (discount !== null) out.invoiceDiscount = { ...out.invoiceDiscount, value: Math.max(0, Math.round(discount)) };
      if (out.invoiceDiscount.type !== 'amount' && out.invoiceDiscount.type !== 'percent') {
        out.invoiceDiscount = { ...out.invoiceDiscount, type: 'amount' };
      }
    }
    if (Array.isArray(out.lines)) {
      // Legacy line shapes (the 3 invalid-field:lines of the first seed):
      // numbers written as text, fractional thousandths/piasters, a signed
      // quantity (the document type already carries the sign), a numeric
      // lot, an expiry in a written shape. A zero-quantity line moved no
      // stock and no money, so dropping it changes no total. A value that
      // is not a number at all stays untouched and still fails validation.
      const healed = [];
      for (const line of out.lines) {
        if (!isPlainObject(line)) { healed.push(line); continue; }
        const next = { ...line };
        // Sign is NOT healed: a negative quantity/price is the crafted
        // netting shape the lines check exists to refuse, and it stays
        // refused. Only the written form (text/fraction) heals.
        const qty = legacyNumber(next.qty3);
        if (qty !== null) next.qty3 = Math.round(qty);
        const price = legacyNumber(next.unitPrice);
        if (price !== null) next.unitPrice = Math.round(price);
        if (next.discountValue !== undefined && next.discountValue !== null) {
          const discount = legacyNumber(next.discountValue);
          if (discount !== null) next.discountValue = Math.max(0, Math.round(discount));
        }
        if (next.discountType !== undefined && next.discountType !== 'amount' && next.discountType !== 'percent') {
          if (Number.isInteger(next.discountValue) && next.discountValue > 0) next.discountType = 'amount';
          else { delete next.discountType; delete next.discountValue; }
        }
        if (next.lotNo !== undefined && next.lotNo !== null && typeof next.lotNo !== 'string') {
          next.lotNo = isPlainObject(next.lotNo) || Array.isArray(next.lotNo)
            ? JSON.stringify(next.lotNo) : String(next.lotNo);
        }
        if (next.unit !== undefined && next.unit !== null && typeof next.unit !== 'string') {
          next.unit = String(next.unit);
        }
        if (next.itemId !== undefined && next.itemId !== null && typeof next.itemId !== 'string') {
          next.itemId = String(next.itemId);
        }
        if (next.sourceLineIndex !== undefined && next.sourceLineIndex !== null) {
          const source = legacyNumber(next.sourceLineIndex);
          if (source !== null) next.sourceLineIndex = source < 0 ? null : Math.round(source);
        }
        // Medicines were stored month-only by some old rows; the editor stores
        // the month's last day, so heal to exactly that.
        if ('expiry' in next) next.expiry = normalizeExpiry(next.expiry);
        healed.push(next);
      }
      out.lines = healed.map((line, index) => (isPlainObject(line) ? { ...line, index } : line));
    }
  }
  if (store === 'payments') {
    if (Number.isInteger(out.discount) && out.discount < 0) out.discount = 0;
    if (Array.isArray(out.allocations)) {
      // A zero allocation pointed at nothing; dropping it changes no balance.
      out.allocations = out.allocations.filter((row) => !(isPlainObject(row) && row.amount === 0));
    }
    if (isPlainObject(out.cheque)) {
      const cheque = { ...out.cheque };
      if ((cheque.dueDate === '' || cheque.dueDate === null || cheque.dueDate === undefined)
        && TYPE_CHECKS.date(out.date)) cheque.dueDate = out.date;
      if (cheque.status === 'cleared') {
        if (!TYPE_CHECKS.date(cheque.statusDate)) {
          cheque.statusDate = TYPE_CHECKS.date(cheque.dueDate) ? cheque.dueDate : out.date;
        }
        if (!TYPE_CHECKS.id(cheque.clearedAccountId) && TYPE_CHECKS.id(out.accountId)) {
          cheque.clearedAccountId = out.accountId;
        }
        if (!TYPE_CHECKS.id(cheque.clearedAccountId) || !TYPE_CHECKS.date(cheque.statusDate)) {
          // Cleared with nowhere for the money to have landed cannot be honoured
          // as cleared; back to pending keeps the book seedable and the cheque
          // visible to clear properly, instead of stranding the whole voucher.
          cheque.status = 'pending';
          cheque.statusDate = null;
          cheque.clearedAccountId = null;
        }
      }
      out.cheque = cheque;
    }
  }
  if (store === 'auditLog' && out.division !== null && out.division !== undefined
    && !TYPE_CHECKS.division(out.division)) {
    // The store stamps scope ('default' for allocation policies) as the audit
    // division; that row would be rejected on every sync forever.
    out.division = null;
  }
  if (store === 'recurringExpenseTemplates' && Number.isInteger(out.dayOfMonth)) {
    out.dayOfMonth = Math.min(28, Math.max(1, out.dayOfMonth));
  }
  if (store === 'settings') {
    for (const key of ['creditDaysCustomer', 'creditDaysSupplier']) {
      if (Number.isInteger(out[key]) && out[key] < 0) out[key] = null;
    }
  }
  return out;
}

/**
 * A document line's quantity in base-unit thousandths — the same conversion
 * the app's replay uses (feed طن/كيلو rationally from the item attrs, other
 * alt units by their stored factor, unknown/missing factor as 1). A line
 * whose quantity converts to ZERO (20 grams of a 50kg sack) moves no stock
 * but still carries money, and replaying it divides by that zero and
 * crashes every screen on every device: the server refuses such a line
 * (`invalid-field:lines`) and the client asks the same question here.
 */
export function lineBaseQty3(item, line) {
  const qty3 = Math.trunc((line && line.qty3) || 0);
  const sign = qty3 < 0 ? -1 : 1;
  const roundDiv = (a, b, denominator) => {
    const n = BigInt(Math.trunc(a)) * BigInt(Math.trunc(b));
    const d = BigInt(Math.trunc(denominator));
    const absN = n < 0n ? -n : n;
    return sign * Number((2n * absN + d) / (2n * d));
  };
  const attrs = (item && item.attrs) || {};
  if (item && item.division === 'feed' && line && line.unit === 'طن' && Number(attrs.bagsPerTon) > 0) {
    const numerator = Math.round(Number(attrs.bagsPerTon) * 1000000);
    if (numerator > 0) return roundDiv(qty3, numerator, 1000000);
  }
  if (item && item.division === 'feed' && line && line.unit === 'كيلو' && Number(attrs.packWeightKg) > 0) {
    const denominator = Math.round(Number(attrs.packWeightKg) * 1000000);
    if (denominator > 0) return roundDiv(qty3, 1000000, denominator);
  }
  let factor = 1;
  if (line && line.unit && item && line.unit !== item.baseUnit) {
    const units = Array.isArray(item.altUnits) ? item.altUnits : [];
    const found = units.find((unit) => unit && unit.name === line.unit);
    if (found && Number(found.factor) > 0) factor = Number(found.factor);
    else if (line.unit === 'طن' && Number(attrs.bagsPerTon) > 0) factor = Number(attrs.bagsPerTon);
    else if (line.unit === 'كيلو' && Number(attrs.packWeightKg) > 0) factor = 1 / Number(attrs.packWeightKg);
  }
  const factorMicro = Math.max(1, Math.round(factor * 1000000));
  return roundDiv(qty3, factorMicro, 1000000);
}

/** Validates one record body against the store rule. Returns {ok, reason}. */
export function validateBody(store, body) {
  const rule = storeRule(store);
  if (!rule) return { ok: false, reason: 'unknown-store' };
  if (!isPlainObject(body)) return { ok: false, reason: 'invalid-body' };
  const allowed = rule.fields || {};
  for (const key of Object.keys(body)) {
    if (Object.prototype.hasOwnProperty.call(BASE_FIELDS, key)) {
      if (!checkType(BASE_FIELDS[key], body[key])) return { ok: false, reason: `invalid-field:${key}` };
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(allowed, key)) return { ok: false, reason: `unknown-field:${key}` };
    if (!checkType(allowed[key], body[key])) return { ok: false, reason: `invalid-field:${key}` };
  }
  for (const key of Object.keys(BASE_FIELDS)) {
    if (!(key in body)) continue;
    if (!checkType(BASE_FIELDS[key], body[key])) return { ok: false, reason: `invalid-field:${key}` };
  }
  for (const key of rule.required || []) {
    const value = body[key];
    if (value === undefined || value === null || value === '') return { ok: false, reason: `missing-field:${key}` };
  }
  return { ok: true, reason: null };
}

/** Which scope kind a stored row belongs to. */
/**
 * The first immutable field whose value would change, or null. Division, type, number and
 * createdBy stay immutable on every row; createdAt is exempt only where the table says so
 * (the settings singletons, whose identity is the id).
 */
export function immutableViolation(store, id, incoming, stored, options) {
  if (!incoming || !stored) return null;
  const exempt = IMMUTABLE_EXEMPT[store];
  const skip = exempt && exempt.ids.indexOf(id) !== -1 ? exempt.fields : [];
  for (const field of IMMUTABLE_FIELDS) {
    if (skip.indexOf(field) !== -1) continue;
    // An idle party (no live movement anywhere) may move division; the caller
    // proves idleness against the whole book before passing this option.
    if (field === 'division' && store === 'parties' && options && options.allowPartyDivisionMove) continue;
    if (!(field in incoming) || stored[field] === undefined || stored[field] === null) continue;
    if (incoming[field] !== stored[field]) return field;
  }
  return null;
}

export function rowScope(store, body) {
  const rule = storeRule(store);
  if (!rule) return 'owner';
  if (rule.scope === 'by-record') {
    const id = body && body.id;
    return (rule.scopes && rule.scopes[id]) || 'owner';
  }
  return rule.scope;
}

/**
 * M3 fills the permission matrix in; M2 has one user, the owner, who sees everything.
 * The filter itself is already the real one so nothing here has to be rewritten later.
 */
export function visibleTo(user, row) {
  if (!user) return false;
  if (user.role === 'owner') return true;
  // A full-access user (the only kind M4 creates: up to five users, no roles) sees every
  // record in the workspace. Without this a second user's device pulled nothing at all.
  if (user.permissions && user.permissions.all === true) return true;
  const scope = rowScope(row.store, row.body);
  if (scope === 'public' || scope === 'shared') return true;
  if (scope === 'owner') return false;
  const rule = storeRule(row.store);
  const field = (rule && rule.scopeField) || 'division';
  const value = row.body ? row.body[field] : null;
  if (!value || value === 'shared') return true;
  return Array.isArray(user.divisions) && user.divisions.indexOf(value) !== -1;
}

/** Removes fields that must never reach another device, whatever the permissions are. */
export function redact(user, row) {
  const rule = storeRule(row.store);
  if (!rule || !rule.neverSync || !row.body) return row;
  const body = { ...row.body };
  for (const key of rule.neverSync) delete body[key];
  return { ...row, body };
}
// ===== RULES-CODE END =====
