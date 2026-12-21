// Append-only audit trail. Every create, update and delete writes one row.
// Rows are small: the before image is only kept for updates and deletes.

const MAX_BEFORE_KEYS = 40;

export function compactBefore(record) {
  if (!record) return null;
  const out = {};
  const keys = Object.keys(record).slice(0, MAX_BEFORE_KEYS);
  for (const key of keys) {
    const value = record[key];
    if (value === undefined) continue;
    if (typeof value === 'string' && value.length > 200) {
      out[key] = `${value.slice(0, 200)}…`;
    } else if (Array.isArray(value)) {
      out[key] = `[${value.length}]`;
    } else if (value && typeof value === 'object') {
      out[key] = '[object]';
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function makeAuditRow({ id, at, userId, deviceId, action, entity, entityId, division, summary, before }) {
  return {
    id,
    at,
    userId,
    deviceId,
    action,
    entity,
    entityId,
    division: division || null,
    summary: String(summary || '').slice(0, 300),
    before: action === 'create' ? null : compactBefore(before),
    createdAt: at,
    updatedAt: at,
    createdBy: userId,
    updatedBy: userId,
    deletedAt: null,
    rev: 1,
  };
}

export const AUDIT_ACTIONS = ['create', 'update', 'delete', 'import', 'restore', 'migration', 'settings'];

// Display labels for the audit report. Stored rows keep their codes (they sync and
// old backups carry them); every screen/print/export translates through here so no
// raw English code reaches the owner, including rows written by older versions.
export const AUDIT_ACTION_LABELS = {
  create: 'إنشاء',
  update: 'تعديل',
  delete: 'حذف',
  import: 'استرجاع نسخة احتياطية',
  restore: 'استرجاع',
  migration: 'ترحيل بيانات',
  settings: 'تعديل إعدادات',
};

export const AUDIT_ENTITY_LABELS = {
  parties: 'الأطراف',
  openingBalances: 'الأرصدة الافتتاحية',
  items: 'الأصناف',
  documents: 'المستندات',
  payments: 'السندات',
  accounts: 'الحسابات',
  transfers: 'التحويلات',
  expenses: 'المصاريف',
  recurringExpenseTemplates: 'المصاريف المتكررة',
  allocationPolicies: 'سياسات التوزيع',
  auditLog: 'سجل التغييرات',
  settings: 'الإعدادات',
  backup: 'نسخة احتياطية',
  meta: 'بيانات النظام',
  outbox: 'طابور المزامنة',
};

const DOCUMENT_TYPE_LABELS = {
  sale: 'فاتورة بيع',
  purchase: 'فاتورة شراء',
  saleReturn: 'مرتجع مبيعات',
  purchaseReturn: 'مرتجع مشتريات',
  compensation: 'تعويض',
  purchaseCredit: 'إشعار خصم مورد',
};

export function auditActionLabel(action) {
  return AUDIT_ACTION_LABELS[action] || (action ? 'إجراء آخر' : '');
}

export function auditEntityLabel(entity) {
  return AUDIT_ENTITY_LABELS[entity] || (entity ? 'سجل آخر' : '');
}

/** Translate the machine-written summary prefixes; names/numbers stay as written. */
export function auditSummaryLabel(summary) {
  const text = String(summary || '');
  let match = /^import\s+(.*)$/.exec(text);
  if (match) {
    const counts = match[1].split(/\s+/).filter(Boolean).map((part) => {
      const at = part.lastIndexOf(':');
      if (at < 0) return part;
      return `${auditEntityLabel(part.slice(0, at))}: ${part.slice(at + 1)}`;
    });
    return `استرجاع نسخة احتياطية (${counts.join('، ')})`;
  }
  match = /^(delete|restore)\s+([A-Za-z]+):\s*(.*)$/.exec(text);
  if (match) return `${match[1] === 'delete' ? 'حذف' : 'استرجاع'} ${auditEntityLabel(match[2])}: ${match[3]}`;
  match = /^settings:(.*)$/.exec(text);
  if (match) return `الإعدادات: ${match[1] === 'public' ? 'العامة' : match[1] === 'private' ? 'الخاصة' : match[1]}`;
  match = /^الشيكات:\s*(bounce|cancel|clear|undo)$/.exec(text);
  if (match) {
    const chequeAction = { bounce: 'ارتجاع شيك', cancel: 'إلغاء شيك', clear: 'تحصيل شيك', undo: 'التراجع عن إجراء شيك' }[match[1]];
    return `الشيكات: ${chequeAction}`;
  }
  match = /^payment\s+(in|out)\s+(\d+)$/.exec(text);
  if (match) return `${match[1] === 'in' ? 'سند تحصيل' : 'سند سداد'} ${(Number(match[2]) / 100).toFixed(2)}`;
  match = /^expense\s+(.*?)\s*(\d+)$/.exec(text);
  if (match) return `مصروف ${match[1]} ${(Number(match[2]) / 100).toFixed(2)}`.replace(/\s+/g, ' ').trim();
  match = /^([A-Za-z]+):\s*(.*)$/.exec(text);
  if (match && AUDIT_ENTITY_LABELS[match[1]]) return `${auditEntityLabel(match[1])}: ${match[2]}`;
  match = /^([A-Za-z]+)\s+(\S.*)$/.exec(text);
  if (match && DOCUMENT_TYPE_LABELS[match[1]]) return `${DOCUMENT_TYPE_LABELS[match[1]]} ${match[2]}`;
  return text;
}
