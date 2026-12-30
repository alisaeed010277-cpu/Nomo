// Sync outbox: reads and drains the local change queue.
//
// Rows are written by store.js inside the same IndexedDB transaction as the business
// write, so a change can never be lost. This module only reads them, removes the ones
// the server acknowledged, and keeps the ones the server rejected (flagged, with the
// reason, until the owner retries or ignores them).

import { SESSION_KEY } from '../auth/session.js';
import { validateBody, normalizeLegacyBody } from './rules.js';

export const OUTBOX_STORE = 'outbox';

/**
 * Link guard inside a queue transaction: when the caller names the
 * workspace a push was made for, the acknowledgement/rejection is applied
 * only while the persisted session still names that workspace — read in
 * the SAME transaction as the queue write, so another tab's unlink either
 * commits first (seen here, nothing applied) or after (the queue change
 * legitimately preceded the unlink). A missing session row is not an
 * unlink: a session handed to the engine without persisting. No workspace
 * named (local callers, tests) means no guard.
 */
async function stillLinkedInTx(tx, workspaceId) {
  if (!workspaceId) return true;
  const row = await tx.get('meta', SESSION_KEY);
  return !row || Boolean(row.value && row.value.workspaceId === workspaceId);
}

/**
 * Meta key holding the records whose rejected row was discarded and whose
 * server copy still has to be verified by a reset pull: [{ store, id }].
 * Discarding a rejected edit of an existing record is repaired by the
 * re-pull landing the server copy; discarding a rejected NEW record has no
 * server copy to land, so without this marker the record would stay
 * local-only forever with nothing showing it (silent divergence). The
 * engine verifies each marker on the next complete reset scan and
 * re-flags the record `not-on-server` when the scan proves its absence.
 */
export const DISCARD_VERIFY_META_KEY = 'discardVerifyRecords';

export async function listDiscardVerify(db) {
  const row = await db.get('meta', DISCARD_VERIFY_META_KEY);
  const list = row && Array.isArray(row.value) ? row.value : [];
  return list.filter((entry) => entry && entry.store && entry.id);
}

async function queueDiscardVerification(tx, rows) {
  const wanted = (rows || []).filter((row) => row && row.direction !== 'pull' && row.store && row.recordId);
  if (!wanted.length) return;
  const existingRow = await tx.get('meta', DISCARD_VERIFY_META_KEY);
  const existing = existingRow && Array.isArray(existingRow.value) ? existingRow.value : [];
  const byKey = new Map(existing
    .filter((entry) => entry && entry.store && entry.id)
    .map((entry) => [`${entry.store}\u0000${entry.id}`, entry]));
  for (const row of wanted) {
    byKey.set(`${row.store}\u0000${row.recordId}`, { store: row.store, id: row.recordId });
  }
  await tx.put('meta', { key: DISCARD_VERIFY_META_KEY, value: [...byKey.values()] });
}

/** Local count of changes waiting to be pushed (rejected rows do not count). */
export async function pendingCount(db) {
  const rows = await db.getAll(OUTBOX_STORE);
  return rows.filter((row) => !row.rejected && row.direction !== 'pull').length;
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
    // A pull-direction row is a refused server change, never a local edit
    // to push back, even if an old build left it unflagged.
    if (row.rejected || row.direction === 'pull') continue;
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
    .sort((left, right) => {
      const rank = pendingRank(left.latest) - pendingRank(right.latest);
      if (rank) return rank;
      // Documents inside their rank follow the stock timeline, not touch
      // time: a batch boundary (>200 queued) must never send a sale in
      // batch one and the purchase covering it in batch two.
      const documents = compareDocumentRows(left.latest, right.latest);
      if (documents) return documents;
      if (left.firstAt !== right.firstAt) return left.firstAt < right.firstAt ? -1 : 1;
      return String(left.latest.recordId) < String(right.latest.recordId) ? -1 : 1;
    })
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
export async function markSent(db, rows, workspaceId = null) {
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
  let applied = false;
  await db.tx([OUTBOX_STORE, 'meta'], 'readwrite', async (tx) => {
    if (!(await stillLinkedInTx(tx, workspaceId))) return;
    applied = true;
    for (const [key, sentRev] of sentRevByKey) {
      const row = await tx.get(OUTBOX_STORE, key);
      if (!row || row.rejected) continue;
      if ((Number(row.rev) || 0) <= sentRev) await tx.remove(OUTBOX_STORE, row.id);
    }
  });
  return applied ? sent.length : 0;
}

/**
 * Keeps a rejected row, flagged with the server's reason, for the owner to
 * act on. Reads only the rejected rows themselves, by their stable key.
 *
 * `options.rejectedBaseSeq` (or `options.baseSeqs`, a Map by
 * `${store}\u0000${recordId}`) records the server seq the edit was judged
 * against. That stamp is what later tells a reset-pull REPLAY of that same
 * server version (the owner's decision must survive it) from a genuinely
 * newer server version landing over the refused edit (a ghost, cleared).
 * Without a known base the stamp is dropped rather than left stale from an
 * earlier rejection, and the landing falls back to recordSync.
 */
export async function markRejected(db, rows, reason, options = {}) {
  const workspaceId = typeof options === 'string' ? options : (options && options.workspaceId) || null;
  if (typeof options === 'string') options = {};
  const list = Array.isArray(rows) ? rows : [rows];
  await db.tx([OUTBOX_STORE, 'meta'], 'readwrite', async (tx) => {
    if (!(await stillLinkedInTx(tx, workspaceId))) return;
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
      const baseSeq = options.rejectedBaseSeq !== undefined && options.rejectedBaseSeq !== null
        ? options.rejectedBaseSeq
        : options.baseSeqs instanceof Map
          ? options.baseSeqs.get(`${existing.store}\u0000${existing.recordId}`)
          : undefined;
      const next = {
        ...existing, rejected: true, reason: reason || 'rejected',
        rejectedAt: new Date().toISOString(),
      };
      if (Number.isFinite(Number(baseSeq)) && baseSeq !== undefined && baseSeq !== null
        && Number(baseSeq) >= 0) {
        next.rejectedBaseSeq = Number(baseSeq);
      } else {
        delete next.rejectedBaseSeq;
      }
      await tx.put(OUTBOX_STORE, next);
    }
  });
}

/**
 * «إغلاق الكل»: drops every rejected row in one pass. It touches the rejected rows only — no
 * record, no queue entry that is still waiting to be sent — and it sends nothing.
 *
 * Two guards keep a discard from silently diverging a record:
 *  - each row is re-read inside the transaction and only removed while it is
 *    still rejected: an edit made after the list was read replaces the row
 *    under the same key with a pending edit, and that edit must survive;
 *  - every discarded push-side row leaves a verification marker (see
 *    DISCARD_VERIFY_META_KEY) in the same transaction, so the re-pull that
 *    follows proves the server copy landed — or re-flags a record the
 *    server never had instead of leaving it local-only in silence.
 * Pull-side rows need no marker: the server change exists, and the re-pull
 * either lands it or recreates the blocked row.
 */
export async function discardAllRejected(db) {
  const rows = await listRejected(db);
  if (!rows.length) return 0;
  let discarded = 0;
  await db.tx([OUTBOX_STORE, 'meta'], 'readwrite', async (tx) => {
    const removed = [];
    for (const row of rows) {
      const current = await tx.get(OUTBOX_STORE, row.id);
      if (!current || !current.rejected) continue;
      await tx.remove(OUTBOX_STORE, current.id);
      removed.push(current);
    }
    await queueDiscardVerification(tx, removed);
    discarded = removed.length;
  });
  return discarded;
}

/**
 * Dependency rank for the push queue itself, so a batch boundary can never
 * split children from parents the wrong way: reference puts first (settings,
 * accounts, parties, items, opening balances), then child deletes
 * (payments/documents/expenses/transfers — a rollback tombstoning more than
 * one batch used to send party/item deletes first and bounce them
 * delete-has-movements while their documents waited in batch two), then
 * child puts, then reference deletes last.
 */
/**
 * Document order inside the queue. Puts follow the replay timeline —
 * (date, stock-in before stock-out on the same day: purchase/saleReturn
 * before sale/purchaseReturn/compensation, createdAt) — so any prefix of
 * the queue is a book the server can accept. Deletes run the exact reverse
 * (newest first, stock-out children before the purchases they drew on), so
 * a tombstone batch never orphans a return whose purchase already went.
 * Returns 0 for non-documents and for a put against a delete (pendingRank
 * already separated those).
 */
const DOCUMENT_TYPE_PRIORITY = {
  purchase: 0, saleReturn: 0, sale: 1, purchaseReturn: 1, compensation: 1, purchaseCredit: 1,
};
function isDeleteRow(row) {
  return Boolean(row && (row.op === 'delete' || (row.body && row.body.deletedAt)));
}
export function compareDocumentRows(left, right) {
  if (!left || !right || left.store !== 'documents' || right.store !== 'documents') return 0;
  if (isDeleteRow(left) !== isDeleteRow(right)) return 0;
  const a = left.body || {};
  const b = right.body || {};
  const byDate = String(a.date || '') < String(b.date || '') ? -1
    : String(a.date || '') > String(b.date || '') ? 1 : 0;
  const byType = (DOCUMENT_TYPE_PRIORITY[a.type] ?? 1) - (DOCUMENT_TYPE_PRIORITY[b.type] ?? 1);
  const byCreated = String(a.createdAt || '') < String(b.createdAt || '') ? -1
    : String(a.createdAt || '') > String(b.createdAt || '') ? 1 : 0;
  const order = byDate || byType || byCreated;
  return isDeleteRow(left) ? -order : order;
}

function pendingRank(row) {
  const store = row && row.store;
  const isDelete = Boolean(row && (row.op === 'delete' || (row.body && row.body.deletedAt)));
  const reference = ['settings', 'accounts', 'parties', 'items'].includes(store);
  if (!isDelete && reference) return RETRY_RANK[store] ?? 0;
  if (isDelete && !reference) return 10 + (20 - (RETRY_RANK[store] ?? 10));
  if (!isDelete) return 40 + (RETRY_RANK[store] ?? 10);
  return 80 + (20 - (RETRY_RANK[store] ?? 10));
}

/**
 * Dependency rank for «أعد محاولة الكل»: reference rows land before the rows
 * that point at them, so an item refused at the first seed reaches the
 * server before its documents instead of every document bouncing again as
 * unknown-item. Settings first (they carry conversion policy), then
 * accounts/parties/items, then opening balances, then documents, then the
 * money that allocates against them.
 */
const RETRY_RANK = {
  settings: 0, accounts: 1, parties: 2, items: 3, openingBalances: 4,
  documents: 5, payments: 6, expenses: 7, transfers: 8,
  recurringExpenseTemplates: 9, allocationPolicies: 10, auditLog: 11,
};

export function retryOrder(rows) {
  return [...(rows || [])].sort((left, right) => {
    const rank = (RETRY_RANK[left.store] ?? 99) - (RETRY_RANK[right.store] ?? 99);
    if (rank) return rank;
    const documents = compareDocumentRows(left, right);
    if (documents) return documents;
    return String(left.at || '') < String(right.at || '') ? -1
      : String(left.at || '') > String(right.at || '') ? 1 : 0;
  });
}

/**
 * «أعد محاولة الكل»: un-flags every push-side rejected row in ONE
 * transaction, in dependency order (items before documents), stamping `at`
 * in that order so listPending — which queues by first-touch time — pushes
 * them in the same order in the one sync that follows. Pull-side rows are
 * counted separately: their retry is a re-pull, never a push of the
 * server's body. A row a newer pending edit replaced is left alone.
 */
export async function retryAllRejected(db) {
  const rows = await listRejected(db);
  const pushRows = retryOrder(rows.filter((row) => row.direction !== 'pull'));
  const pullIds = rows.filter((row) => row.direction === 'pull').map((row) => row.id);
  const pullCount = pullIds.length;
  if (!pushRows.length) return { retried: 0, pullCount, ids: [], pullIds };
  let retried = 0;
  const ids = [];
  const base = Date.now();
  await db.tx([OUTBOX_STORE], 'readwrite', async (tx) => {
    let index = 0;
    for (const row of pushRows) {
      const current = await tx.get(OUTBOX_STORE, row.id);
      if (!current || !current.rejected || current.direction === 'pull') continue;
      const next = { ...current };
      delete next.rejected;
      delete next.reason;
      delete next.rejectedAt;
      next.attempt = (Number(next.attempt) || 0) + 1;
      next.at = new Date(base + index).toISOString();
      index += 1;
      await tx.put(OUTBOX_STORE, next);
      retried += 1;
      ids.push(row.id);
    }
  });
  return { retried, pullCount, ids, pullIds };
}

export async function retryRejected(db, rowId) {
  const row = await db.get(OUTBOX_STORE, rowId);
  if (!row || !row.rejected) return null;
  // Retrying a pull-side rejection means pulling again (fullRepull), never
  // un-flagging the server's body into a local push.
  if (row.direction === 'pull') return null;
  const next = { ...row };
  delete next.rejected;
  delete next.reason;
  delete next.rejectedAt;
  // rejectedBaseSeq rides along: if this retry is refused again,
  // markRejected re-stamps it with the base that attempt was judged
  // against; until then it still names the last refusal's base.
  next.attempt = (Number(next.attempt) || 0) + 1;
  await db.put(OUTBOX_STORE, next);
  return next;
}

/**
 * «تجاهل وارجع لنسخة السيرفر» for one row. Returns true only when a still-
 * rejected row was actually discarded; a row that a newer pending edit has
 * already replaced is left queued and returns false. The verification
 * marker is written in the same transaction as the removal, so closing the
 * app between the discard and the re-pull cannot lose it.
 */
export async function discardRejected(db, rowId) {
  let discarded = false;
  await db.tx([OUTBOX_STORE, 'meta'], 'readwrite', async (tx) => {
    const row = await tx.get(OUTBOX_STORE, rowId);
    if (!row || !row.rejected) return;
    await tx.remove(OUTBOX_STORE, row.id);
    await queueDiscardVerification(tx, [row]);
    discarded = true;
  });
  return discarded;
}

/** Canonical JSON: object keys sorted at every depth, so key order never changes a fingerprint. */
function canonicalText(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalText(entry)).join(',')}]`;
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalText(value[key])}`).join(',')}}`;
}

/**
 * 128-bit content fingerprint: four independent 32-bit lanes over the same
 * text. The old single 32-bit FNV hash over `store:id:rev:at:attempt` did
 * not cover the body at all, so a different body under the same rev/at (an
 * edit in the same millisecond, a restored copy) rebuilt the same batch id
 * and the server replayed the stored result over it — the change was
 * acknowledged without ever being judged.
 */
export function contentFingerprint(text) {
  let laneA = 0x811c9dc5; // FNV-1a
  let laneB = 0x811c9dc5; // FNV-1
  let laneC = 5381; // djb2 xor
  let laneD = 0; // Jenkins one-at-a-time
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    laneA = Math.imul(laneA ^ code, 0x01000193) >>> 0;
    laneB = (Math.imul(laneB, 0x01000193) ^ code) >>> 0;
    laneC = (Math.imul(laneC, 33) ^ code) >>> 0;
    laneD = (laneD + code) >>> 0;
    laneD = (laneD + (laneD << 10)) >>> 0;
    laneD ^= laneD >>> 6;
  }
  laneD = (laneD + (laneD << 3)) >>> 0;
  laneD ^= laneD >>> 11;
  laneD = (laneD + (laneD << 15)) >>> 0;
  return [laneA, laneB, laneC, laneD]
    .map((lane) => (lane >>> 0).toString(16).padStart(8, '0'))
    .join('');
}

/**
 * A batch id that depends only on what is inside the batch — bodies included —
 * so retrying the same work after a lost response replays the same id and the
 * server answers from its stored result instead of writing the changes twice,
 * while any different content (body, restore/override flags, attempt) is a
 * different batch the server must judge. The `batch2-` prefix keeps these ids
 * from ever matching a stored pre-fingerprint batch.
 */
export function batchIdFor(rows) {
  const list = rows || [];
  const text = canonicalText(list.map((row) => ({
    store: row.store,
    recordId: row.recordId,
    rev: row.rev || 0,
    at: row.at || '',
    attempt: row.attempt || 0,
    restore: row.restore === true,
    stockTimelineOverride: row.stockTimelineOverride === true,
    chequeViaBody: row.chequeViaBody ?? null,
    logoShrinkOf: row.logoShrinkOf || null,
    logoShrinkFields: Array.isArray(row.logoShrinkFields) ? row.logoShrinkFields : null,
    body: row.body ?? null,
  })));
  return `batch2-${contentFingerprint(text)}-${list.length}`;
}

/* ---------------------------------------------------- C13: settlement */

/**
 * Explicit settlement decisions for the two rejection states that used to
 * loop forever. Discarding is NOT settlement (its confirm promises no
 * record is deleted, and a discarded not-on-server / conversion-locked row
 * rightly returns); these are the deliberate exits, called only from an
 * explicit owner decision in the UI:
 *
 *  - not-on-server + 'delete-local': the local-only record is tombstoned
 *    (never queued — the server never held it), its body kept in a capped
 *    local safety list, the row and any verify marker removed.
 *  - not-on-server + 'keep-local': the record stays local by decision;
 *    the accepted rev is remembered so the verify scan does not re-flag
 *    it. A later edit is a new push with its own verdict.
 *  - conversion-locked-pull + 'keep-local': the decision (store, id, seq)
 *    is remembered; that server change (and any earlier superseded one)
 *    is skipped on every later pull and the cursor passes it. A NEWER
 *    change for the same record is judged fresh.
 *  - conversion-locked-pull + 'accept-server': the server body lands by
 *    decision, conversion rewrite included, and the cursor advances past
 *    its seq (never past another still-blocked change).
 */
export const PULL_DECISIONS_META_KEY = 'pullChangeDecisions';
export const NOT_ON_SERVER_ACCEPTED_META_KEY = 'notOnServerAccepted';
export const DISCARDED_LOCAL_ONLY_META_KEY = 'discardedLocalOnlyRecords';

export async function listPullDecisions(db) {
  const row = await db.get('meta', PULL_DECISIONS_META_KEY);
  const list = row && Array.isArray(row.value) ? row.value : [];
  return list.filter((entry) => entry && entry.store && entry.id
    && entry.decision === 'keep-local' && Number.isFinite(Number(entry.seq)));
}

async function dropDiscardMarkerInTx(tx, store, id) {
  const row = await tx.get('meta', DISCARD_VERIFY_META_KEY);
  const current = row && Array.isArray(row.value) ? row.value : [];
  const remaining = current.filter((entry) => !(entry && entry.store === store && entry.id === id));
  if (remaining.length !== current.length) {
    await tx.put('meta', { key: DISCARD_VERIFY_META_KEY, value: remaining });
  }
}

export async function settleNotOnServer(db, rowId, decision) {
  if (!['delete-local', 'keep-local'].includes(decision)) {
    return { settled: false, reason: 'unknown-decision' };
  }
  const row = await db.get(OUTBOX_STORE, rowId);
  if (!row || !row.rejected || row.direction === 'pull' || row.reason !== 'not-on-server') {
    return { settled: false, reason: 'not-settleable' };
  }
  if (decision === 'delete-local' && row.store === 'settings') {
    // Settings are never tombstoned: the book's own settings row has no
    // server copy to fall back to. keep-local is its settlement.
    return { settled: false, reason: 'settings-keep-local-only' };
  }
  let outcome = { settled: false, reason: 'not-settleable' };
  await db.tx([row.store, OUTBOX_STORE, 'meta'], 'readwrite', async (tx) => {
    const current = await tx.get(OUTBOX_STORE, rowId);
    if (!current || !current.rejected || current.reason !== 'not-on-server') return;
    const local = await tx.get(row.store, row.recordId);
    const now = new Date().toISOString();
    if (decision === 'keep-local') {
      const acceptedRow = await tx.get('meta', NOT_ON_SERVER_ACCEPTED_META_KEY);
      const accepted = (acceptedRow && Array.isArray(acceptedRow.value) ? acceptedRow.value : [])
        .filter((entry) => !(entry && entry.store === row.store && entry.id === row.recordId));
      accepted.push({
        store: row.store, id: row.recordId,
        rev: Number(local && local.rev) || Number(current.rev) || 0, at: now,
      });
      await tx.put('meta', {
        key: NOT_ON_SERVER_ACCEPTED_META_KEY, value: accepted.slice(-100),
      });
    } else if (local && !local.deletedAt) {
      const safetyRow = await tx.get('meta', DISCARDED_LOCAL_ONLY_META_KEY);
      const safety = safetyRow && Array.isArray(safetyRow.value) ? safetyRow.value : [];
      safety.push({ store: row.store, id: row.recordId, body: local, discardedAt: now });
      await tx.put('meta', {
        key: DISCARDED_LOCAL_ONLY_META_KEY, value: safety.slice(-20),
      });
      await tx.put(row.store, {
        ...local, deletedAt: now, updatedAt: now, rev: (Number(local.rev) || 0) + 1,
      });
    }
    await tx.remove(OUTBOX_STORE, current.id);
    await dropDiscardMarkerInTx(tx, row.store, row.recordId);
    outcome = { settled: true, decision, store: row.store, id: row.recordId };
  });
  return outcome;
}

export async function settleConversionLockedPull(db, rowId, decision) {
  if (!['keep-local', 'accept-server'].includes(decision)) {
    return { settled: false, reason: 'unknown-decision' };
  }
  const row = await db.get(OUTBOX_STORE, rowId);
  if (!row || !row.rejected || row.direction !== 'pull'
    || row.reason !== 'conversion-locked-pull') {
    return { settled: false, reason: 'not-settleable' };
  }
  const seq = Number(row.pullSeq) || 0;
  let outcome = { settled: false, reason: 'not-settleable' };
  await db.tx([row.store, OUTBOX_STORE, 'meta', 'recordSync'], 'readwrite', async (tx) => {
    const current = await tx.get(OUTBOX_STORE, rowId);
    if (!current || !current.rejected || current.direction !== 'pull'
      || current.reason !== 'conversion-locked-pull') return;
    const now = new Date().toISOString();
    if (decision === 'keep-local') {
      const decisionsRow = await tx.get('meta', PULL_DECISIONS_META_KEY);
      const decisions = (decisionsRow && Array.isArray(decisionsRow.value)
        ? decisionsRow.value : [])
        .filter((entry) => !(entry && entry.store === row.store && entry.id === row.recordId));
      decisions.push({
        store: row.store, id: row.recordId, seq, decision: 'keep-local', at: now,
      });
      await tx.put('meta', { key: PULL_DECISIONS_META_KEY, value: decisions.slice(-100) });
      await tx.remove(OUTBOX_STORE, current.id);
      outcome = { settled: true, decision, store: row.store, id: row.recordId, seq };
      return;
    }
    // accept-server: never stomp a pending local edit of the same record —
    // that edit gets its own push verdict first.
    const pending = await tx.get(OUTBOX_STORE, `${row.store}\u0000${row.recordId}`);
    if (pending && !pending.rejected && pending.direction !== 'pull') {
      outcome = { settled: false, reason: 'pending-local-edit' };
      return;
    }
    const body = normalizeLegacyBody(row.store, { ...(current.body || {}) });
    if (!body.id || body.id !== row.recordId || !validateBody(row.store, body).ok) {
      outcome = { settled: false, reason: 'invalid-server-change' };
      return;
    }
    await tx.put(row.store, body);
    await tx.put('recordSync', {
      id: `${row.store}:${row.recordId}`, store: row.store, recordId: row.recordId, seq,
    });
    await tx.remove(OUTBOX_STORE, current.id);
    // Any earlier keep-local decision for this record is superseded.
    const decisionsRow = await tx.get('meta', PULL_DECISIONS_META_KEY);
    const decisions = (decisionsRow && Array.isArray(decisionsRow.value)
      ? decisionsRow.value : [])
      .filter((entry) => !(entry && entry.store === row.store && entry.id === row.recordId));
    await tx.put('meta', { key: PULL_DECISIONS_META_KEY, value: decisions });
    // Free the cursor past this seq, but never past another blocked change.
    const remaining = (await tx.getAll(OUTBOX_STORE))
      .filter((entry) => entry.rejected && entry.direction === 'pull'
        && Number(entry.pullSeq) > 0)
      .map((entry) => Number(entry.pullSeq));
    const cursorRow = await tx.get('meta', 'syncCursor');
    const cursor = Number(cursorRow && cursorRow.value) || 0;
    const earliest = remaining.length ? Math.min(...remaining) : null;
    const next = earliest !== null && earliest <= seq
      ? Math.min(cursor, Math.max(0, earliest - 1))
      : Math.max(cursor, seq);
    if (next !== cursor) await tx.put('meta', { key: 'syncCursor', value: next });
    outcome = { settled: true, decision, store: row.store, id: row.recordId, seq, cursor: next };
  });
  return outcome;
}
