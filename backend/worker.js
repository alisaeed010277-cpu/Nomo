/* نمو (Nomo) — sync backend: ONE dependency-free ES module Worker.
 *
 * Paste this whole file into the Cloudflare dashboard editor (Workers & Pages → the
 * worker → Edit code), then add the D1 binding `DB`, the secrets `SETUP_KEY` and
 * `TOKEN_SECRET`, and the variable `ALLOWED_ORIGIN`. The step-by-step version, written
 * for a phone browser, is backend/README-backend.md.
 *
 * No npm, no wrangler, no build step, no import: the file runs as it is.
 *
 * Endpoints
 *   GET    /health
 *   POST   /admin/conflicts/dismiss    owner only, body { ids } — «إغلاق الكل»
 *   POST   /setup                       once, while no user exists
 *   POST   /auth/login                  username + PIN, registers unknown devices
 *   GET    /me
 *   POST   /sync/pull                   cursor-based, visibleTo/redact applied
 *   POST   /sync/push                   idempotent batches, last-writer-wins
 *   GET    /admin/devices               owner only
 *   POST   /admin/devices/:id/revoke    owner only
 *   PATCH  /admin/devices/:id           owner only (label)
 *   GET    /admin/conflicts             owner only
 *   POST   /admin/conflicts/:id/dismiss owner only
 *   GET    /admin/export                owner only (full JSON dump)
 *
 * Every response carries serverTime so a device can measure its clock offset.
 */

const WORKER_VERSION = '3.3.22';

// ===== RULES-DATA BEGIN =====
export const SYNC_LIMITS = {
  // M3 protocol guard. The client sends PROTOCOL_VERSION on pull/push; the server
  // returns minClientProtocol from /health and /me. A client below the minimum pauses
  // sync (reads and local work continue) and shows 'يلزم تحديث التطبيق'.
  // Bump minClientProtocol whenever a synced record changes shape in a way an old
  // client could damage by writing. Protocol 4 (3.3.6): an item's alt-unit factor may
  // be fractional (20.5 sacks per ton) and the server refuses sales beyond the stock
  // on hand; an older client truncates the factor and would oversell, so it must
  // update before it syncs again.
  minClientProtocol: 4,
  protocolVersion: 4,
  maxChangesPerPush: 200,
  maxPushBytes: 1048576,
  maxPullLimit: 500,
  defaultPullLimit: 200,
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
  altUnits: (value) => Array.isArray(value) && value.length <= 20 && value.every((row) => isPlainObject(row)
    && typeof row.name === 'string' && row.name.length <= 60
    && typeof row.factor === 'number' && Number.isFinite(row.factor) && row.factor > 0
    && row.factor <= 1000000),
  attrs: (value) => isPlainObject(value) && Object.keys(value).length <= 40
    && Object.keys(value).every((key) => {
      const item = value[key];
      return typeof item === 'string' ? item.length <= 500 : typeof item === 'number' ? Number.isFinite(item) : typeof item === 'boolean';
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
  }
  if (store === 'documents') {
    if (Number.isInteger(out.paidNow) && out.paidNow < 0) out.paidNow = 0;
    if (isPlainObject(out.invoiceDiscount)
      && Number.isInteger(out.invoiceDiscount.value) && out.invoiceDiscount.value < 0) {
      out.invoiceDiscount = { ...out.invoiceDiscount, value: 0 };
    }
    if (Array.isArray(out.lines)) {
      out.lines = out.lines.map((line) => {
        if (!isPlainObject(line)) return line;
        const next = { ...line };
        if (Number.isInteger(next.discountValue) && next.discountValue < 0) next.discountValue = 0;
        // Medicines were stored month-only by some old rows; the editor stores
        // the month's last day, so heal to exactly that.
        if (typeof next.expiry === 'string' && /^\d{4}-\d{2}$/.test(next.expiry)) {
          const [year, month] = next.expiry.split('-').map(Number);
          if (month >= 1 && month <= 12) {
            next.expiry = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
          }
        }
        return next;
      });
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
export function immutableViolation(store, id, incoming, stored) {
  if (!incoming || !stored) return null;
  const exempt = IMMUTABLE_EXEMPT[store];
  const skip = exempt && exempt.ids.indexOf(id) !== -1 ? exempt.fields : [];
  for (const field of IMMUTABLE_FIELDS) {
    if (skip.indexOf(field) !== -1) continue;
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

const JSON_TYPE = 'application/json; charset=utf-8';

/* ---------------------------------------------------------------- utilities */

function nowIso() {
  return new Date().toISOString();
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
  return btoa(binary);
}

function base64ToBytes(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function base64UrlEncode(text) {
  return bytesToBase64(new TextEncoder().encode(text)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(text) {
  const padded = String(text).replace(/-/g, '+').replace(/_/g, '/');
  const pad = padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4));
  return new TextDecoder().decode(base64ToBytes(padded + pad));
}

/** Length-independent compare of two strings (constant time in the lengths we use). */
function timingSafeEqual(a, b) {
  const left = String(a == null ? '' : a);
  const right = String(b == null ? '' : b);
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    diff |= left.charCodeAt(index % (left.length || 1)) ^ right.charCodeAt(index % (right.length || 1));
  }
  return diff === 0;
}

async function pbkdf2(pin, saltBase64, iterations) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(pin)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: base64ToBytes(saltBase64), iterations, hash: 'SHA-256' },
    key,
    256,
  );
  return bytesToBase64(new Uint8Array(bits));
}

function randomBase64(bytes) {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return bytesToBase64(buffer);
}

function randomId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

async function hmacSign(secret, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return bytesToBase64(new Uint8Array(signature)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/* ------------------------------------------------------------------- errors */

class ApiError extends Error {
  constructor(status, code, extra) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra || null;
  }
}

/* -------------------------------------------------------------- D1 helpers */

async function dbFirst(env, sql, ...params) {
  return env.DB.prepare(sql).bind(...params).first();
}

async function dbAll(env, sql, ...params) {
  const result = await env.DB.prepare(sql).bind(...params).all();
  return (result && result.results) || [];
}

async function dbRun(env, sql, ...params) {
  return env.DB.prepare(sql).bind(...params).run();
}

/* -------------------------------------------------------------------- CORS */

function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGIN || '')
    .split(',')
    .map((value) => value.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

function corsHeaders(env, request) {
  const origin = request.headers.get('Origin');
  const list = allowedOrigins(env);
  if (!origin) return { ok: true, headers: {} };
  if (!list.length) return { ok: false, headers: {} };
  if (list.indexOf(origin) === -1) return { ok: false, headers: {} };
  return {
    ok: true,
    headers: {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
      'Access-Control-Allow-Headers': 'authorization, content-type',
      'Access-Control-Max-Age': '600',
      Vary: 'Origin',
    },
  };
}

function jsonResponse(payload, status, cors, extraHeaders) {
  const body = { ...payload, serverTime: nowIso() };
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: { 'content-type': JSON_TYPE, 'cache-control': 'no-store', ...(cors ? cors.headers : {}), ...(extraHeaders || {}) },
  });
}

function errorResponse(error, cors) {
  const status = error instanceof ApiError ? error.status : 500;
  const code = error instanceof ApiError ? error.code : 'internal-error';
  if (!(error instanceof ApiError)) console.error('nomo-sync', error && error.stack ? error.stack : String(error));
  return jsonResponse({ error: code, ...(error && error.extra ? error.extra : {}) }, status, cors);
}

/* ------------------------------------------------------------------ tokens */

/**
 * A token is only as good as the secret behind it. Signing with an empty or missing
 * TOKEN_SECRET would mint a token anyone could forge, so a bad secret stops the request
 * here instead of quietly producing garbage: 500 token-secret-not-configured.
 */
function requireTokenSecret(env) {
  const secret = String(env.TOKEN_SECRET || '');
  if (secret.length < 16) throw new ApiError(500, 'token-secret-not-configured');
  return secret;
}

async function issueToken(env, { userId, deviceId, workspaceId, credentialVersion, maxExpiresAt = Infinity, renewal = false }) {
  const issuedAt = Date.now();
  const expiresAt = new Date(Math.min(issuedAt + SYNC_LIMITS.tokenTtlSeconds * 1000, maxExpiresAt * 1000)).toISOString();
  const payload = base64UrlEncode(JSON.stringify({
    u: userId,
    d: deviceId,
    w: workspaceId,
    exp: Math.floor(Date.parse(expiresAt) / 1000),
    iat: issuedAt,
    ...(credentialVersion ? { v: credentialVersion } : {}),
    // Only a token minted by renewal carries this, and only such a token is barred from
    // replacing the device credential: that needs a fresh PIN sign-in.
    ...(renewal ? { r: 1 } : {}),
  }));
  const signature = await hmacSign(requireTokenSecret(env), payload);
  return { token: `${payload}.${signature}`, expiresAt };
}

async function verifyToken(env, token) {
  if (typeof token !== 'string' || token.indexOf('.') === -1) return null;
  const [payload, signature] = token.split('.');
  if (!payload || !signature) return null;
  const expected = await hmacSign(requireTokenSecret(env), payload);
  if (!timingSafeEqual(expected, signature)) return null;
  let claims;
  try {
    claims = JSON.parse(base64UrlDecode(payload));
  } catch {
    return null;
  }
  if (!claims || !claims.u || !claims.d || !claims.w) return null;
  if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now()) return null;
  return claims;
}

/**
 * The token only names the user and the device. Everything that decides what the
 * request may do is read from D1 on every single request.
 */
async function loadActor(env, request) {
  const header = request.headers.get('Authorization') || '';
  const token = header.replace(/^Bearer\s+/i, '').trim();
  if (!token) throw new ApiError(401, 'missing-token');
  const claims = await verifyToken(env, token);
  if (!claims) throw new ApiError(401, 'invalid-token');
  const user = await dbFirst(env, 'SELECT * FROM users WHERE id = ?', claims.u);
  if (!user || !user.active) throw new ApiError(401, 'invalid-token');
  if (user.workspace_id !== claims.w) throw new ApiError(401, 'invalid-token');
  const device = await dbFirst(env, 'SELECT * FROM devices WHERE id = ?', claims.d);
  if (!device || device.workspace_id !== user.workspace_id) throw new ApiError(401, 'invalid-token');
  // A device belongs to exactly one user. A token naming someone else's device is not a
  // valid session for this user, whatever the signature says.
  if (device.user_id && device.user_id !== user.id) throw new ApiError(401, 'invalid-token');
  if (device.revoked_at) throw new ApiError(403, 'device-revoked');
  if (claims.v && !timingSafeEqual(claims.v, await pinVersion(env, user.pin_salt, user.session_epoch))) {
    throw new ApiError(401, 'credential-changed');
  }
  let permissions = {};
  try {
    permissions = JSON.parse(user.permissions || '{}');
  } catch {
    permissions = {};
  }
  const actor = {
    user: {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      role: user.role,
      permissions,
      divisions: Array.isArray(permissions.divisions) ? permissions.divisions : [],
    },
    device: { id: device.id, code: device.code, label: device.label },
    workspaceId: user.workspace_id,
    sessionExpiresAt: claims.exp,
    credentialSalt: user.pin_salt,
    credentialEpoch: Number(user.session_epoch) || 0,
    credentialBound: Boolean(claims.r),
    // Older clients can keep their existing tokens. For an old token (no signed iat),
    // exp minus the original TTL gives a conservative lower bound on authentication.
    authenticatedAt: Number.isFinite(claims.iat) ? claims.iat : (claims.exp - SYNC_LIMITS.tokenTtlSeconds) * 1000,
  };
  return actor;
}

function requireOwner(actor) {
  if (actor.user.role !== 'owner') throw new ApiError(403, 'owner-only');
}

/* -------------------------------------------------------------- throttling */

const THROTTLE_BASE_MS = 60 * 1000;
const THROTTLE_MAX_MS = 30 * 60 * 1000;
const THROTTLE_AFTER = 5;

async function throttleKey(env, key, scope, now) {
  const row = await dbFirst(env, 'SELECT * FROM login_attempts WHERE key = ?', key);
  if (!row) return { locked: false, failures: 0 };
  const lockedUntil = row.locked_until ? Date.parse(row.locked_until) : 0;
  if (lockedUntil && lockedUntil > now) return { locked: true, failures: row.failures, retryAfterMs: lockedUntil - now };
  return { locked: false, failures: row.failures };
}

async function recordFailure(env, key, scope, now) {
  const row = await dbFirst(env, 'SELECT * FROM login_attempts WHERE key = ?', key);
  const failures = (row ? row.failures : 0) + 1;
  let lockedUntil = null;
  if (failures >= THROTTLE_AFTER) {
    const step = Math.floor(failures / THROTTLE_AFTER) - 1;
    const wait = Math.min(THROTTLE_BASE_MS * Math.pow(2, step), THROTTLE_MAX_MS);
    lockedUntil = new Date(now + wait).toISOString();
  }
  await dbRun(
    env,
    'INSERT INTO login_attempts (key, scope, failures, locked_until, last_at) VALUES (?, ?, ?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET failures = excluded.failures, locked_until = excluded.locked_until, last_at = excluded.last_at',
    key,
    scope,
    failures,
    lockedUntil,
    new Date(now).toISOString(),
  );
  return { failures, lockedUntil };
}

async function clearFailures(env, key) {
  await dbRun(env, 'DELETE FROM login_attempts WHERE key = ?', key);
}

/* ------------------------------------------------------------ housekeeping */

// Light periodic cleanup, piggybacked on login/push (no cron trigger is
// configured): at most once an hour per isolate, bounded deletes, and a
// failure here never fails the request that carried it. push_batches only
// exist so a retried batch can replay its stored result — 30 days is far
// beyond any retry. login_attempts rows go only when they are both stale
// (30 days since the last failure) and no longer locking anyone: deleting
// a row the moment its lock expires would reset the failure count and
// weaken the escalating throttle.
const HOUSEKEEPING_INTERVAL_MS = 60 * 60 * 1000;
const HOUSEKEEPING_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
let lastHousekeepingAt = 0;

async function housekeeping(env) {
  const now = Date.now();
  if (now - lastHousekeepingAt < HOUSEKEEPING_INTERVAL_MS) return;
  lastHousekeepingAt = now;
  const cutoff = new Date(now - HOUSEKEEPING_RETENTION_MS).toISOString();
  try {
    await env.DB.batch([
      env.DB.prepare(
        'DELETE FROM push_batches WHERE id IN (SELECT id FROM push_batches WHERE created_at < ? LIMIT 1000)',
      ).bind(cutoff),
      env.DB.prepare(
        'DELETE FROM login_attempts WHERE key IN (SELECT key FROM login_attempts ' +
          'WHERE last_at < ? AND (locked_until IS NULL OR locked_until < ?) LIMIT 1000)',
      ).bind(cutoff, new Date(now).toISOString()),
    ]);
  } catch (error) {
    console.error('nomo-sync housekeeping', error && error.message ? error.message : String(error));
  }
}

/* ------------------------------------------------------------------- setup */

function usernameKey(value) {
  return String(value || '').trim().toLowerCase();
}

function validateUsername(value) {
  const text = String(value || '').trim();
  if (text.length < 3 || text.length > 40) return false;
  return /^[A-Za-z0-9._@-]+$/.test(text);
}

function validatePin(pin) {
  return typeof pin === 'string' && pin.length >= SYNC_LIMITS.pinMinLength && pin.length <= SYNC_LIMITS.pinMaxLength;
}

async function handleSetup(env, request, cors) {
  const setupKey = String(env.SETUP_KEY || env.SETUPKEY || '');
  if (setupKey.length < 8) throw new ApiError(500, 'setup-key-not-configured');
  const body = await readJson(request);
  if (!timingSafeEqual(body.setupKey || '', setupKey)) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    throw new ApiError(403, 'bad-setup-key');
  }
  const existing = await dbFirst(env, 'SELECT COUNT(*) AS n FROM users');
  if (existing && Number(existing.n) > 0) throw new ApiError(409, 'already-set-up');
  if (!validateUsername(body.username)) throw new ApiError(400, 'invalid-username');
  if (!validatePin(body.pin)) throw new ApiError(400, 'pin-too-short', { minLength: SYNC_LIMITS.pinMinLength });
  const displayName = String(body.displayName || body.username).trim().slice(0, 80) || 'المالك';
  const deviceLabel = String(body.deviceLabel || 'الجهاز الأول').trim().slice(0, 60) || 'الجهاز الأول';
  const deviceId = typeof body.deviceId === 'string' && body.deviceId.length ? body.deviceId.slice(0, 120) : randomId('device');

  const iterations = Math.min(
    Math.max(Number.isInteger(env.PIN_ITERATIONS) ? env.PIN_ITERATIONS : Number(env.PIN_ITERATIONS) || SYNC_LIMITS.pinIterations, 10000),
    SYNC_LIMITS.pinIterations,
  );
  const salt = randomBase64(16);
  const startedAt = Date.now();
  const hash = await pbkdf2(body.pin, salt, iterations);
  const hashMs = Date.now() - startedAt;

  const workspaceId = randomId('ws');
  const userId = randomId('user');
  const createdAt = nowIso();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO workspace (id, created_at) VALUES (?, ?)').bind(workspaceId, createdAt),
    env.DB.prepare(
      'INSERT INTO users (id, workspace_id, username, username_key, display_name, role, pin_salt, pin_hash, pin_iterations, permissions, active, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)',
    ).bind(userId, workspaceId, String(body.username).trim(), usernameKey(body.username), displayName, 'owner', salt, hash, iterations, JSON.stringify({ all: true }), createdAt, createdAt),
    env.DB.prepare(
      'INSERT INTO devices (id, workspace_id, user_id, code, label, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)',
    ).bind(deviceId, workspaceId, userId, 'A', deviceLabel, createdAt, createdAt),
  ]);
  const issued = await issueToken(env, { userId, deviceId, workspaceId, credentialVersion: await pinVersion(env, salt, 0) });
  return jsonResponse({
    ok: true,
    workspaceId,
    user: { id: userId, username: String(body.username).trim(), displayName, role: 'owner' },
    device: { id: deviceId, code: 'A', label: deviceLabel },
    token: issued.token,
    expiresAt: issued.expiresAt,
    hashIterations: iterations,
    hashMs,
    protocolVersion: SYNC_LIMITS.protocolVersion,
    minClientProtocol: SYNC_LIMITS.minClientProtocol,
  }, 200, cors);
}

/* ------------------------------------------------------------------- login */

async function nextDeviceCode(env, workspaceId) {
  const rows = await dbAll(env, 'SELECT code FROM devices WHERE workspace_id = ?', workspaceId);
  const used = new Set(rows.map((row) => row.code));
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  for (const letter of alphabet) {
    if (!used.has(letter)) return letter;
  }
  for (const first of alphabet) {
    for (const second of alphabet) {
      const code = `${first}${second}`;
      if (!used.has(code)) return code;
    }
  }
  throw new ApiError(409, 'too-many-devices');
}

async function handleLogin(env, request, cors) {
  await housekeeping(env);
  const body = await readJson(request);
  const now = Date.now();
  const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown-ip';
  const userKey = `user:${usernameKey(body.username)}`;
  const ipKey = `ip:${ip}`;
  const userThrottle = await throttleKey(env, userKey, 'user', now);
  const ipThrottle = await throttleKey(env, ipKey, 'ip', now);
  const throttle = userThrottle.locked ? userThrottle : ipThrottle.locked ? ipThrottle : null;
  if (throttle) {
    throw new ApiError(429, 'too-many-attempts', { retryAfterSeconds: Math.ceil((throttle.retryAfterMs || 60000) / 1000) });
  }
  if (!validateUsername(body.username)) {
    await recordFailure(env, ipKey, 'ip', now);
    throw new ApiError(401, 'login-failed');
  }
  const user = await dbFirst(env, 'SELECT * FROM users WHERE username_key = ?', usernameKey(body.username));
  // An unknown username costs the same PBKDF2 work as a known one: same timing, same text.
  // The dummy hash uses the same configured cost as a real user, so an unknown name is
  // not measurably slower than a known one.
  const iterations = user ? Number(user.pin_iterations) : await pinIterations(env);
  const salt = user ? user.pin_salt : 'AAAAAAAAAAAAAAAAAAAAAA==';
  const expected = user ? user.pin_hash : '';
  const startedAt = Date.now();
  const hash = await pbkdf2(String(body.pin || ''), salt, iterations);
  const hashMs = Date.now() - startedAt;
  if (!user || !user.active || !timingSafeEqual(hash, expected)) {
    await recordFailure(env, userKey, 'user', now);
    await recordFailure(env, ipKey, 'ip', now);
    throw new ApiError(401, 'login-failed', { hashMs });
  }
  const deviceLabel = String(body.deviceLabel || 'جهاز').trim().slice(0, 60) || 'جهاز';
  let deviceId = typeof body.deviceId === 'string' && body.deviceId.length ? body.deviceId.slice(0, 120) : randomId('device');
  let device = await dbFirst(env, 'SELECT * FROM devices WHERE id = ? AND workspace_id = ?', deviceId, user.workspace_id);
  if (device && device.revoked_at) throw new ApiError(403, 'device-revoked');
  // Never rebind another user's device to this login: mint a fresh device for this user
  // instead, so the device list and the audit trail keep naming the same person.
  if (device && device.user_id && device.user_id !== user.id) {
    deviceId = randomId('device');
    device = null;
  }
  if (!device) {
    const code = await nextDeviceCode(env, user.workspace_id);
    await dbRun(
      env,
      'INSERT INTO devices (id, workspace_id, user_id, code, label, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)',
      deviceId,
      user.workspace_id,
      user.id,
      code,
      deviceLabel,
      nowIso(),
      nowIso(),
    );
    device = { id: deviceId, code, label: deviceLabel, workspace_id: user.workspace_id, user_id: user.id };
  } else {
    await dbRun(env, 'UPDATE devices SET last_seen_at = ? WHERE id = ?', nowIso(), device.id);
  }
  await clearFailures(env, userKey);
  await clearFailures(env, ipKey);
  const issued = await issueToken(env, { userId: user.id, deviceId: device.id, workspaceId: user.workspace_id,
    credentialVersion: await pinVersion(env, user.pin_salt, user.session_epoch) });
  return jsonResponse({
    ok: true,
    workspaceId: user.workspace_id,
    user: {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      role: user.role,
      // set when the owner reset this PIN: the app must ask for a new one
      mustChangePin: Boolean((safeParse(user.permissions) || {}).mustChangePin),
    },
    device: { id: device.id, code: device.code, label: device.label },
    token: issued.token,
    expiresAt: issued.expiresAt,
    hashMs,
  }, 200, cors);
}

/**
 * POST /auth/change-pin — the user replaces their own PIN. This is the only route that
 * clears `mustChangePin`, and it clears it in the same UPDATE that writes the new hash, so
 * a reset can never leave a user stuck on the flag.
 */
async function handleChangePin(env, request, actor, cors) {
  const body = await readJson(request);
  if (!validatePin(body.newPin)) throw new ApiError(400, 'pin-too-short', { minLength: SYNC_LIMITS.pinMinLength });
  if (String(body.newPin) === String(body.currentPin || '')) throw new ApiError(400, 'pin-unchanged');
  const user = await dbFirst(env, 'SELECT * FROM users WHERE id = ? AND workspace_id = ?', actor.user.id, actor.workspaceId);
  if (!user || !user.active) throw new ApiError(401, 'invalid-token');
  const current = await pbkdf2(String(body.currentPin || ''), user.pin_salt, Number(user.pin_iterations) || SYNC_LIMITS.pinIterations);
  if (!timingSafeEqual(current, user.pin_hash)) throw new ApiError(403, 'wrong-pin');
  const iterations = await pinIterations(env);
  const salt = randomBase64(16);
  const hash = await pbkdf2(String(body.newPin), salt, iterations);
  const permissions = { ...(safeParse(user.permissions) || {}) };
  delete permissions.mustChangePin;
  await dbRun(
    env,
    'UPDATE users SET pin_salt = ?, pin_hash = ?, pin_iterations = ?, permissions = ?, updated_at = ? WHERE id = ?',
    salt, hash, iterations, JSON.stringify(permissions), nowIso(), user.id,
  );
  await writeAudit(env, actor, 'user.change-pin', 'user', user.id, { self: true });
  const issued = await issueToken(env, { userId: user.id, workspaceId: actor.workspaceId, deviceId: actor.device.id,
    credentialVersion: await pinVersion(env, salt, user.session_epoch) });
  return jsonResponse({ ok: true, userId: user.id, mustChangePin: false, ...issued }, 200, cors);
}

/* --------------------------------------------------------------- sync pull */

/**
 * Protocol guard (brief: PROTOCOL_VERSION / minClientProtocol).
 * A client below the minimum is refused here as well as paused on the client, so an old
 * build can never write a record shape it does not know. A body with no protocolVersion
 * comes from the M2 client, which is protocol 2.
 */
function requireProtocol(body) {
  const protocol = Number.isInteger(body.protocolVersion) ? body.protocolVersion : 2;
  if (protocol < SYNC_LIMITS.minClientProtocol) {
    throw new ApiError(426, 'client-too-old', {
      minClientProtocol: SYNC_LIMITS.minClientProtocol,
      protocolVersion: SYNC_LIMITS.protocolVersion,
    });
  }
  return protocol;
}

async function handlePull(env, request, actor, cors) {
  const body = await readJson(request);
  requireProtocol(body);
  if (body.workspaceId && body.workspaceId !== actor.workspaceId) {
    throw new ApiError(409, 'workspace-mismatch', { serverWorkspaceId: actor.workspaceId });
  }
  const since = Number.isInteger(body.since) && body.since >= 0 ? body.since : 0;
  const requested = Number.isInteger(body.limit) ? body.limit : SYNC_LIMITS.defaultPullLimit;
  const limit = Math.min(Math.max(requested, 1), SYNC_LIMITS.maxPullLimit);
  const rows = await dbAll(
    env,
    'SELECT store, id, division, seq, rev, updated_at, deleted_at, device_id, body FROM records WHERE workspace_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?',
    actor.workspaceId,
    since,
    limit + 1,
  );
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const changes = [];
  let nextSeq = since;
  for (const row of page) {
    nextSeq = Number(row.seq);
    let parsed = null;
    try {
      parsed = JSON.parse(row.body);
    } catch {
      parsed = null;
    }
    if (!parsed) continue;
    const candidate = { store: row.store, id: row.id, division: row.division, seq: Number(row.seq), rev: Number(row.rev), updatedAt: row.updated_at, deletedAt: row.deleted_at, deviceId: row.device_id, body: parsed };
    if (!visibleTo(actor.user, candidate)) continue;
    const safe = redact(actor.user, candidate);
    changes.push({ ...safe, serverVersion: { seq: Number(row.seq), rev: Number(row.rev), updatedAt: row.updated_at } });
  }
  const payload = { changes, nextSeq, hasMore, workspaceId: actor.workspaceId };
  if (await isLicenseLocked(env, actor.workspaceId)) payload.license = 'locked';
  return jsonResponse(payload, 200, cors);
}

/* --------------------------------------------------------------- sync push */

function documentColumns(store, body) {
  const rule = storeRule(store);
  if (!rule || !rule.extract || !body) return { division: null, docType: null, docNumber: null };
  return {
    division: typeof body.division === 'string' ? body.division : null,
    docType: typeof body[rule.extract.type] === 'string' ? body[rule.extract.type] : null,
    docNumber: typeof body[rule.extract.number] === 'string' ? body[rule.extract.number] : null,
  };
}

function winsOver(incoming, stored) {
  const left = Date.parse(incoming.updatedAt || '') || 0;
  const right = Date.parse(stored.updated_at || '') || 0;
  if (left !== right) return left > right;
  return String(incoming.deviceId || '') > String(stored.device_id || '');
}

async function loadExisting(env, workspaceId, keys) {
  const map = new Map();
  const chunk = 30;
  for (let index = 0; index < keys.length; index += chunk) {
    const slice = keys.slice(index, index + chunk);
    const clauses = slice.map(() => '(store = ? AND id = ?)').join(' OR ');
    const params = [workspaceId];
    for (const key of slice) params.push(key.store, key.id);
    const rows = await dbAll(
      env,
      `SELECT store, id, division, doc_type, doc_number, seq, rev, updated_at, deleted_at, device_id, body FROM records WHERE workspace_id = ? AND (${clauses})`,
      ...params,
    );
    for (const row of rows) map.set(`${row.store}\u0000${row.id}`, row);
  }
  return map;
}

async function findDocumentClashes(env, workspaceId, candidates) {
  const clashes = new Map();
  if (!candidates.length) return clashes;
  const chunk = 25;
  for (let index = 0; index < candidates.length; index += chunk) {
    const slice = candidates.slice(index, index + chunk);
    const clauses = slice.map(() => '(division = ? AND doc_type = ? AND doc_number = ?)').join(' OR ');
    const params = [workspaceId];
    for (const item of slice) params.push(item.division, item.docType, item.docNumber);
    const rows = await dbAll(
      env,
      `SELECT store, id, division, doc_type, doc_number FROM records WHERE workspace_id = ? AND doc_type IS NOT NULL AND (${clauses})`,
      ...params,
    );
    for (const row of rows) clashes.set(`${row.division}\u0000${row.doc_type}\u0000${row.doc_number}`, row.id);
  }
  return clashes;
}

/* ------------------------------------------------- no sale without stock */

// The same rule the app enforces at commit time, enforced again here so two devices
// that each sold the last sacks offline cannot both land: the second push is refused
// ('insufficient-stock') and stays on its device as a rejected change to fix, exactly
// like a duplicate document number. Quantities are base-unit thousandths; an item's
// ton factor may be fractional (20.5 sacks per ton) and is never truncated.
const STOCK_EFFECT = { purchase: 1, sale: -1, saleReturn: 1, purchaseReturn: -1, compensation: -1, purchaseCredit: 0 };
const STOCK_OUT_TO_CUSTOMER = ['sale', 'compensation', 'purchaseReturn'];

function baseQty3Of(item, line) {
  const qty3 = Math.trunc(line.qty3 || 0);
  const sign = qty3 < 0 ? -1 : 1;
  const roundDiv = (numerator, denominator) => sign
    * Math.floor((2 * Math.abs(numerator) + denominator) / (2 * denominator));
  // Feed طن/كيلو convert rationally from the item attrs, exactly as the
  // client does (domain/qty.js): طن = qty × bagsPerTon, كيلو = qty ÷
  // packWeightKg. The decimal factor would round 1/30 to 0.033 and the two
  // sides would disagree on whether the last kilos are in stock.
  const attrs = (item && item.attrs) || {};
  if (item && item.division === 'feed' && line.unit === 'طن' && Number(attrs.bagsPerTon) > 0) {
    return roundDiv(qty3 * Math.round(Number(attrs.bagsPerTon) * 1000), 1000);
  }
  if (item && item.division === 'feed' && line.unit === 'كيلو' && Number(attrs.packWeightKg) > 0) {
    return roundDiv(qty3 * 1000, Math.round(Number(attrs.packWeightKg) * 1000));
  }
  let factor = 1;
  if (line.unit && item && line.unit !== item.baseUnit) {
    const units = Array.isArray(item.altUnits) ? item.altUnits : [];
    const found = units.find((unit) => unit && unit.name === line.unit);
    if (found && Number(found.factor) > 0) factor = Number(found.factor);
    else if (line.unit === 'طن' && Number(attrs.bagsPerTon) > 0) factor = Number(attrs.bagsPerTon);
    else if (line.unit === 'كيلو' && Number(attrs.packWeightKg) > 0) factor = 1 / Number(attrs.packWeightKg);
  }
  const factorMicro = Math.round(factor * 1000000);
  return roundDiv(qty3 * factorMicro, 1000000);
}

function aggregatedBaseQty3(document, itemMap) {
  const totals = new Map();
  for (const line of (document && document.lines) || []) {
    const item = itemMap.get(line.itemId);
    if (!item || !Number.isInteger(line.qty3)) continue;
    totals.set(item.id, (totals.get(item.id) || 0) + baseQty3Of(item, line));
  }
  return totals;
}

async function refuseOversoldSales(env, workspaceId, writes, existing) {
  const candidates = writes.filter((write) => write.store === 'documents' && write.body
    && (STOCK_EFFECT[write.body.type] || 0) !== 0);
  if (!candidates.length) return;
  // Only the items this batch can move need a timeline: the candidates' own
  // lines, plus the lines of the stored version each candidate replaces (an
  // edit that drops an item still changes that item's timeline). Reading
  // every item and document in the workspace on every push made the check
  // linear in the whole book; now the Worker only receives and parses the
  // affected items and the documents that touch them. No link table and no
  // migration: bodies are stored by this Worker via JSON.stringify, so a
  // document that moves item X necessarily contains the exact substring
  // `"itemId":"X"`, and instr() filters on it inside SQLite. The scan stays
  // in the database engine; what drops to the affected set is the rows
  // returned to the Worker and JSON-parsed here — the CPU/memory risk.
  const affectedItemIds = new Set();
  const collectItemIds = (body) => {
    for (const line of (body && body.lines) || []) {
      if (line && typeof line.itemId === 'string' && line.itemId) affectedItemIds.add(line.itemId);
    }
  };
  for (const write of candidates) {
    collectItemIds(write.body);
    const storedRow = existing.get(`documents\u0000${write.body.id}`) || null;
    if (storedRow) {
      try { collectItemIds(JSON.parse(storedRow.body)); } catch { /* unparseable stored body: no lines to collect */ }
    }
  }
  const affected = [...affectedItemIds];
  const items = new Map();
  const documents = new Map();
  // Chunked so bound parameters stay well under D1's per-query limit.
  const chunkSize = 50;
  for (let index = 0; index < affected.length; index += chunkSize) {
    const slice = affected.slice(index, index + chunkSize);
    // A deleted item stays known for the stock check: an old book can hold a
    // sale whose item was later deleted, and that history must still seed.
    const itemRows = await dbAll(
      env,
      `SELECT id, body FROM records WHERE workspace_id = ? AND store = 'items' AND id IN (${slice.map(() => '?').join(', ')})`,
      workspaceId,
      ...slice,
    );
    for (const row of itemRows) {
      try {
        const body = JSON.parse(row.body);
        if (body) items.set(row.id, body);
      } catch { /* skip an unparseable item body */ }
    }
    // Deleted documents are excluded in SQL, not after parsing.
    const documentRows = await dbAll(
      env,
      "SELECT id, body FROM records WHERE workspace_id = ? AND store = 'documents' AND deleted_at IS NULL AND ("
        + slice.map(() => 'instr(body, ?) > 0').join(' OR ') + ')',
      workspaceId,
      ...slice.map((itemId) => `"itemId":${JSON.stringify(itemId)}`),
    );
    for (const row of documentRows) {
      try {
        const body = JSON.parse(row.body);
        if (body && !body.deletedAt) documents.set(row.id, body);
      } catch { /* skip an unparseable document body */ }
    }
  }
  // The book as it will stand if this whole batch lands: a purchase pushed in
  // the same batch as the sale it covers counts, wherever it sits in the batch
  // (seeding enqueues by store, not by date).
  for (const write of writes) {
    if (write.store === 'items') {
      if (affectedItemIds.has(write.body.id)) items.set(write.body.id, write.body);
    } else if (write.store === 'documents') {
      if (write.body.deletedAt) documents.delete(write.body.id);
      else documents.set(write.body.id, write.body);
    }
  }
  // Worst chronological negative depth per item, in replay order
  // (date, createdAt, id) — the same timeline the app enforces locally. A
  // final-balance check alone lets a back-dated sale starve a later sale, and
  // lets a purchase date edit/delete evaporate an earlier sale's cost.
  //
  // Performance (first seed of a long history): every document is aggregated
  // ONCE into per-item sorted event lists. A candidate then only scans the
  // events of its own items, with its own event swapped for the original —
  // never the whole book again per candidate per item.
  const compareEvents = (a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1)
    : a.createdAt !== b.createdAt ? (a.createdAt < b.createdAt ? -1 : 1)
      : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const eventFor = (document, itemId, qty3) => {
    if (!document || document.status === 'draft') return null;
    const effect = STOCK_EFFECT[document.type] || 0;
    if (effect === 0 || !qty3) return null;
    return {
      date: String(document.date || ''),
      createdAt: String(document.createdAt || ''),
      id: String(document.id),
      delta: effect * qty3,
    };
  };
  const itemEvents = new Map();
  for (const document of documents.values()) {
    if (document.status === 'draft') continue;
    if ((STOCK_EFFECT[document.type] || 0) === 0) continue;
    for (const [itemId, qty3] of aggregatedBaseQty3(document, items)) {
      const event = eventFor(document, itemId, qty3);
      if (!event) continue;
      if (!itemEvents.has(itemId)) itemEvents.set(itemId, []);
      itemEvents.get(itemId).push(event);
    }
  }
  for (const events of itemEvents.values()) events.sort(compareEvents);

  // Deepest negative balance on one item's timeline. When replaceId is given,
  // that document's event is swapped for `replacement` (or removed when null):
  // that is the "before this candidate" book, computed without rebuilding it.
  const worstDepth = (itemId, replaceId, replacement) => {
    const events = itemEvents.get(itemId) || [];
    let balance = 0;
    let deepest = 0;
    let inserted = !replacement;
    for (const event of events) {
      if (replaceId !== undefined && event.id === replaceId) continue;
      if (!inserted && compareEvents(replacement, event) < 0) {
        balance += replacement.delta;
        if (balance < deepest) deepest = balance;
        inserted = true;
      }
      balance += event.delta;
      if (balance < deepest) deepest = balance;
    }
    if (!inserted) {
      balance += replacement.delta;
      if (balance < deepest) deepest = balance;
    }
    return deepest;
  };
  const removeEvent = (itemId, documentId) => {
    const events = itemEvents.get(itemId);
    if (!events) return;
    const index = events.findIndex((event) => event.id === documentId);
    if (index >= 0) events.splice(index, 1);
  };
  const insertEvent = (itemId, event) => {
    if (!event) return;
    if (!itemEvents.has(itemId)) itemEvents.set(itemId, []);
    const events = itemEvents.get(itemId);
    let index = events.length;
    while (index > 0 && compareEvents(event, events[index - 1]) < 0) index -= 1;
    events.splice(index, 0, event);
  };

  for (const write of candidates) {
    const candidate = write.body;
    const storedRow = existing.get(`documents\u0000${candidate.id}`) || null;
    let original = null;
    if (storedRow) {
      try { original = JSON.parse(storedRow.body); } catch { original = null; }
      if (original && original.deletedAt) original = null;
    }
    // An unknown item is never skipped silently: its stock cannot be checked,
    // so the document cannot land until the item itself does.
    const unknownItem = (candidate.lines || []).some((line) => line && line.itemId && !items.has(line.itemId));
    let refused = unknownItem;
    const requested = aggregatedBaseQty3(candidate, items);
    const originalQty = original ? aggregatedBaseQty3(original, items) : new Map();
    if (!refused) {
      const itemIds = new Set([...requested.keys(), ...originalQty.keys()]);
      for (const itemId of itemIds) {
        const item = items.get(itemId);
        if (!item || item.tracksStock === false) continue;
        // Editing a stock-out document at or below its original quantity,
        // without moving it earlier, stays saveable in a legacy negative book.
        if (STOCK_OUT_TO_CUSTOMER.includes(candidate.type) && original
          && STOCK_OUT_TO_CUSTOMER.includes(original.type)
          && String(candidate.date || '') >= String(original.date || '')
          && (requested.get(itemId) || 0) <= (originalQty.get(itemId) || 0)) continue;
        const afterDepth = worstDepth(itemId);
        const beforeDepth = worstDepth(
          itemId,
          String(candidate.id),
          original ? eventFor(original, itemId, originalQty.get(itemId) || 0) : null,
        );
        const worsening = afterDepth < beforeDepth && afterDepth < 0;
        if (!worsening) continue;
        // A receipt edit/delete the user explicitly confirmed after the local
        // timeline warning (or a deliberate conflict restore) may land; an
        // oversell never carries an override.
        const receiptSide = !STOCK_OUT_TO_CUSTOMER.includes(candidate.type)
          || (original && !STOCK_OUT_TO_CUSTOMER.includes(original.type));
        if (receiptSide && (write.stockTimelineOverride === true || write.restore === true)) continue;
        refused = true;
        break;
      }
    }
    if (!refused) continue;
    write.result.status = 'rejected';
    write.result.reason = unknownItem ? 'unknown-item' : 'insufficient-stock';
    write.result.seq = null;
    writes.splice(writes.indexOf(write), 1);
    // The refused candidate leaves the book: later candidates in this batch
    // are judged against the book without it, exactly as before.
    if (original) documents.set(candidate.id, original);
    else documents.delete(candidate.id);
    const touched = new Set([...requested.keys(), ...originalQty.keys()]);
    for (const itemId of touched) {
      removeEvent(itemId, String(candidate.id));
      if (original) insertEvent(itemId, eventFor(original, itemId, originalQty.get(itemId) || 0));
    }
  }
}

/**
 * The stored push result. Current rows wrap the results with the counter
 * value the batch itself reached (`{v:2, counter, results}` with a
 * `seqOffset` per applied row), because the row is written inside the same
 * DB.batch as the records — before the assigned seqs can be read back —
 * and seq = counter - seqOffset reconstructs them exactly. Rows stored by
 * older builds are a plain results array and replay as they are.
 */
function parseStoredPushResult(text) {
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (Array.isArray(parsed)) return parsed;
  if (!parsed || !Array.isArray(parsed.results)) return [];
  const counter = Number(parsed.counter);
  return parsed.results.map((row) => {
    const { seqOffset, ...rest } = row;
    return {
      ...rest,
      seq: seqOffset === null || seqOffset === undefined || !Number.isFinite(counter)
        ? (rest.seq ?? null)
        : counter - seqOffset,
    };
  });
}

async function storedPushReplay(env, batchId, deviceId) {
  const replay = await dbFirst(env, 'SELECT result FROM push_batches WHERE id = ? AND device_id = ?', batchId, deviceId);
  return replay ? parseStoredPushResult(replay.result) : null;
}

function isUniqueConstraintError(error) {
  const message = String((error && error.message) || error || '');
  return /unique/i.test(message) && /constraint/i.test(message);
}

/**
 * Rejects, in place, every write whose document number already belongs to a
 * different stored document. Returns how many writes were removed.
 */
async function rejectDocumentClashes(env, workspaceId, writes) {
  const candidates = writes
    .filter((write) => write.docType && write.docNumber && write.division)
    .map((write) => ({ id: write.body.id, division: write.division, docType: write.docType, docNumber: write.docNumber }));
  if (!candidates.length) return 0;
  const clashes = await findDocumentClashes(env, workspaceId, candidates);
  let removed = 0;
  for (let index = writes.length - 1; index >= 0; index -= 1) {
    const write = writes[index];
    if (!write.docType || !write.docNumber || !write.division) continue;
    const clash = clashes.get(`${write.division}\u0000${write.docType}\u0000${write.docNumber}`);
    if (!clash || clash === write.body.id) continue;
    write.result.status = 'rejected';
    write.result.reason = 'duplicate-document-number';
    write.result.seq = null;
    writes.splice(index, 1);
    removed += 1;
  }
  return removed;
}

async function handlePush(env, request, actor, cors) {
  const raw = await request.text();
  if (raw.length > SYNC_LIMITS.maxPushBytes) throw new ApiError(413, 'payload-too-large', { maxBytes: SYNC_LIMITS.maxPushBytes });
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new ApiError(400, 'invalid-json');
  }
  // Same protocol guard as pull: an old build must never WRITE a record shape
  // it does not know. 426 tells the client to update, not to retry.
  requireProtocol(body);
  if (body.workspaceId && body.workspaceId !== actor.workspaceId) {
    throw new ApiError(409, 'workspace-mismatch', { serverWorkspaceId: actor.workspaceId });
  }
  if (await isLicenseLocked(env, actor.workspaceId)) throw new ApiError(403, 'license-locked');
  const batchId = typeof body.batchId === 'string' ? body.batchId.slice(0, 120) : '';
  if (!batchId) throw new ApiError(400, 'missing-batch-id');
  const changes = Array.isArray(body.changes) ? body.changes : null;
  if (!changes) throw new ApiError(400, 'missing-changes');
  if (changes.length > SYNC_LIMITS.maxChangesPerPush) {
    throw new ApiError(413, 'too-many-changes', { maxChanges: SYNC_LIMITS.maxChangesPerPush });
  }

  await housekeeping(env);

  // Idempotency: a replayed batch returns the stored result and touches nothing.
  const replay = await storedPushReplay(env, batchId, actor.device.id);
  if (replay) {
    return jsonResponse({ replay: true, results: replay, workspaceId: actor.workspaceId }, 200, cors);
  }

  const now = Date.now();
  const keys = [];
  const seenKeys = new Set();
  for (const change of changes) {
    if (change && typeof change.store === 'string' && typeof change.id === 'string') {
      const key = `${change.store}\u0000${change.id}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        keys.push({ store: change.store, id: change.id });
      }
    }
  }
  const existing = await loadExisting(env, actor.workspaceId, keys);

  const results = [];
  const writes = [];
  const conflicts = [];
  const seenNumbers = new Map();

  for (const change of changes) {
    const outcome = planChange({ change, actor, existing, now, seenNumbers });
    // A losing version is kept for the owner whether the incoming edit won or lost.
    if (outcome.conflict) conflicts.push(outcome.conflict);
    if (outcome.result) {
      results.push(outcome.result);
      continue;
    }
    writes.push(outcome.write);
    results.push(outcome.write.result);
    if (outcome.documentKey) seenNumbers.set(outcome.documentKey, outcome.write.body.id);
  }

  // Document numbers must be unique across the whole workspace, not only in this batch.
  await rejectDocumentClashes(env, actor.workspaceId, writes);

  await refuseOversoldSales(env, actor.workspaceId, writes, existing);

  // Records, conflicts and the push_batches replay row land in ONE atomic
  // DB.batch: a crash or dropped connection can no longer leave the writes
  // applied but the batch unrecorded (which made a retry reprocess instead
  // of replay). The stored result references the counter value inside the
  // same transaction — see parseStoredPushResult.
  //
  // A document number claimed by another device between the clash check
  // above and this batch makes the unique index refuse the whole batch.
  // That is one row's problem, not a 500: re-check clashes against the book
  // as it now stands, reject the clashing rows as duplicate-document-number,
  // re-judge stock without them, and retry the rest.
  for (let attempt = 0; ; attempt += 1) {
    const statements = [env.DB.prepare("INSERT OR IGNORE INTO counter (id, value) VALUES ('seq', 0)")];
    if (writes.length) {
      // One counter bump for the whole batch, then each record takes its own value:
      // (counter after bump) - (n - 1 - i) = base + 1 + i, so every seq is unique and
      // the write and its seq land in the same atomic D1 batch.
      statements.push(env.DB.prepare('UPDATE counter SET value = value + ? WHERE id = ?').bind(writes.length, 'seq'));
      writes.forEach((write, index) => {
        statements.push(env.DB.prepare(
          'INSERT INTO records (workspace_id, store, id, division, doc_type, doc_number, seq, rev, updated_at, deleted_at, device_id, body) ' +
            "VALUES (?, ?, ?, ?, ?, ?, (SELECT value FROM counter WHERE id = 'seq') - ?, ?, ?, ?, ?, ?) " +
            'ON CONFLICT(workspace_id, store, id) DO UPDATE SET division = excluded.division, doc_type = excluded.doc_type, ' +
            'doc_number = excluded.doc_number, seq = excluded.seq, rev = excluded.rev, updated_at = excluded.updated_at, ' +
            'deleted_at = excluded.deleted_at, device_id = excluded.device_id, body = excluded.body',
        ).bind(
          actor.workspaceId,
          write.store,
          write.body.id,
          write.division,
          write.docType,
          write.docNumber,
          writes.length - 1 - index,
          write.body.rev || 1,
          write.body.updatedAt,
          write.body.deletedAt || null,
          write.body.deviceId || actor.device.id,
          JSON.stringify(write.body),
        ));
      });
    }
    for (const conflict of conflicts) {
      statements.push(env.DB.prepare(
        'INSERT INTO conflicts (id, workspace_id, store, record_id, winning_body, winning_seq, winning_device, winning_updated_at, losing_body, losing_device, losing_updated_at, created_at, dismissed_at) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)',
      ).bind(
        conflict.id,
        actor.workspaceId,
        conflict.store,
        conflict.recordId,
        JSON.stringify(conflict.winningBody),
        conflict.winningSeq,
        conflict.winningDevice,
        conflict.winningUpdatedAt,
        JSON.stringify(conflict.losingBody),
        conflict.losingDevice,
        conflict.losingUpdatedAt,
        nowIso(),
      ));
    }
    const offsetByResult = new Map(writes.map((write, index) => [write.result, writes.length - 1 - index]));
    const storedResults = results.map((row) => ({
      store: row.store,
      id: row.id,
      status: row.status,
      // Applied rows get their seq from counter - seqOffset on replay;
      // every other row (rejected, conflict-lost) keeps the seq it has now.
      seq: offsetByResult.has(row) ? null : (row.seq ?? null),
      seqOffset: offsetByResult.has(row) ? offsetByResult.get(row) : null,
      reason: row.reason || null,
      serverVersion: row.serverVersion || null,
    }));
    statements.push(env.DB.prepare(
      'INSERT OR REPLACE INTO push_batches (id, workspace_id, device_id, created_at, result) VALUES (?, ?, ?, ?, '
        + '\'{"v":2,"counter":\' || (SELECT value FROM counter WHERE id = \'seq\') || \',"results":\' || ? || \'}\')',
    ).bind(batchId, actor.workspaceId, actor.device.id, nowIso(), JSON.stringify(storedResults)));
    try {
      await env.DB.batch(statements);
      break;
    } catch (error) {
      if (!isUniqueConstraintError(error) || attempt >= 3) throw error;
      // The same batch may have landed from a concurrent retry: replay it.
      const landed = await storedPushReplay(env, batchId, actor.device.id);
      if (landed) {
        return jsonResponse({ replay: true, results: landed, workspaceId: actor.workspaceId }, 200, cors);
      }
      const removed = await rejectDocumentClashes(env, actor.workspaceId, writes);
      if (!removed) throw error;
      await refuseOversoldSales(env, actor.workspaceId, writes, existing);
    }
  }

  // Read back the seq the server actually assigned to each applied record.
  if (writes.length) {
    const written = await loadExisting(env, actor.workspaceId, writes.map((write) => ({ store: write.store, id: write.body.id })));
    for (const write of writes) {
      const row = written.get(`${write.store}\u0000${write.body.id}`);
      if (row) write.result.seq = Number(row.seq);
    }
  }

  const compact = results.map((row) => ({ store: row.store, id: row.id, status: row.status, seq: row.seq, reason: row.reason || null, serverVersion: row.serverVersion || null }));
  return jsonResponse({ replay: false, results: compact, workspaceId: actor.workspaceId }, 200, cors);
}

/**
 * Decides what happens to ONE change. Returns either {result} (rejected or
 * conflict-lost: nothing is written) or {write, conflict, documentKey}.
 */
function planChange({ change, actor, existing, now, seenNumbers }) {
  const base = { store: change && change.store, id: change && change.id };
  const reject = (reason) => ({ result: { ...base, status: 'rejected', seq: null, reason } });
  if (!change || typeof change !== 'object') return reject('invalid-change');
  if (typeof change.store !== 'string' || !storeRule(change.store)) return reject('unknown-store');
  if (typeof change.id !== 'string' || !change.id) return reject('missing-id');
  const body = normalizeLegacyBody(change.store, change.body);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return reject('invalid-body');
  if (body.id !== change.id) return reject('id-mismatch');
  const validation = validateBody(change.store, body);
  if (!validation.ok) return reject(validation.reason);
  if (rowScope(change.store, body) === 'owner' && actor.user.role !== 'owner') return reject('owner-only');

  const baseSeq = Number.isInteger(change.baseSeq) && change.baseSeq > 0 ? change.baseSeq : 0;
  const stored = existing.get(`${change.store}\u0000${change.id}`) || null;

  // Clock skew: a device's stamp can never run more than five minutes ahead of us.
  let stamped = body;
  if (stamped.updatedAt && Date.parse(stamped.updatedAt) > now + SYNC_LIMITS.clockSkewMs) {
    stamped = { ...stamped, updatedAt: new Date(now + SYNC_LIMITS.clockSkewMs).toISOString() };
  }
  if (change.deleted === true && !stamped.deletedAt) stamped = { ...stamped, deletedAt: stamped.updatedAt || new Date(now).toISOString() };

  const incomingDeleted = Boolean(stamped.deletedAt);
  const wantsRestore = change.restore === true;

  if (stored) {
    let storedBody = null;
    try {
      storedBody = JSON.parse(stored.body);
    } catch {
      storedBody = null;
    }
    // A delete is only meaningful for a record this device actually saw. Without a base seq
    // the sender never pulled the row, so applying its tombstone would wipe a record it has
    // never read from every other device. A device that pulled and then deleted carries a
    // real base and passes.
    if (incomingDeleted && baseSeq === 0) return reject('delete-without-base');
    // Identity never changes, whatever the concurrency says — except where the table exempts
    // it (the settings singletons keep their createdAt free, everything else stays locked).
    if (storedBody) {
      const broken = immutableViolation(change.store, change.id, stamped, storedBody);
      if (broken) return reject(`immutable-field:${broken}`);
    }
    const sequential = Number(stored.seq) === baseSeq;
    // A tombstone is final. A device that still holds the old copy cannot resurrect a deleted
    // record by editing it: the delete stands, the edit becomes the losing side of a conflict,
    // and the owner gets it back only through an explicit restore (change.restore === true),
    // which is the same «استرجاع هذه النسخة» path the conflicts screen offers.
    const storedDeleted = Boolean(stored.deleted_at);
    const tombstoneBlocks = storedDeleted && !incomingDeleted && !wantsRestore;
    const incomingWins = !tombstoneBlocks && (sequential || wantsRestore || winsOver(stamped, stored));
    if (!incomingWins) {
      const winner = storedBody || {};
      const conflict = {
        id: randomId('conflict'),
        store: change.store,
        recordId: change.id,
        winningBody: winner,
        winningSeq: Number(stored.seq),
        winningDevice: stored.device_id,
        winningUpdatedAt: stored.updated_at,
        losingBody: stamped,
        losingDevice: stamped.deviceId || actor.device.id,
        losingUpdatedAt: stamped.updatedAt,
      };
      return {
        result: {
          ...base,
          status: 'conflict-lost',
          seq: Number(stored.seq),
          serverVersion: { body: winner, seq: Number(stored.seq), rev: Number(stored.rev), updatedAt: stored.updated_at, deletedAt: stored.deleted_at },
        },
        conflict,
      };
    }
    const conflict = sequential || !storedBody ? null : {
      id: randomId('conflict'),
      store: change.store,
      recordId: change.id,
      winningBody: stamped,
      winningSeq: null,
      winningDevice: stamped.deviceId || actor.device.id,
      winningUpdatedAt: stamped.updatedAt,
      losingBody: storedBody,
      losingDevice: stored.device_id,
      losingUpdatedAt: stored.updated_at,
    };
    const columns = documentColumns(change.store, stamped);
    const documentKey = columns.docType ? `${columns.division}\u0000${columns.docType}\u0000${columns.docNumber}` : null;
    if (documentKey && seenNumbers.has(documentKey) && seenNumbers.get(documentKey) !== stamped.id) {
      return reject('duplicate-document-number');
    }
    return {
      write: { store: change.store, body: stamped, stockTimelineOverride: change.stockTimelineOverride === true, restore: wantsRestore, ...columns, result: { ...base, status: sequential ? 'applied' : 'conflict-won', seq: null, reason: null } },
      conflict,
      documentKey,
    };
  }

  const columns = documentColumns(change.store, stamped);
  const documentKey = columns.docType ? `${columns.division}\u0000${columns.docType}\u0000${columns.docNumber}` : null;
  if (documentKey && seenNumbers.has(documentKey) && seenNumbers.get(documentKey) !== stamped.id) {
    return reject('duplicate-document-number');
  }
  return {
    write: { store: change.store, body: stamped, stockTimelineOverride: change.stockTimelineOverride === true, restore: wantsRestore, ...columns, result: { ...base, status: 'applied', seq: null, reason: null } },
    conflict: null,
    documentKey,
  };
}

/* ------------------------------------------------------------------ admin */

const USER_LIMIT = 5;

// Tables this Worker creates for itself on first use. backend/schema.sql keeps the same
// statements for a fresh install, but a running Worker must never depend on someone
// pasting SQL into the D1 console: the deploy is the code, nothing else.
const LAZY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS audit (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    actor_name TEXT NOT NULL,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    details TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS audit_workspace_created ON audit (workspace_id, created_at DESC)',
];

const schemaReady = new WeakMap();

function ensureSchema(env) {
  const key = env.DB;
  if (schemaReady.has(key)) return schemaReady.get(key);
  const work = (async () => {
    for (const statement of LAZY_SCHEMA) {
      await env.DB.prepare(statement).run();
    }
    try {
      await env.DB.prepare('ALTER TABLE users ADD COLUMN session_epoch INTEGER NOT NULL DEFAULT 0').run();
    } catch (error) {
      // already present: the column is added once and every later call lands here
    }
  })().catch((error) => {
    schemaReady.delete(key);
    throw error;
  });
  schemaReady.set(key, work);
  return work;
}

async function writeAudit(env, actor, action, targetType, targetId, details = {}) {
  await ensureSchema(env);
  await dbRun(
    env,
    'INSERT INTO audit (id, workspace_id, actor_user_id, actor_name, action, target_type, target_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    randomId('audit'), actor.workspaceId, actor.user.id,
    (actor.user && (actor.user.displayName || actor.user.username)) || '', action,
    targetType, targetId, JSON.stringify(details), nowIso(),
  );
}

async function pinIterations(env) {
  return Math.min(
    Math.max(Number.isInteger(env.PIN_ITERATIONS) ? env.PIN_ITERATIONS : Number(env.PIN_ITERATIONS) || SYNC_LIMITS.pinIterations, 10000),
    SYNC_LIMITS.pinIterations,
  );
}

async function handleAdmin(env, request, actor, cors, url) {
  requireOwner(actor);
  const parts = url.pathname.split('/').filter(Boolean); // ['admin', 'devices', ':id', 'revoke']

  if (parts[1] === 'devices' && parts.length === 2 && request.method === 'GET') {
    const rows = await dbAll(
      env,
      'SELECT id, code, label, created_at, last_seen_at, revoked_at, user_id FROM devices WHERE workspace_id = ? ORDER BY code ASC',
      actor.workspaceId,
    );
    return jsonResponse({
      devices: rows.map((row) => ({
        id: row.id,
        code: row.code,
        label: row.label,
        createdAt: row.created_at,
        lastSeenAt: row.last_seen_at,
        revokedAt: row.revoked_at,
        userId: row.user_id,
        current: row.id === actor.device.id,
      })),
    }, 200, cors);
  }

  if (parts[1] === 'devices' && parts.length === 4 && parts[3] === 'revoke' && request.method === 'POST') {
    const target = await dbFirst(env, 'SELECT * FROM devices WHERE id = ? AND workspace_id = ?', parts[2], actor.workspaceId);
    if (!target) throw new ApiError(404, 'device-not-found');
    await dbRun(env, 'UPDATE devices SET revoked_at = ? WHERE id = ?', nowIso(), target.id);
    return jsonResponse({ ok: true, deviceId: target.id, revokedAt: nowIso() }, 200, cors);
  }

  if (parts[1] === 'sign-out-all' && parts.length === 2 && request.method === 'POST') {
    await ensureSchema(env);
    await ensureRenewalSchema(env);
    const now = nowIso();
    await dbRun(env, 'UPDATE users SET session_epoch = session_epoch + 1, updated_at = ? WHERE id = ?', now, actor.user.id);
    await dbRun(env, 'DELETE FROM device_renewals WHERE workspace_id = ?', actor.workspaceId);
    await writeAudit(env, actor, 'user.sign-out-all', 'user', actor.user.id, {});
    return jsonResponse({ ok: true, signedOutAt: now }, 200, cors);
  }

  if (parts[1] === 'devices' && parts.length === 3 && request.method === 'PATCH') {
    const body = await readJson(request);
    const label = String(body.label || '').trim().slice(0, 60);
    if (!label) throw new ApiError(400, 'missing-label');
    const target = await dbFirst(env, 'SELECT * FROM devices WHERE id = ? AND workspace_id = ?', parts[2], actor.workspaceId);
    if (!target) throw new ApiError(404, 'device-not-found');
    await dbRun(env, 'UPDATE devices SET label = ? WHERE id = ?', label, target.id);
    return jsonResponse({ ok: true, deviceId: target.id, label }, 200, cors);
  }

  if (parts[1] === 'conflicts' && parts.length === 2 && request.method === 'GET') {
    const rows = await dbAll(
      env,
      'SELECT * FROM conflicts WHERE workspace_id = ? AND dismissed_at IS NULL ORDER BY created_at DESC LIMIT 200',
      actor.workspaceId,
    );
    return jsonResponse({
      conflicts: rows.map((row) => ({
        id: row.id,
        store: row.store,
        recordId: row.record_id,
        winningBody: safeParse(row.winning_body),
        winningSeq: row.winning_seq,
        winningDevice: row.winning_device,
        winningUpdatedAt: row.winning_updated_at,
        losingBody: safeParse(row.losing_body),
        losingDevice: row.losing_device,
        losingUpdatedAt: row.losing_updated_at,
        createdAt: row.created_at,
      })),
    }, 200, cors);
  }

  if (parts[1] === 'conflicts' && parts.length === 4 && parts[3] === 'dismiss' && request.method === 'POST') {
    const target = await dbFirst(env, 'SELECT * FROM conflicts WHERE id = ? AND workspace_id = ?', parts[2], actor.workspaceId);
    if (!target) throw new ApiError(404, 'conflict-not-found');
    await dbRun(env, 'UPDATE conflicts SET dismissed_at = ? WHERE id = ?', nowIso(), target.id);
    return jsonResponse({ ok: true, conflictId: target.id }, 200, cors);
  }

  // «إغلاق الكل» from the conflicts screen: the same effect as dismissing each card, one
  // request. Only the rows named are touched, and only their dismissed_at — never a record.
  if (parts[1] === 'conflicts' && parts.length === 3 && parts[2] === 'dismiss' && request.method === 'POST') {
    const body = await readJson(request);
    const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map((id) => String(id || '')).filter(Boolean))] : [];
    if (!ids.length) throw new ApiError(400, 'missing-ids');
    if (ids.length > 500) throw new ApiError(400, 'too-many-ids');
    const dismissedAt = nowIso();
    let dismissed = 0;
    for (const id of ids) {
      const target = await dbFirst(
        env,
        'SELECT id FROM conflicts WHERE id = ? AND workspace_id = ? AND dismissed_at IS NULL',
        id,
        actor.workspaceId,
      );
      if (!target) continue;
      await dbRun(env, 'UPDATE conflicts SET dismissed_at = ? WHERE id = ?', dismissedAt, target.id);
      dismissed += 1;
    }
    return jsonResponse({ ok: true, dismissed }, 200, cors);
  }

  if (parts[1] === 'users' && parts.length === 2 && request.method === 'GET') {
    const rows = await dbAll(env, 'SELECT * FROM users WHERE workspace_id = ? ORDER BY created_at ASC', actor.workspaceId);
    const devices = await dbAll(
      env,
      'SELECT user_id, COUNT(*) AS n, MAX(last_seen_at) AS last_seen FROM devices WHERE workspace_id = ? AND revoked_at IS NULL GROUP BY user_id',
      actor.workspaceId,
    );
    const byUser = new Map(devices.map((row) => [row.user_id, row]));
    return jsonResponse({
      limit: USER_LIMIT,
      users: rows.map((row) => {
        const seen = byUser.get(row.id);
        const permissions = safeParse(row.permissions) || {};
        return {
          id: row.id,
          username: row.username,
          displayName: row.display_name,
          active: Number(row.active) === 1,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          mustChangePin: !!permissions.mustChangePin,
          deviceCount: seen ? Number(seen.n) : 0,
          lastSeenAt: seen ? seen.last_seen : null,
          current: row.id === actor.user.id,
        };
      }),
    }, 200, cors);
  }

  if (parts[1] === 'users' && parts.length === 2 && request.method === 'POST') {
    const body = await readJson(request);
    if (!validateUsername(body.username)) throw new ApiError(400, 'invalid-username');
    if (!validatePin(body.pin)) throw new ApiError(400, 'pin-too-short', { minLength: SYNC_LIMITS.pinMinLength });
    const displayName = String(body.displayName || body.username).trim().slice(0, 80) || String(body.username).trim();
    const count = await dbFirst(env, 'SELECT COUNT(*) AS n FROM users WHERE workspace_id = ?', actor.workspaceId);
    if (count && Number(count.n) >= USER_LIMIT) throw new ApiError(409, 'user-limit', { limit: USER_LIMIT });
    const key = usernameKey(body.username);
    const clash = await dbFirst(env, 'SELECT id FROM users WHERE username_key = ?', key);
    if (clash) throw new ApiError(409, 'username-taken');
    const iterations = await pinIterations(env);
    const salt = randomBase64(16);
    const hash = await pbkdf2(body.pin, salt, iterations);
    const userId = randomId('user');
    const createdAt = nowIso();
    await dbRun(
      env,
      'INSERT INTO users (id, workspace_id, username, username_key, display_name, role, pin_salt, pin_hash, pin_iterations, permissions, active, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)',
      userId, actor.workspaceId, String(body.username).trim(), key, displayName, 'member', salt, hash, iterations,
      JSON.stringify({ all: true }), createdAt, createdAt,
    );
    await writeAudit(env, actor, 'user.create', 'user', userId, { username: String(body.username).trim(), displayName });
    return jsonResponse({
      user: { id: userId, username: String(body.username).trim(), displayName, active: true, mustChangePin: false, createdAt },
    }, 201, cors);
  }

  if (parts[1] === 'users' && parts.length === 3 && request.method === 'PATCH') {
    const target = await dbFirst(env, 'SELECT * FROM users WHERE id = ? AND workspace_id = ?', parts[2], actor.workspaceId);
    if (!target) throw new ApiError(404, 'user-not-found');
    const body = await readJson(request);
    const sets = [];
    const params = [];
    const audit = {};
    if (body.displayName !== undefined) {
      const displayName = String(body.displayName || '').trim().slice(0, 80);
      if (!displayName) throw new ApiError(400, 'missing-display-name');
      sets.push('display_name = ?');
      params.push(displayName);
      audit.displayName = displayName;
    }
    if (body.active !== undefined) {
      const active = body.active ? 1 : 0;
      if (!active && Number(target.active) === 1) {
        const others = await dbFirst(
          env,
          'SELECT COUNT(*) AS n FROM users WHERE workspace_id = ? AND active = 1 AND id <> ?',
          actor.workspaceId, target.id,
        );
        if (!others || Number(others.n) === 0) throw new ApiError(409, 'last-active-user');
      }
      sets.push('active = ?');
      params.push(active);
      audit.active = !!active;
    }
    if (body.pin !== undefined) {
      if (!validatePin(body.pin)) throw new ApiError(400, 'pin-too-short', { minLength: SYNC_LIMITS.pinMinLength });
      const iterations = await pinIterations(env);
      const salt = randomBase64(16);
      const hash = await pbkdf2(body.pin, salt, iterations);
      const permissions = { ...(safeParse(target.permissions) || {}), mustChangePin: true };
      sets.push('pin_salt = ?', 'pin_hash = ?', 'pin_iterations = ?', 'permissions = ?');
      params.push(salt, hash, iterations, JSON.stringify(permissions));
      audit.pinReset = true;
    }
    if (!sets.length) throw new ApiError(400, 'nothing-to-change');
    sets.push('updated_at = ?');
    params.push(nowIso(), target.id);
    await dbRun(env, `UPDATE users SET ${sets.join(', ')} WHERE id = ?`, ...params);
    await writeAudit(env, actor, body.pin !== undefined ? 'user.reset-pin' : 'user.update', 'user', target.id, audit);
    return jsonResponse({ ok: true, userId: target.id, changed: audit }, 200, cors);
  }

  if (parts[1] === 'export' && parts.length === 2 && request.method === 'GET') {
    const rows = await dbAll(
      env,
      'SELECT store, id, division, seq, rev, updated_at, deleted_at, device_id, body FROM records WHERE workspace_id = ? ORDER BY store ASC, id ASC',
      actor.workspaceId,
    );
    const counts = {};
    const records = rows.map((row) => {
      counts[row.store] = (counts[row.store] || 0) + 1;
      return {
        store: row.store,
        id: row.id,
        seq: Number(row.seq),
        rev: Number(row.rev),
        updatedAt: row.updated_at,
        deletedAt: row.deleted_at,
        deviceId: row.device_id,
        body: safeParse(row.body),
      };
    });
    return jsonResponse({
      format: 'nomo-server-export',
      formatVersion: 1,
      workspaceId: actor.workspaceId,
      createdAt: nowIso(),
      counts,
      records,
    }, 200, cors, { 'content-disposition': `attachment; filename="nomo-server-export-${nowIso().slice(0, 10)}.json"` });
  }

  throw new ApiError(404, 'not-found');
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function readJson(request) {
  const raw = await request.text();
  if (!raw) return {};
  if (raw.length > SYNC_LIMITS.maxPushBytes) throw new ApiError(413, 'payload-too-large');
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ApiError(400, 'invalid-json');
    return parsed;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, 'invalid-json');
  }
}

/* --------------------------------------------------------- device pairing */

const PAIR_SECONDS = 300;
const PAIR_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS device_pairs (
    workspace_id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL,
    issuer_device_id TEXT NOT NULL, user_version TEXT NOT NULL, expires_at INTEGER NOT NULL, device_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS device_pair_limits (
    key TEXT PRIMARY KEY, window INTEGER NOT NULL, attempts INTEGER NOT NULL
  )`,
];
const pairSchemaReady = new WeakMap();

function ensurePairSchema(env) {
  const db = env.DB;
  if (!pairSchemaReady.has(db)) {
    const ready = db.batch(PAIR_SCHEMA.map((sql) => db.prepare(sql))).catch((error) => {
      pairSchemaReady.delete(db);
      throw error;
    });
    pairSchemaReady.set(db, ready);
  }
  return pairSchemaReady.get(db);
}

function newPairCode() {
  // Rejection sampling avoids bias even when the code begins with zero.
  const bytes = new Uint8Array(5);
  let value;
  do {
    crypto.getRandomValues(bytes);
    value = bytes.reduce((n, byte) => n * 256 + byte, 0);
  } while (value >= 109 * 10000000000);
  return String(value % 10000000000).padStart(10, '0');
}

function pairDigest(env, value) {
  return hmacSign(requireTokenSecret(env), `nomo-pair-v1:${value}`);
}

// Do not offer pairing from accounts or devices that can no longer authenticate.
const PAIR_AUTH = `d.workspace_id = u.workspace_id AND d.user_id = u.id
  AND d.revoked_at IS NULL AND u.role = 'owner' AND u.active = 1
  AND CASE WHEN json_valid(u.permissions) THEN COALESCE(json_extract(u.permissions, '$.mustChangePin'), 0) = 0 ELSE 0 END`;

async function handlePairIssue(env, actor, cors) {
  requireOwner(actor);
  if (actor.user.permissions.mustChangePin) throw new ApiError(403, 'pair-pin-change-required');
  await ensurePairSchema(env);
  const code = newPairCode();
  const digest = await pairDigest(env, `code:${code}`);
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = Math.min(actor.sessionExpiresAt, now + PAIR_SECONDS);
  const result = await dbRun(env, `INSERT INTO device_pairs (workspace_id, digest, user_id, issuer_device_id, user_version, expires_at, device_id)
    SELECT u.workspace_id, ?, u.id, d.id, u.updated_at, ?, NULL FROM users u JOIN devices d ON d.id = ?
    WHERE u.id = ? AND u.workspace_id = ? AND ${PAIR_AUTH}
      AND u.updated_at <= ? AND unixepoch() < ?
    ON CONFLICT(workspace_id) DO UPDATE SET digest = excluded.digest, user_id = excluded.user_id,
      issuer_device_id = excluded.issuer_device_id, user_version = excluded.user_version, expires_at = excluded.expires_at, device_id = NULL`,
  digest, expiresAt, actor.device.id, actor.user.id, actor.workspaceId, new Date(actor.authenticatedAt).toISOString(), expiresAt);
  if (!result.meta?.changes) throw new ApiError(403, 'pair-sign-in-required');
  return jsonResponse({ code, expiresAt: new Date(expiresAt * 1000).toISOString(), expiresInSeconds: expiresAt - now }, 201, cors);
}

async function reservePairAttempt(env, key, window, limit) {
  return dbFirst(env, `INSERT INTO device_pair_limits (key, window, attempts) VALUES (?, ?, 1)
    ON CONFLICT(key) DO UPDATE SET window = excluded.window,
      attempts = CASE WHEN device_pair_limits.window < excluded.window THEN 1 ELSE attempts + 1 END
    WHERE device_pair_limits.window < excluded.window OR (device_pair_limits.window = excluded.window AND attempts < ?)
    RETURNING attempts`, key, window, limit);
}

async function handlePairRedeem(env, request, cors) {
  const body = await readJson(request);
  if (typeof body.code !== 'string' || !/^[0-9]{10}$/.test(body.code)) throw new ApiError(400, 'pair-format');
  await ensurePairSchema(env);
  const now = Math.floor(Date.now() / 1000);
  const window = Math.floor(now / PAIR_SECONDS);
  const retryAfterSeconds = PAIR_SECONDS - (now % PAIR_SECONDS);
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  // Fixed-size global window bounds distributed guessing. Check it before creating any
  // per-IP rows, so arbitrary senders cannot grow this table without bound in a window.
  if (!(await reservePairAttempt(env, 'global', window, 120))) {
    throw new ApiError(429, 'pair-throttled', { retryAfterSeconds });
  }
  const ipKey = await pairDigest(env, `ip:${ip}`);
  if (!(await reservePairAttempt(env, ipKey, window, 8))) {
    throw new ApiError(429, 'pair-throttled', { retryAfterSeconds });
  }
  await dbRun(env, 'DELETE FROM device_pair_limits WHERE window < ?', window - 1);
  const digest = await pairDigest(env, `code:${body.code}`);
  const eligible = `FROM device_pairs p JOIN users u ON u.id = p.user_id AND u.workspace_id = p.workspace_id
    JOIN devices d ON d.id = p.issuer_device_id
    WHERE p.digest = ? AND p.device_id IS NULL AND p.expires_at > unixepoch()
      AND p.user_version = u.updated_at AND ${PAIR_AUTH}`;
  const pair = await dbFirst(env, `SELECT u.id, u.workspace_id, u.username, u.display_name, u.role, u.pin_salt, u.session_epoch ${eligible}`, digest);
  if (!pair) throw new ApiError(401, 'pair-invalid');
  await ensureSchema(env);
  const deviceId = randomId('device');
  const issued = await issueToken(env, { userId: pair.id, deviceId, workspaceId: pair.workspace_id,
    credentialVersion: await pinVersion(env, pair.pin_salt, pair.session_epoch) });
  const label = 'جهاز مرتبط';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const code = await nextDeviceCode(env, pair.workspace_id);
    const stamp = nowIso();
    const [inserted] = await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO devices (id, workspace_id, user_id, code, label, created_at, last_seen_at, revoked_at)
        SELECT ?, u.workspace_id, u.id, ?, ?, ?, ?, NULL ${eligible}`).bind(deviceId, code, label, stamp, stamp, digest),
      env.DB.prepare(`UPDATE device_pairs SET device_id = ? WHERE digest = ? AND device_id IS NULL
        AND EXISTS (SELECT 1 FROM devices WHERE id = ? AND workspace_id = device_pairs.workspace_id AND user_id = device_pairs.user_id)`).bind(deviceId, digest, deviceId),
      env.DB.prepare(`INSERT INTO audit (id, workspace_id, actor_user_id, actor_name, action, target_type, target_id, details, created_at)
        SELECT ?, p.workspace_id, p.user_id, ?, 'device.pair', 'device', ?, '{}', ?
        FROM device_pairs p WHERE p.digest = ? AND p.device_id = ?`).bind(randomId('audit'), pair.display_name, deviceId, stamp, digest, deviceId),
    ]);
    if (inserted.meta?.changes) {
      return jsonResponse({ ok: true, workspaceId: pair.workspace_id,
        user: { id: pair.id, username: pair.username, displayName: pair.display_name, role: pair.role },
        device: { id: deviceId, code, label }, ...issued }, 200, cors);
    }
    if (!(await dbFirst(env, `SELECT 1 AS usable ${eligible}`, digest))) throw new ApiError(401, 'pair-invalid');
  }
  throw new ApiError(409, 'pair-unavailable');
}


/* ------------------------------------------------------------------ licence */

// The owner can switch a workspace to read-only from his own side. One row per workspace;
// no row at all means a fully licensed app, which is the default and the ordinary case, so
// an active licence adds nothing to the wire and nothing to the screen.
const licenseSchemaReady = new WeakMap();

function ensureLicenseSchema(env) {
  const db = env.DB;
  if (!licenseSchemaReady.has(db)) {
    const ready = db.prepare(`CREATE TABLE IF NOT EXISTS workspace_license (
      workspace_id TEXT PRIMARY KEY, locked INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
    )`).run().catch((error) => { licenseSchemaReady.delete(db); throw error; });
    licenseSchemaReady.set(db, ready);
  }
  return licenseSchemaReady.get(db);
}

async function isLicenseLocked(env, workspaceId) {
  await ensureLicenseSchema(env);
  const row = await dbFirst(env, 'SELECT locked FROM workspace_license WHERE workspace_id = ?', workspaceId);
  return Boolean(row && Number(row.locked) === 1);
}

/* ----------------------------------------------------- trusted-device renewal */

// An actively used paired device never has to re-enter the PIN: the idle window slides
// forward on every renewal, and there is no absolute lifetime. Revocation, a PIN change
// and the owner's sign-out-all remain the ways a device loses this.
const RENEW_IDLE_SECONDS = 180 * 86400;
const RENEW_MAX_SECONDS = 100 * 365 * 86400;
const renewalSchemaReady = new WeakMap();

function ensureRenewalSchema(env) {
  const db = env.DB;
  if (!renewalSchemaReady.has(db)) {
    const ready = db.prepare(`CREATE TABLE IF NOT EXISTS device_renewals (
      device_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, user_id TEXT NOT NULL,
      digest TEXT NOT NULL, credential_version TEXT NOT NULL, idle_until INTEGER NOT NULL,
      hard_until INTEGER NOT NULL, prev_digest TEXT, prev_until INTEGER NOT NULL DEFAULT 0
    )`).run().catch((error) => { renewalSchemaReady.delete(db); throw error; });
    renewalSchemaReady.set(db, ready);
  }
  return renewalSchemaReady.get(db);
}

function renewalSecret(body) {
  if (typeof body.secret !== 'string' || !/^[0-9a-f]{64}$/.test(body.secret)) throw new ApiError(400, 'invalid-renewal-request');
  return body.secret;
}

function pinVersion(env, salt, epoch = 0) {
  // The epoch is what «sign out all devices» bumps: it invalidates every access token
  // and every renewal credential at once, without touching the PIN itself.
  return hmacSign(requireTokenSecret(env), `nomo-credential-v1:${salt}:${Number(epoch) || 0}`);
}

function newRenewalSecret() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function renewalDigest(env, secret, deviceId) {
  return hmacSign(requireTokenSecret(env), `nomo-renewal-v1:${deviceId}:${secret}`);
}

const RENEW_ELIGIBLE = `d.workspace_id = u.workspace_id AND d.user_id = u.id
  AND d.revoked_at IS NULL AND u.active = 1 AND u.pin_salt = ?
  AND CASE WHEN json_valid(u.permissions) THEN COALESCE(json_extract(u.permissions, '$.mustChangePin'), 0) = 0 ELSE 0 END`;

async function handleRenewEnroll(env, request, actor, cors) {
  await ensureSchema(env);
  const secret = renewalSecret(await readJson(request));
  if (actor.user.permissions.mustChangePin) throw new ApiError(403, 'renewal-reauth-required');
  await ensureRenewalSchema(env);
  const now = Math.floor(Date.now() / 1000);
  const version = await pinVersion(env, actor.credentialSalt, actor.credentialEpoch);
  const digest = await renewalDigest(env, secret, actor.device.id);
  // A valid, current PIN-derived access token may provision renewal. A token obtained
  // by renewal may only retry registering the same credential (e.g. a lost response),
  // not reset the hard lifetime or replace the secret without another sign-in.
  const row = await dbFirst(env, `INSERT INTO device_renewals
    (device_id, workspace_id, user_id, digest, credential_version, idle_until, hard_until)
    SELECT d.id, u.workspace_id, u.id, ?, ?, ?, ? FROM users u JOIN devices d ON d.id = ?
    WHERE u.id = ? AND u.workspace_id = ? AND ${RENEW_ELIGIBLE} AND unixepoch() < ?
      AND (? OR u.updated_at <= ?)
      AND (NOT ? OR EXISTS (SELECT 1 FROM device_renewals old WHERE old.device_id = d.id
        AND old.digest = ? AND old.credential_version = ?))
    ON CONFLICT(device_id) DO UPDATE SET
      digest = excluded.digest, credential_version = excluded.credential_version,
      idle_until = CASE WHEN device_renewals.digest = excluded.digest AND device_renewals.credential_version = excluded.credential_version
        THEN device_renewals.idle_until ELSE excluded.idle_until END,
      hard_until = CASE WHEN device_renewals.digest = excluded.digest AND device_renewals.credential_version = excluded.credential_version
        THEN device_renewals.hard_until ELSE excluded.hard_until END
    WHERE (NOT ? OR (device_renewals.digest = excluded.digest AND device_renewals.credential_version = excluded.credential_version))
      AND device_renewals.workspace_id = excluded.workspace_id AND device_renewals.user_id = excluded.user_id
    RETURNING idle_until, hard_until`, digest, version, now + RENEW_IDLE_SECONDS, now + RENEW_MAX_SECONDS,
  actor.device.id, actor.user.id, actor.workspaceId, actor.credentialSalt, actor.sessionExpiresAt,
  Number(actor.credentialBound), new Date(actor.authenticatedAt).toISOString(),
  Number(actor.credentialBound), digest, version, Number(actor.credentialBound));
  if (!row || row.idle_until <= now || row.hard_until <= now) throw new ApiError(401, 'renewal-reauth-required');
  return renewalResponse(env, { workspaceId: actor.workspaceId, userId: actor.user.id, deviceId: actor.device.id,
    username: actor.user.username, version, idleUntil: row.idle_until, hardUntil: row.hard_until }, cors);
}

function renewalDate(seconds) {
  return new Date(seconds * 1000).toISOString();
}

async function renewalResponse(env, { workspaceId, userId, deviceId, username, version, idleUntil, hardUntil, secret }, cors) {
  const issued = await issueToken(env, { userId, deviceId, workspaceId, credentialVersion: version,
    maxExpiresAt: Math.min(idleUntil, hardUntil), renewal: true });
  return jsonResponse({ ...issued, workspaceId, userId, deviceId, username,
    ...(secret ? { secret } : {}),
    renewalExpiresAt: renewalDate(Math.min(idleUntil, hardUntil)) }, 200, cors);
}

async function handleRenew(env, request, cors) {
  await ensureSchema(env);
  const body = await readJson(request);
  const secret = renewalSecret(body);
  if (typeof body.deviceId !== 'string' || !body.deviceId || body.deviceId.length > 120) throw new ApiError(400, 'invalid-renewal-request');
  await ensureRenewalSchema(env);
  const digest = await renewalDigest(env, secret, body.deviceId);
  const row = await dbFirst(env, `SELECT r.*, u.pin_salt, u.username, u.session_epoch, d.revoked_at FROM device_renewals r
    JOIN devices d ON d.id = r.device_id AND d.user_id = r.user_id AND d.workspace_id = r.workspace_id
    JOIN users u ON u.id = r.user_id AND u.workspace_id = r.workspace_id
    WHERE r.device_id = ? AND (r.digest = ? OR (r.prev_digest = ? AND r.prev_until > unixepoch())) AND u.active = 1`,
    body.deviceId, digest, digest);
  if (!row) throw new ApiError(401, 'renewal-reauth-required');
  if (row.revoked_at) throw new ApiError(403, 'device-revoked');
  const version = await pinVersion(env, row.pin_salt, row.session_epoch);
  if (!timingSafeEqual(version, row.credential_version)) throw new ApiError(401, 'renewal-reauth-required');
  // Validate again in the same DB statement that extends the idle window, including revocation
  // and credential rotation races. Only the pinned, unexpired credential can mint access.
  // Every renewal rotates the secret. The one it replaces stays valid for ten minutes, so a
  // response lost on the way back cannot lock the device out; the device then retries with it.
  const nextSecret = newRenewalSecret();
  const nextDigest = await renewalDigest(env, nextSecret, row.device_id);
  const renewed = await dbFirst(env, `UPDATE device_renewals AS r
    SET digest = ?, prev_digest = r.digest, prev_until = unixepoch() + 600,
        idle_until = min(hard_until, unixepoch() + ?)
    WHERE r.device_id = ? AND (r.digest = ? OR (r.prev_digest = ? AND r.prev_until > unixepoch()))
      AND r.credential_version = ? AND r.idle_until > unixepoch()
      AND r.hard_until > unixepoch() AND EXISTS (
        SELECT 1 FROM users u JOIN devices d ON d.id = r.device_id
        WHERE u.id = r.user_id AND u.workspace_id = r.workspace_id AND ${RENEW_ELIGIBLE}
      ) RETURNING idle_until, hard_until`,
    nextDigest, RENEW_IDLE_SECONDS, row.device_id, digest, digest, version, row.pin_salt);
  if (!renewed) throw new ApiError(401, 'renewal-reauth-required');
  return renewalResponse(env, { workspaceId: row.workspace_id, userId: row.user_id, deviceId: row.device_id,
    username: row.username, version, idleUntil: renewed.idle_until, hardUntil: renewed.hard_until,
    secret: nextSecret }, cors);
}

/* ----------------------------------------------------------------- router */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(env, request);
    if (!cors.ok) {
      return new Response(JSON.stringify({ error: 'origin-not-allowed', serverTime: nowIso() }), {
        status: 403,
        headers: { 'content-type': JSON_TYPE, 'cache-control': 'no-store' },
      });
    }
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...cors.headers, 'cache-control': 'no-store' } });
    }
    try {
      if (!env.DB) throw new ApiError(500, 'd1-binding-missing');
      if (url.pathname === '/health') {
        return jsonResponse({
          ok: true,
          service: 'nomo-sync',
          version: WORKER_VERSION,
          protocolVersion: SYNC_LIMITS.protocolVersion,
          minClientProtocol: SYNC_LIMITS.minClientProtocol,
        }, 200, cors);
      }
      if (url.pathname === '/setup' && request.method === 'POST') {
        return await handleSetup(env, request, cors);
      }
      if (url.pathname === '/auth/login' && request.method === 'POST') {
        return await handleLogin(env, request, cors);
      }
      if (url.pathname === '/auth/change-pin' && request.method === 'POST') {
        const actor = await loadActor(env, request);
        return await handleChangePin(env, request, actor, cors);
      }
      if (url.pathname === '/auth/pair/issue' && request.method === 'POST') {
        return await handlePairIssue(env, await loadActor(env, request), cors);
      }
      if (url.pathname === '/auth/pair/redeem' && request.method === 'POST') {
        return await handlePairRedeem(env, request, cors);
      }
      if (url.pathname === '/auth/renew/enroll' && request.method === 'POST') {
        return await handleRenewEnroll(env, request, await loadActor(env, request), cors);
      }
      if (url.pathname === '/auth/renew' && request.method === 'POST') {
        return await handleRenew(env, request, cors);
      }
      if (url.pathname === '/me' && request.method === 'GET') {
        const actor = await loadActor(env, request);
        const me = {
          user: actor.user,
          device: actor.device,
          workspaceId: actor.workspaceId,
          protocolVersion: SYNC_LIMITS.protocolVersion,
          minClientProtocol: SYNC_LIMITS.minClientProtocol,
        };
        if (await isLicenseLocked(env, actor.workspaceId)) me.license = 'locked';
        return jsonResponse(me, 200, cors);
      }
      if (url.pathname === '/sync/pull' && request.method === 'POST') {
        const actor = await loadActor(env, request);
        return await handlePull(env, request, actor, cors);
      }
      if (url.pathname === '/sync/push' && request.method === 'POST') {
        const actor = await loadActor(env, request);
        return await handlePush(env, request, actor, cors);
      }
      if (url.pathname.startsWith('/admin/')) {
        const actor = await loadActor(env, request);
        return await handleAdmin(env, request, actor, cors, url);
      }
      throw new ApiError(404, 'not-found');
    } catch (error) {
      return errorResponse(error, cors);
    }
  },
};
