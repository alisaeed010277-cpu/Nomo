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
