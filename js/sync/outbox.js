// Sync outbox: reads and drains the local change queue.
//
// Rows are written by store.js inside the same IndexedDB transaction as the business
// write, so a change can never be lost. This module only reads them, removes the ones
// the server acknowledged, and keeps the ones the server rejected (flagged, with the
// reason, until the owner retries or ignores them).

export const OUTBOX_STORE = 'outbox';

/** Local count of changes waiting to be pushed (rejected rows do not count). */
export async function pendingCount(db) {
  const rows = await db.getAll(OUTBOX_STORE);
  return rows.filter((row) => !row.rejected).length;
}

export async function rejectedCount(db) {
  const rows = await db.getAll(OUTBOX_STORE);
  return rows.filter((row) => row.rejected).length;
}

/**
 * One row per record: the LATEST body, placed at the position of the FIRST change, so
 * the queue keeps the order things were first touched and never sends a stale body.
 */
export async function listPending(db) {
  const rows = await db.getAll(OUTBOX_STORE);
  const groups = new Map();
  for (const row of rows) {
    if (row.rejected) continue;
    const key = `${row.store}\u0000${row.recordId}`;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, { firstAt: row.at || '', latest: row, firstId: row.id, ids: [row.id] });
      continue;
    }
    existing.ids.push(row.id);
    // rev first, at only as the tiebreak: two edits inside the same
    // millisecond share an `at`, and the higher rev is the newer body.
    const rowRev = Number(row.rev) || 0;
    const latestRev = Number(existing.latest.rev) || 0;
    if (rowRev > latestRev
      || (rowRev === latestRev && String(row.at || '') >= String(existing.latest.at || ''))) {
      existing.latest = row;
    }
    if (String(row.at || '') < existing.firstAt) existing.firstAt = row.at || '';
  }
  return [...groups.values()]
    .sort((left, right) => (left.firstAt < right.firstAt ? -1 : left.firstAt > right.firstAt ? 1 : 0))
    .map((group) => {
      // A queue written before the one-row-per-record rule can hold older
      // duplicate rows under other keys. Name them on the row that gets
      // sent so markSent can clear them by key too, without ever reading
      // the whole queue to find them.
      const supersededIds = group.ids.filter((id) => id !== group.latest.id);
      return supersededIds.length ? { ...group.latest, supersededIds } : group.latest;
    });
}

export async function listRejected(db) {
  const rows = await db.getAll(OUTBOX_STORE);
  return rows.filter((row) => row.rejected).sort((left, right) => (String(left.at) < String(right.at) ? 1 : -1));
}

/**
 * Removes the acknowledged rows. Each queue row's key is stable
 * (`${store}\u0000${recordId}`), so only the sent rows are read, by key —
 * never the whole queue: on a first seed of thousands of records, draining
 * batch by batch must stay proportional to the batch, not the queue.
 */
export async function markSent(db, rows) {
  const sent = (rows || []).filter((row) => row && (row.id || (row.store && row.recordId)));
  if (!sent.length) return 0;
  // An edit made while this batch was in flight REPLACES the row under the
  // same key with a newer rev. Deleting by key alone would silently drop
  // that edit from the queue and it would never reach the server. Only a
  // row at or below the rev actually sent is acknowledged; a newer rev
  // stays queued for the next round.
  const sentRevByKey = new Map();
  for (const row of sent) {
    const rev = Number(row.rev) || 0;
    if (row.id) sentRevByKey.set(row.id, Math.max(sentRevByKey.get(row.id) || 0, rev));
    if (row.store && row.recordId) {
      const key = `${row.store}\u0000${row.recordId}`;
      sentRevByKey.set(key, Math.max(sentRevByKey.get(key) || 0, rev));
    }
    for (const id of row.supersededIds || []) {
      sentRevByKey.set(id, Math.max(sentRevByKey.get(id) || 0, rev));
    }
  }
  await db.tx([OUTBOX_STORE], 'readwrite', async (tx) => {
    for (const [key, sentRev] of sentRevByKey) {
      const row = await tx.get(OUTBOX_STORE, key);
      if (!row || row.rejected) continue;
      if ((Number(row.rev) || 0) <= sentRev) await tx.remove(OUTBOX_STORE, row.id);
    }
  });
  return sent.length;
}

/**
 * Keeps a rejected row, flagged with the server's reason, for the owner to
 * act on. Reads only the rejected rows themselves, by their stable key.
 */
export async function markRejected(db, rows, reason) {
  const list = Array.isArray(rows) ? rows : [rows];
  await db.tx([OUTBOX_STORE], 'readwrite', async (tx) => {
    for (const row of list) {
      if (!row) continue;
      const key = row.id || (row.store && row.recordId ? `${row.store}\u0000${row.recordId}` : null);
      if (!key) continue;
      const existing = await tx.get(OUTBOX_STORE, key);
      if (!existing) continue;
      // Same race as markSent: an edit made while the batch was in flight
      // replaced this row with a newer rev. Flagging it rejected would trap
      // the newer edit out of the queue; leave it pending to be pushed.
      if ((Number(existing.rev) || 0) > (Number(row.rev) || 0)) continue;
      await tx.put(OUTBOX_STORE, { ...existing, rejected: true, reason: reason || 'rejected', rejectedAt: new Date().toISOString() });
    }
  });
}

/**
 * «إغلاق الكل»: drops every rejected row in one pass. It touches the rejected rows only — no
 * record, no queue entry that is still waiting to be sent — and it sends nothing.
 */
export async function discardAllRejected(db) {
  const rows = await listRejected(db);
  if (!rows.length) return 0;
  await db.tx([OUTBOX_STORE], 'readwrite', async (tx) => {
    for (const row of rows) await tx.remove(OUTBOX_STORE, row.id);
  });
  return rows.length;
}

export async function retryRejected(db, rowId) {
  const row = await db.get(OUTBOX_STORE, rowId);
  if (!row) return null;
  const next = { ...row };
  delete next.rejected;
  delete next.reason;
  delete next.rejectedAt;
  await db.put(OUTBOX_STORE, next);
  return next;
}

export async function discardRejected(db, rowId) {
  await db.remove(OUTBOX_STORE, rowId);
}

/**
 * A batch id that depends only on what is inside the batch, so retrying the same work
 * after a lost response replays the same id and the server answers from its stored
 * result instead of writing the changes twice.
 */
export function batchIdFor(rows) {
  const text = (rows || [])
    .map((row) => `${row.store}:${row.recordId}:${row.rev || 0}:${row.at || ''}`)
    .join('|');
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `batch-${hash.toString(16)}-${(rows || []).length}`;
}
