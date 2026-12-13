// Outbox records are appended locally from M1 (same IDB transaction as each write)
// so M2 sync can push them without changing write paths. Nothing is sent in M1.
export function outboxRecord(store, record) {
  return {
    id: (crypto.randomUUID ? crypto.randomUUID() : 'o' + Date.now() + Math.random()),
    store, recordId: record.id, rev: record.rev,
    division: record.division || record.scope || null,
    deleted: !!record.deletedAt, queuedAt: new Date().toISOString(),
  };
}
