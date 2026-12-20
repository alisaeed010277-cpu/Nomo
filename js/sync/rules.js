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
  createdAt: 'date',
  updatedAt: 'date',
  createdBy: 'string',
  updatedBy: 'string',
  deviceId: 'string',
  deletedAt: 'date|null',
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
      creditLimit: 'money|null',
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
      defaultSalePrice: 'money|null',
      defaultCost: 'money|null',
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
      paidNow: 'money|null',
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
      amount: 'money',
      discount: 'money|null',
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
      amount: 'money',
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
      amount: 'money',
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
      amount: 'money',
      dayOfMonth: 'int',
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
      at: 'date',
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
  date: (value) => typeof value === 'string' && value.length <= 40 && /^\d{4}-\d{2}-\d{2}/.test(value),
  int: (value) => Number.isInteger(value) && Math.abs(value) <= SYNC_LIMITS.maxMoney,
  money: (value) => Number.isInteger(value) && Math.abs(value) <= SYNC_LIMITS.maxMoney,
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
    && (row.itemId === null || TYPE_CHECKS.id(row.itemId))
    && Number.isInteger(row.index)
    && Number.isInteger(row.qty3) && row.qty3 > 0
    && (row.unit === undefined || row.unit === null || (typeof row.unit === 'string' && row.unit.length <= 60))
    && Number.isInteger(row.unitPrice)
    && (row.discountType === undefined || row.discountType === 'amount' || row.discountType === 'percent')
    && (row.discountValue === undefined || row.discountValue === null || Number.isInteger(row.discountValue))
    && (row.lotNo === undefined || row.lotNo === null || (typeof row.lotNo === 'string' && row.lotNo.length <= 120))
    && (row.expiry === undefined || row.expiry === null || (typeof row.expiry === 'string' && row.expiry.length <= 40))
    && (row.sourceLineIndex === undefined || row.sourceLineIndex === null || Number.isInteger(row.sourceLineIndex))),
  allocations: (value) => Array.isArray(value) && value.length <= 300 && value.every((row) => isPlainObject(row)
    && TYPE_CHECKS.id(row.documentId) && Number.isInteger(row.amount)),
  cheque: (value) => isPlainObject(value)
    && (value.number === undefined || value.number === null || (typeof value.number === 'string' && value.number.length <= 60))
    && (value.bankName === undefined || value.bankName === null || (typeof value.bankName === 'string' && value.bankName.length <= 120))
    && typeof value.dueDate === 'string' && value.dueDate.length <= 40
    && ['pending', 'cleared', 'bounced', 'cancelled'].indexOf(value.status) !== -1
    && (value.statusDate === undefined || value.statusDate === null || (typeof value.statusDate === 'string' && value.statusDate.length <= 40))
    && (value.clearedAccountId === undefined || value.clearedAccountId === null || TYPE_CHECKS.id(value.clearedAccountId)),
  invoiceDiscount: (value) => isPlainObject(value)
    && (value.type === 'amount' || value.type === 'percent')
    && (value.value === null || value.value === undefined || Number.isInteger(value.value)),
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
