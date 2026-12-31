// Seeding: the first device uploads everything it has, then proves the server holds
// exactly the same records before the app is allowed to call itself synced.
//
// The proof is a per-store count plus a checksum over `store:id:rev` for every record.
// A record that silently failed to upload changes the checksum, and seeding stops with
// the store that disagrees instead of pretending everything is fine.

import { SYNCED_STORES } from '../db.js';
import * as api from './api.js';
import { DEFAULT_STAMP } from './engine.js';

function fnv(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Every synced record gets one outbox row (existing pending rows are left alone).
 * Untouched default settings rows are skipped: they are not this device's data.
 */
export async function enqueueAllRecords(db, store, options = {}) {
  // A monotonic seed-attempt counter in meta: the SECOND re-verification
  // must not rebuild the first retry's batch id. Rows acknowledged by the
  // first retry are gone from the outbox, so deriving attempt from the
  // queued rows alone restarted at 1 and the server answered the second
  // retry from the first retry's stored result without re-checking.
  let retryAttempt = 0;
  if (options.retry) {
    const row = await db.get('meta', 'seedAttempt');
    retryAttempt = (Number(row && row.value) || 0) + 1;
    await db.put('meta', { key: 'seedAttempt', value: retryAttempt });
  }
  const existing = await db.getAll('outbox');
  const byKey = new Map(existing.map((row) => [`${row.store}\u0000${row.recordId}`, row]));
  const rows = [];
  for (const storeName of SYNCED_STORES) {
    const records = await db.getAll(storeName);
    for (const record of records) {
      if (storeName === 'settings' && isDefaultSettings(record)) continue;
      const queued = byKey.get(`${storeName}\u0000${record.id}`);
      if (queued && !queued.rejected) {
        // A re-seed after a failed verification is a NEW attempt, not a replay of
        // the batch the server already judged: bump `attempt` on rows still
        // queued so batchIdFor() cannot reproduce the original batch id and
        // the server cannot answer from its stored result without re-checking.
        if (options.retry) rows.push({ ...queued, attempt: Math.max((Number(queued.attempt) || 0) + 1, retryAttempt) });
        continue;
      }
      const row = store.outboxRow(storeName, record, record.deletedAt ? 'delete' : 'put');
      // Re-queueing a rejected (or previously acknowledged but missing) record
      // must also move the attempt forward for the same reason: a fresh row
      // with attempt 0 and the record's old `at` rebuilds the original batch
      // id byte for byte, and the stored replay would refuse it forever.
      if (queued || options.retry) row.attempt = Math.max((Number(queued && queued.attempt) || 0) + 1, retryAttempt);
      // Same carry-over putOutbox does: a re-queued rejected cheque must
      // keep its legal-sequence via body (and restore/override flags), or
      // the re-seed push is judged without them and refused again.
      if (queued && queued.restore === true && row.op === 'put') row.restore = true;
      if (queued && queued.stockTimelineOverride === true) row.stockTimelineOverride = true;
      if (queued && queued.chequeViaBody && queued.chequeViaBody.cheque) {
        row.chequeViaBody = queued.chequeViaBody;
      }
      rows.push(row);
    }
  }
  if (rows.length) await db.putMany('outbox', rows);
  return rows.length;
}

export function checksumOfRecords(rows) {
  const text = (rows || [])
    .map((row) => `${row.store}:${row.id}:${row.rev || 0}`)
    .sort()
    .join('|');
  return fnv(text);
}

function isDefaultSettings(body) {
  return Boolean(body) && body.updatedAt === DEFAULT_STAMP && Number(body.rev || 0) === 0;
}

/** What this device believes it has: counts and a checksum over every synced record. */
export async function localInventory(db) {
  const counts = {};
  const rows = [];
  for (const storeName of SYNCED_STORES) {
    const records = await db.getAll(storeName);
    counts[storeName] = records.length;
    for (const record of records) rows.push({ store: storeName, id: record.id, rev: record.rev || 0 });
  }
  return { counts, rows, checksum: checksumOfRecords(rows) };
}

/** What the server actually holds, read page by page without writing anything locally. */
export async function serverInventory(session, options = {}) {
  const limit = options.limit || 500;
  const counts = {};
  const rows = [];
  let since = 0;
  for (let guard = 0; guard < 500; guard += 1) {
    const page = await api.pull({ workspaceId: session.workspaceId, since, limit }, session.token);
    if (page.workspaceId && page.workspaceId !== session.workspaceId) {
      throw new api.SyncHttpError(409, 'workspace-mismatch', { serverWorkspaceId: page.workspaceId });
    }
    for (const change of page.changes || []) {
      counts[change.store] = (counts[change.store] || 0) + 1;
      rows.push({ store: change.store, id: change.id, rev: (change.body && change.body.rev) || 0 });
    }
    since = Number(page.nextSeq) || since;
    if (!page.hasMore) break;
  }
  return { counts, rows, checksum: checksumOfRecords(rows) };
}

/**
 * Proves that what this device holds is on the server.
 *
 * Always: every local record (default settings rows aside) must exist on the server with
 * the same revision — the per-record id+rev check.
 * With `exact` (the first device seeding a fresh workspace): the per-store counts and the
 * checksum over `store:id:rev` must match the server exactly, so a record that silently
 * failed to upload cannot hide behind a matching count.
 */
export async function verifySeeded(db, session, options = {}) {
  const exact = options.exact !== false;
  const local = [];
  const localCounts = {};
  for (const storeName of SYNCED_STORES) {
    const records = await db.getAll(storeName);
    for (const record of records) {
      if (storeName === 'settings' && isDefaultSettings(record)) continue;
      local.push({ store: storeName, id: record.id, rev: record.rev || 0 });
      localCounts[storeName] = (localCounts[storeName] || 0) + 1;
    }
  }
  const server = await serverInventory(session);
  const serverByKey = new Map(server.rows.map((row) => [`${row.store}\u0000${row.id}`, row]));
  const missing = [];
  const revMismatch = [];
  for (const row of local) {
    const found = serverByKey.get(`${row.store}\u0000${row.id}`);
    if (!found) {
      missing.push({ store: row.store, id: row.id });
      continue;
    }
    if (Number(found.rev) !== Number(row.rev)) {
      revMismatch.push({ store: row.store, id: row.id, local: row.rev, server: found.rev });
    }
  }
  const localChecksum = checksumOfRecords(local);
  const exactMatch = local.length === server.rows.length && localChecksum === server.checksum;
  return {
    ok: missing.length === 0 && revMismatch.length === 0 && (!exact || exactMatch),
    exact,
    exactMatch,
    total: local.length,
    missing,
    revMismatch,
    localCounts,
    serverCounts: server.counts,
    localChecksum,
    serverChecksum: server.checksum,
  };
}

/** Uploads everything this device holds, then verifies it against the server. */
export async function seedDevice({ db, store, engine, session, onProgress, exact, retry }) {
  const enqueued = await enqueueAllRecords(db, store, { retry: retry === true });
  if (onProgress) onProgress({ phase: 'enqueue', enqueued });
  const pushed = await engine.pushAll(session, { onProgress });
  const verification = await verifySeeded(db, session, { exact: exact !== false });
  return { enqueued, pushed, verification };
}
