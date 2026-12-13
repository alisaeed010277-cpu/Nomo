// Append-only audit log records (written atomically with the change itself).
export function auditRecord({ userId, deviceId, action, entity, entityId, division, summary, before }) {
  return {
    id: (crypto.randomUUID ? crypto.randomUUID() : 'a' + Date.now() + Math.random()),
    at: new Date().toISOString(),
    userId, deviceId, action, entity, entityId,
    division: division || null, summary: summary || '',
    before: before ? JSON.stringify(before).slice(0, 4000) : null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    createdBy: userId, updatedBy: userId, deletedAt: null, rev: 1,
  };
}
