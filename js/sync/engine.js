// Sync engine: push debounce, pull cadence, conflict resolution, wipe protection.
//
// Rules that matter and are easy to get wrong:
//  - A pull page is applied in ONE IndexedDB transaction together with the new cursor,
//    so a crash can never leave the cursor ahead of the data.
//  - A record with a pending local edit is never overwritten by a pull. The local edit
//    keeps its old base seq, is pushed, and the server's concurrency result decides.
//  - A device that has synced before never pushes an empty database: it re-pulls first.
//  - Demo mode never syncs, and its database is never opened by this engine.
//  - Derived stores (stockMovements, aggregates) are rebuilt once after the pull, not
//    once per record.

import { SYNCED_STORES } from '../db.js';
import * as api from './api.js';
import {
  listPending, markSent, markRejected, pendingCount, rejectedCount, batchIdFor,
  listDiscardVerify, DISCARD_VERIFY_META_KEY,
  discardRejected, discardAllRejected, retryRejected, retryAllRejected, contentFingerprint,
  settleNotOnServer, settleConversionLockedPull, listPullDecisions,
  NOT_ON_SERVER_ACCEPTED_META_KEY,
} from './outbox.js';
import { storeRule, normalizeLegacyBody, validateBody } from './rules.js';
import { setServerTime, syncedNow, serverNow } from './clock.js';
import { PROTOCOL_VERSION } from '../config/backend.js';
import { shrinkLogoDataUrl, logoFitsSync } from '../docs/logo.js';
import { conversionChangeLocked } from '../domain/qty.js';
import { SESSION_KEY } from '../auth/session.js';

export { pullOutcomeToast } from './status.js';

export const SYNC_TIMINGS = {
  pushDebounceMs: 3000,
  pullIntervalMs: 120000,
  pullLimit: 500,
  pushBatchLimit: 200,
  // The Worker refuses a push body over 1 MB. A batch is cut by bytes as well as by count so
  // that a queue of large bodies never builds a request the server will not take; the margin
  // leaves room for the envelope and the batch id.
  pushMaxBytes: 600000,
  requestTimeoutMs: api.SYNC_TIMEOUT_MS,
  backoffStartMs: 5000,
  backoffMaxMs: 300000,
  maxPushRounds: 50,
  maxPullPages: 400,
};

/** The timestamp every default settings row carries: older than any real edit. */
export const DEFAULT_STAMP = '1970-01-01T00:00:00.000Z';

export class SyncEngineNotAvailableError extends Error {
  constructor(what) {
    super(`${what} is delivered in milestone 2`);
    this.name = 'SyncEngineNotAvailableError';
  }
}

export class SyncBlockedError extends Error {
  constructor(kind, details) {
    super(kind);
    this.name = 'SyncBlockedError';
    this.kind = kind;
    this.details = details || null;
  }
}

/**
 * Wipe protection. A device that has synced before must never push the absence of
 * data: an empty local database means "this device was cleared or restored", not
 * "everything was deleted".
 */
export function guardAgainstEmptyPush({ hasSyncedBefore, empty }) {
  if (hasSyncedBefore && empty) return { safe: false, reason: 'local-empty' };
  return { safe: true, reason: null };
}

function isDefaultRecord(body) {
  return Boolean(body) && body.updatedAt === DEFAULT_STAMP && Number(body.rev || 0) === 0;
}

function cleanBody(store, body) {
  const rule = storeRule(store);
  if (!body) return body;
  // Heal pre-3.3.7 shapes before they reach the tightened server rules, so a
  // legitimate old book seeds instead of stranding records as rejected.
  const healed = normalizeLegacyBody(store, body);
  if (!rule || !rule.neverSync || !rule.neverSync.length) return healed;
  const copy = { ...healed };
  for (const key of rule.neverSync) delete copy[key];
  return copy;
}

function recordKey(store, id) {
  return `${store}\u0000${id}`;
}

/** One queued row as the change the server takes; `restore` marks a deliberate resurrection. */
function changeFor(row, baseSeqs) {
  return {
    store: row.store,
    id: row.recordId,
    baseSeq: baseSeqs.get(recordKey(row.store, row.recordId)) || 0,
    deleted: Boolean(row.body && row.body.deletedAt),
    body: cleanBody(row.store, row.body),
    ...(row.restore === true ? { restore: true } : {}),
    ...(row.stockTimelineOverride === true ? { stockTimelineOverride: true } : {}),
    // P0-03: the coalesced cheque undo step rides the change so the
    // Worker can judge stored -> via -> final as the legal sequence.
    ...(row.chequeViaBody && row.chequeViaBody.cheque
      ? { chequeViaBody: cleanBody(row.store, row.chequeViaBody) } : {}),
    ...(typeof row.logoShrinkOf === 'string' && row.logoShrinkOf
      ? { logoShrinkOf: row.logoShrinkOf } : {}),
  };
}

function estimateChangeBytes(row) {
  const body = cleanBody(row.store, row.body);
  const via = row.chequeViaBody ? JSON.stringify(cleanBody(row.store, row.chequeViaBody)).length : 0;
  return JSON.stringify({ store: row.store, id: row.recordId, baseSeq: 0, deleted: false, body }).length + via + 64;
}

/**
 * A prefix of the queue that fits the count cap AND the byte cap. At least one row is always
 * taken, so a single oversized record is sent alone and comes back as its own rejection
 * instead of blocking the queue forever.
 */
function takeBatch(rows, maxCount, maxBytes) {
  const picked = [];
  let bytes = 0;
  for (const row of rows) {
    if (picked.length >= maxCount) break;
    const size = estimateChangeBytes(row);
    if (picked.length && bytes + size > maxBytes) break;
    picked.push(row);
    bytes += size;
  }
  return picked;
}

/** The server's two refusals that mean "this request is too big", both HTTP 413. */
function isPayloadTooLarge(error) {
  return error instanceof api.SyncHttpError
    && (error.status === 413 || error.code === 'payload-too-large' || error.code === 'too-many-changes');
}

/**
 * A 500/503 on push is how Cloudflare reports Error 1102 (the Worker was
 * killed over the free-tier CPU budget) — the batch itself was too heavy.
 * Retrying the same size forever never drains; halving like a 413 does.
 * A single record that still 500s is NOT rejected: it stays queued and the
 * normal backoff retries it, because a server fault is not the record's.
 */
function isServerCpuFailure(error) {
  return error instanceof api.SyncHttpError && (error.status === 500 || error.status === 503);
}

function isOnline() {
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine !== false;
}

export function createSyncEngine({ store, db, getSession, statusStore, mode = 'real', ensureAccess, pullBeforeFirstPush = false, onFirstPull, onRemoteData, onNeedsLogin, onBlocked, onProgress } = {}) {
  const state = {
    started: false,
    running: false,
    rerun: false,
    lastSyncAt: null,
    checkedThisRun: false,
    lastError: null,
    backoffMs: 0,
    blocked: null,
    // Conversion-locked pull changes still unapplied after the last pull:
    // [{ store, id, seq }]. Non-empty means the last pull was partial, never
    // a plain success, however much else it applied.
    pullBlocked: [],
    pullIncomplete: false,
    initialDone: false,
    applied: 0,
    retryTimer: null,
    intervalTimer: null,
    debounceTimer: null,
    listeners: [],
  };

  /**
   * THE one lock. Every operation that pushes, pulls or discards/retries a
   * rejected row runs inside it, in arrival order, so none of them can race
   * another: a discard cannot slip between a push deciding the same row, a
   * full re-pull cannot interleave with a running sync, and two pulls can
   * never fight over the cursor. `syncNow` keeps its busy/rerun contract
   * (it never queues); the explicit operations queue and run to completion.
   * Internal *Locked bodies assume the lock is held and must never call a
   * public wrapper (that would queue behind themselves).
   */
  let lockTail = Promise.resolve();
  let lockBusy = 0;
  function withSyncLock(fn) {
    lockBusy += 1;
    const run = lockTail.then(async () => {
      state.running = true;
      try {
        return await fn();
      } finally {
        state.running = false;
        lockBusy -= 1;
        await publish().catch(() => {});
        if (lockBusy === 0 && state.rerun) {
          state.rerun = false;
          noteChange();
        }
      }
    });
    lockTail = run.then(() => undefined, () => undefined);
    return run;
  }

  async function publish() {
    const session = getSession ? getSession() : null;
    const linked = Boolean(session && session.workspaceId);
    let pending = 0;
    let rejected = 0;
    let queueUnreadable = false;
    try {
      pending = await pendingCount(db);
      rejected = await rejectedCount(db);
      // A discarded rejected row awaiting its verification re-pull is still
      // an unrepaired divergence: it keeps the pill on 'rejected' until the
      // reset scan proves the server copy landed (or re-flags the record).
      rejected += (await listDiscardVerify(db)).length;
    } catch {
      // An unreadable queue is unknown, not empty: never report «متزامن»
      // over a queue we could not read.
      queueUnreadable = true;
      pending = 0;
      rejected = 0;
    }
    let statusState = 'local';
    if (linked) {
      if (state.blocked && state.blocked.kind === 'protocol') statusState = 'protocol';
      else if (state.blocked && state.blocked.kind === 'revoked') statusState = 'locked';
      else if (state.blocked) statusState = 'error';
      else if (state.lastError === 'login-required' || !session.token
        || (session.expiresAt && Date.parse(session.expiresAt) <= serverNow())) statusState = 'locked';
      // A rejected change is never silent and never "synced": it outranks
      // offline/syncing/pending until the member retries or discards it.
      else if (queueUnreadable) statusState = 'error';
      else if (rejected > 0) statusState = 'rejected';
      // A pull that stopped before the end of the server log (or left a
      // blocked change unapplied) is not «متزامن», however empty the queue.
      else if (state.pullIncomplete) statusState = 'error';
      else if (!isOnline()) statusState = 'offline';
      else if (state.running) statusState = 'syncing';
      else if (state.lastError) statusState = 'error';
      else if (pending > 0) statusState = 'pending';
      else statusState = state.checkedThisRun ? 'synced' : 'waiting';
    }
    if (statusStore) {
      statusStore.set({
        state: statusState,
        linked,
        pendingChanges: pending,
        rejectedChanges: rejected,
        lastSyncAt: state.lastSyncAt,
        message: queueUnreadable ? 'queue-unreadable'
          : (state.pullIncomplete && !state.lastError ? 'pull-incomplete' : state.lastError),
        blocked: state.blocked,
        pullBlockedSeq: state.pullBlocked.length
          ? Math.min(...state.pullBlocked.map((row) => Number(row.seq) || 0))
          : null,
        pullBlockedCount: state.pullBlocked.length,
        pullBlockedReason: state.pullBlocked.length
          ? (state.pullBlocked[0].reason || 'conversion-locked-pull') : null,
      });
    }
    return statusState;
  }

  /**
   * Protocol guard: the server says which client protocol it still accepts. Below it the
   * engine stops pushing and pulling (local work keeps working) and reports 'protocol'.
   */
  function checkProtocol(response) {
    if (!response) return;
    const minimum = Number(response.minClientProtocol);
    if (Number.isFinite(minimum) && minimum > PROTOCOL_VERSION) {
      throw new api.SyncHttpError(426, 'client-too-old', { minClientProtocol: minimum, clientProtocolVersion: PROTOCOL_VERSION });
    }
  }

  function checkWorkspace(response, session) {
    if (!response || !response.workspaceId || !session || !session.workspaceId) return;
    if (response.workspaceId !== session.workspaceId) {
      throw new api.SyncHttpError(409, 'workspace-mismatch', { serverWorkspaceId: response.workspaceId });
    }
  }

  /**
   * Is this device still linked to the workspace a request was made for?
   * Unlinking (clearSession) clears the licence lock, the cursor and the
   * persisted session, but a sync already in flight still lands afterwards
   * — its pages, batch results, cursor and licence answer all belong to
   * the link that no longer exists and must never touch the now-local
   * book. Every page fetch, batch send and result/cursor application
   * below is guarded by this check. The in-memory session catches an
   * unlink in this tab; the persisted row catches one in another tab
   * whose broadcast has not been handled yet (clearSession writes the
   * row back as value:null, so a missing row — a session this engine was
   * handed without persisting — is not an unlink).
   */
  async function stillLinkedTo(session) {
    if (!session || !session.workspaceId) return false;
    const current = getSession ? getSession() : null;
    if (current && current.workspaceId !== session.workspaceId) return false;
    try {
      const row = await db.get('meta', SESSION_KEY);
      if (row && (!row.value || row.value.workspaceId !== session.workspaceId)) return false;
    } catch { /* unreadable meta: the in-memory check above already passed */ }
    return true;
  }

  /**
   * The persisted half of stillLinkedTo, read INSIDE a write transaction
   * whose scope includes meta: the check and the write commit together,
   * so another tab's unlink cannot slip between them — it either commits
   * first (seen here, the write is skipped) or after (its clearSession
   * overwrites whatever this transaction wrote).
   */
  async function persistedLinkMatchesInTx(tx, session) {
    if (!session || !session.workspaceId) return false;
    const row = await tx.get('meta', SESSION_KEY);
    return !row || Boolean(row.value && row.value.workspaceId === session.workspaceId);
  }

  /**
   * Writes meta entries ONLY while this device is still linked to the
   * session's workspace — the persisted session is read and the entries
   * written in ONE meta transaction, so another tab's unlink (or unlink
   * + re-link to a new workspace) cannot slip between a stillLinkedTo
   * check and the write and have sync state resurrect over the unlinked
   * book or land in the new one. The in-memory session catches this
   * tab's unlink before the transaction; a missing persisted row is not
   * an unlink (a session handed to the engine without persisting),
   * matching stillLinkedTo. No session named means no guard (local
   * callers). Returns whether the entries were applied; a guard refusal
   * is false, a storage failure still throws.
   */
  async function writeMetaIfLinked(session, entries) {
    if (session && session.workspaceId) {
      const current = getSession ? getSession() : null;
      if (current && current.workspaceId !== session.workspaceId) return false;
    }
    let applied = false;
    await db.tx(['meta'], 'readwrite', async (tx) => {
      if (session && session.workspaceId
        && !(await persistedLinkMatchesInTx(tx, session))) return;
      applied = true;
      for (const [key, value] of Object.entries(entries)) {
        await tx.put('meta', { key, value });
      }
    });
    return applied;
  }

  /** The pull outcome shape callers already handle, for a dropped link. */
  function unlinkedPullOutcome(partial = {}) {
    return {
      applied: 0, keptLocal: 0, pages: 0, settingsChanged: false,
      settingsLandedIds: [], settingsKeptIds: [],
      blocked: [], blockedSeq: null, blockedCount: 0, blockedReason: null,
      diverged: [], divergedCount: 0, unverifiedDiscardCount: 0,
      cursor: 0, complete: false, unlinked: true, ...partial,
    };
  }

  /**
   * The caller tail of a pull: hasSyncedBefore and lastSyncAt land
   * together in ONE session-conditioned meta transaction (never a check
   * then separate setMeta writes an unlink could slip between), and the
   * in-memory sync state is claimed only when that transaction applied.
   * A link that dropped after the pull — or in the tail window itself —
   * reports unlinked and claims nothing: no lastSyncAt, no
   * checkedThisRun, over the unlinked or newly linked book.
   */
  async function finishPullTail(session, pulled) {
    if (pulled.unlinked
      || (session && session.workspaceId && !(await stillLinkedTo(session)))) {
      return { unlinked: true, pullClean: false };
    }
    const pullClean = pulled.complete === true && !(pulled.blockedCount > 0);
    if (pullClean) {
      const at = syncedNow();
      const applied = await writeMetaIfLinked(session, {
        hasSyncedBefore: true, lastSyncAt: at,
      });
      if (!applied) return { unlinked: true, pullClean: false };
      state.lastSyncAt = at;
    }
    state.checkedThisRun = pullClean;
    return { unlinked: false, pullClean };
  }

  /**
   * Applies a licence answer only while its link is still this device's.
   * The in-memory check catches this tab's unlink before it persists; the
   * store then re-checks the persisted session and writes the lock in ONE
   * meta transaction, so another tab's unlink cannot commit between the
   * check and the write and have the lock land over the unlinked book.
   */
  async function applyLicenseLocked(session, locked) {
    if (!session || !session.workspaceId) return false;
    if (!(await stillLinkedTo(session))) return false;
    if (typeof store.setLicenseLockedIfLinked === 'function') {
      return store.setLicenseLockedIfLinked(session.workspaceId, locked);
    }
    if (typeof store.setLicenseLocked !== 'function') return false;
    await store.setLicenseLocked(locked);
    return true;
  }

  async function readBaseSeqs(rows) {
    const map = new Map();
    const stored = await db.getAll('recordSync');
    for (const row of stored) map.set(recordKey(row.store, row.recordId), Number(row.seq) || 0);
    const out = new Map();
    for (const row of rows) out.set(recordKey(row.store, row.recordId), map.get(recordKey(row.store, row.recordId)) || 0);
    return out;
  }

  async function setBaseSeq(storeName, recordId, seq, session = null) {
    if (!Number.isFinite(seq)) return false;
    const row = { id: `${storeName}:${recordId}`, store: storeName, recordId, seq: Number(seq) };
    if (!session || !session.workspaceId) {
      await db.put('recordSync', row);
      return true;
    }
    // A base seq is sync state clearSession wipes: writing one for a link
    // that has since dropped resurrects it over the unlinked book. Check
    // the persisted session in the same transaction as the write.
    let applied = false;
    await db.tx(['meta', 'recordSync'], 'readwrite', async (tx) => {
      if (!(await persistedLinkMatchesInTx(tx, session))) return;
      applied = true;
      await tx.put('recordSync', row);
    });
    return applied;
  }

  /**
   * Why a server change cannot land, or null when it can. The same healed
   * shape the server stores is validated with the same rules the server
   * applies, so a legacy body lands healed (reads agree before and after
   * sync) while a genuinely corrupt one — unknown store/field, id mismatch,
   * a value no editor could write — is refused VISIBLY instead of being
   * skipped while the cursor advances over it, or landed to poison reads.
   * Device-local fields are stripped first: the server's copy never carries
   * them legitimately, and their presence is not corruption of the record.
   */
  function healedServerBody(change) {
    const rule = storeRule(change.store);
    const body = { ...(change.body || {}) };
    if (rule && rule.neverSync) for (const key of rule.neverSync) delete body[key];
    return normalizeLegacyBody(change.store, body);
  }
  function serverChangeProblem(change) {
    if (!change || !storeRule(change.store)) return 'unknown-store';
    if (typeof change.id !== 'string' || !change.id) return 'missing-id';
    if (!change.body || typeof change.body !== 'object' || Array.isArray(change.body)) return 'invalid-body';
    if (change.body.id !== change.id) return 'id-mismatch';
    const seq = Number(change.seq);
    if (!Number.isFinite(seq) || seq <= 0) return 'invalid-seq';
    const verdict = validateBody(change.store, healedServerBody(change));
    return verdict.ok ? null : (verdict.reason || 'invalid-body');
  }
  /**
   * Holds the cursor before a blocked server change and flags it visibly.
   * With a session named, the persisted link is re-checked inside the same
   * transaction: a blocked row (and a rewound cursor) for a link that has
   * since dropped must not land on the unlinked book. Returns applied.
   */
  async function flagBlockedServerChange(storeName, body, seq, reason, session = null) {
    const safeBody = body && typeof body === 'object' && !Array.isArray(body)
      ? body : { id: (body && body.id) || 'unknown' };
    const blockedSeq = Number(seq) || 0;
    let applied = false;
    await db.tx(['outbox', 'meta'], 'readwrite', async (tx) => {
      if (session && session.workspaceId
        && !(await persistedLinkMatchesInTx(tx, session))) return;
      applied = true;
      await tx.put('outbox', pullRejectedRow(storeName, safeBody, blockedSeq, reason));
      if (blockedSeq > 0) {
        const cursorRow = await tx.get('meta', 'syncCursor');
        const cursor = Number(cursorRow && cursorRow.value) || 0;
        if (cursor > blockedSeq - 1) {
          await tx.put('meta', { key: 'syncCursor', value: blockedSeq - 1 });
        }
      }
    });
    if (!applied) return false;
    state.pullBlocked = [{ store: storeName, id: safeBody.id, seq: blockedSeq, reason }];
    store.invalidate();
    return true;
  }


  /**
   * Both settings rows rebase the same way. A queued/rejected
   * logo-shrink row must never outlive the logo it
   * shrank. When a newer logo lands locally (conflict winner or pull),
   * the row's body still carries the shrink of the OLD logo, and the
   * landed seq makes its next push «sequential» on the server — the
   * fingerprint guard no longer fires and the stale shrink stomps the
   * newer logo silently. Rebase the row onto the landed body instead:
   * only the fields edited disjointly after the shrink queued (recorded
   * on the row, or derived against the sent body for rows queued by an
   * older build) ride over; every other field is the winner's, and the
   * fingerprint is dropped. If the landed logo IS the shrink's source,
   * the shrink is still valid and the row is left alone.
   *
   * The same landing must also rebase edits made while the batch was
   * in flight — above all an explicit logo choice (or its clearing),
   * which drops the fingerprint when saved: its queued body is based
   * on the pre-winner row, so pushing it sequential on the winner's
   * seq reverts winner fields the user never touched, and a disjoint
   * edit after the landing replaced the row whole from local (the
   * winner) and silently dropped the explicit logo. Fields that
   * differ from the sent body are exactly what the user touched during
   * the flight; those ride over, the rest is the winner's.
   *
   * Rebased fields are recorded as logoCarriedFields on the row and
   * applied locally even when the row is rejected: once the winner
   * overwrote local settings they live only in the row's body, so a
   * later landing or a whole-row replacement by the next edit must
   * carry them again instead of dropping them silently.
   */
  // Fields touched after the landed row last changed THAT field. Pull
  // delivers only the latest settings row: an edit made after a first
  // winner but before a second winner that never touched the field
  // predates the landed row's updatedAt, yet must ride over it — the
  // landed row's per-field stamps say when each field actually moved.
  // A field with no stamp (row written before stamps existed) falls
  // back to the row's updatedAt, the previous judgement. A second
  // winner that DID change the field after the edit stamps it later,
  // so the edit does not ride and there is no reverse stomp.
  const SETTINGS_META_FIELDS = ['id', 'rev', 'createdAt', 'createdBy',
    'updatedAt', 'updatedBy', 'deviceId', 'deletedAt', 'fieldUpdatedAt'];
  function settingsNeverSyncFields() {
    const rule = storeRule('settings');
    return new Set(rule && Array.isArray(rule.neverSync) ? rule.neverSync : []);
  }
  function touchedAfterWinnerFields(fieldAt, landedBody) {
    const landedAt = Date.parse((landedBody && landedBody.updatedAt) || '');
    const stamps = landedBody && landedBody.fieldUpdatedAt
      && typeof landedBody.fieldUpdatedAt === 'object' ? landedBody.fieldUpdatedAt : {};
    const neverSync = settingsNeverSyncFields();
    return Object.keys(fieldAt || {}).filter((key) => {
      if (neverSync.has(key) || SETTINGS_META_FIELDS.includes(key)) return false;
      const at = Date.parse(fieldAt[key] || '');
      const winnerAt = Date.parse(stamps[key] || '');
      const judgedAgainst = Number.isFinite(winnerAt) ? winnerAt : landedAt;
      return Number.isFinite(at) && Number.isFinite(judgedAgainst) && at > judgedAgainst;
    });
  }
  const sameSettingValue = (left, right) => JSON.stringify(left) === JSON.stringify(right);
  const isPlainSettingObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  // A composite field with a recorded first-touch base merges three-way:
  // disjoint sub-fields/groups/items from both sides survive, a removal
  // on either side stands, and a leaf both sides changed goes to the
  // side that touched the field later (preferLanded when the landed
  // stamp is after the local touch — the same-field guard).
  function mergeCompositeSetting(base, landed, local, preferLanded) {
    if (sameSettingValue(local, base)) return landed;
    if (sameSettingValue(landed, base)) return local;
    if (Array.isArray(base) && Array.isArray(landed) && Array.isArray(local)) {
      const keyOf = (item) => JSON.stringify(item);
      const baseKeys = new Set(base.map(keyOf));
      const localKeys = new Set(local.map(keyOf));
      const merged = [];
      const seen = new Set();
      for (const item of landed) {
        // A base item the local side removed stays removed; a landed
        // addition (not in base) always stands.
        if (baseKeys.has(keyOf(item)) && !localKeys.has(keyOf(item))) continue;
        if (!seen.has(keyOf(item))) { seen.add(keyOf(item)); merged.push(item); }
      }
      for (const item of local) {
        if (baseKeys.has(keyOf(item))) continue; // landed removal stands
        if (!seen.has(keyOf(item))) { seen.add(keyOf(item)); merged.push(item); }
      }
      return merged;
    }
    if (isPlainSettingObject(base) && isPlainSettingObject(landed) && isPlainSettingObject(local)) {
      const merged = {};
      const keys = new Set([...Object.keys(base), ...Object.keys(landed), ...Object.keys(local)]);
      for (const key of keys) {
        const value = mergeCompositeSetting(base[key], landed[key], local[key], preferLanded);
        if (value !== undefined) merged[key] = value;
      }
      return merged;
    }
    return preferLanded ? landed : local;
  }
  function isCompositeSetting(value) {
    return Array.isArray(value) || isPlainSettingObject(value);
  }
  // Composite fields the queued row actually changed from their base:
  // eligible to merge over a winner even when the winner stamped the
  // field later, because the disjoint sub-fields are not the winner's
  // to lose and the same leaves are judged inside the merge.
  function compositeMergeFields(row, landedBody) {
    const base = row && row.settingsFieldBase && typeof row.settingsFieldBase === 'object'
      ? row.settingsFieldBase : {};
    const neverSync = settingsNeverSyncFields();
    return Object.keys(base).filter((field) => !neverSync.has(field)
      && !SETTINGS_META_FIELDS.includes(field)
      && row.body && field in row.body
      && isCompositeSetting(base[field])
      && !sameSettingValue(row.body[field], base[field])
      && (!landedBody || !sameSettingValue(row.body[field], landedBody[field])));
  }

  async function rebaseSettingsRowInTx(tx, landedBody, options = {}) {
    if (!landedBody || !['public', 'private'].includes(landedBody.id)) return false;
    const row = await tx.get('outbox', `settings\u0000${landedBody.id}`);
    if (!row) return false;
    const hasShrink = landedBody.id === 'public'
      && typeof row.logoShrinkOf === 'string' && Boolean(row.logoShrinkOf);
    const neverSync = settingsNeverSyncFields();
    const carried = (Array.isArray(row.logoCarriedFields) ? row.logoCarriedFields : [])
      .filter((field) => !neverSync.has(field) && !SETTINGS_META_FIELDS.includes(field));
    const rowNewerThanSent = Boolean(options.sentBody)
      && options.sentRev !== undefined && options.sentRev !== null
      && (Number(row.rev) || 0) > (Number(options.sentRev) || 0);
    // Fields the user touched after this winner was saved — an explicit
    // logo (or its clearing) queued before the pull, a disjoint edit
    // queued before the pull, an edit over a carried row before a newer
    // second winner — ride over the winner; fields touched before it
    // are the winner's, never a revert to the pre-winner body. A
    // quarantined row (edited before linking, or by a non-owner) never
    // rides over the owner's landing on its own; only an explicit
    // retry decision may rebase it (allowQuarantinedTouch).
    const fieldAt = row.settingsFieldAt && typeof row.settingsFieldAt === 'object'
      ? row.settingsFieldAt : {};
    const quarantined = row.rejected
      && ['settings-before-link', 'owner-only'].includes(row.reason)
      && !options.allowQuarantinedTouch;
    const touchedAfterWinner = quarantined ? [] : touchedAfterWinnerFields(fieldAt, landedBody);
    const compositeFields = quarantined ? [] : compositeMergeFields(row, landedBody);
    if (!hasShrink && !carried.length && !rowNewerThanSent
      && !touchedAfterWinner.length && !compositeFields.length) return false;
    if (hasShrink && !carried.length && !rowNewerThanSent && !touchedAfterWinner.length
      && !compositeFields.length
      && contentFingerprint(String(landedBody.logoDataUrl || '')) === row.logoShrinkOf) return false;
    if (options.requireLogoMoved && !carried.length && !rowNewerThanSent
      && !touchedAfterWinner.length && !compositeFields.length
      && landedBody.logoDataUrl === (row.body && row.body.logoDataUrl)) return false;
    const fields = new Set([
      ...carried,
      ...(Array.isArray(row.logoShrinkFields) ? row.logoShrinkFields : []),
      ...touchedAfterWinner,
      ...compositeFields,
    ]);
    if (options.sentBody && row.body) {
      for (const key of Object.keys(row.body)) {
        if (JSON.stringify(row.body[key]) !== JSON.stringify(options.sentBody[key])) fields.add(key);
      }
    }
    for (const key of [...SETTINGS_META_FIELDS, ...neverSync]) fields.delete(key);
    // A carried/recorded scalar field the landed row changed AFTER the
    // local touch is the winner's, even though it was carried over an
    // earlier winner: the second winner changing the same field wins,
    // with no reverse stomp from the carried row. A composite field
    // with a base merges instead, judging same leaves by that stamp.
    const landedStamps = landedBody.fieldUpdatedAt
      && typeof landedBody.fieldUpdatedAt === 'object' ? landedBody.fieldUpdatedAt : {};
    const fieldBase = row.settingsFieldBase && typeof row.settingsFieldBase === 'object'
      ? row.settingsFieldBase : {};
    for (const field of [...fields]) {
      const at = Date.parse(fieldAt[field] || '');
      const winnerAt = Date.parse(landedStamps[field] || '');
      if (Number.isFinite(at) && Number.isFinite(winnerAt) && at <= winnerAt
        && !compositeFields.includes(field)) fields.delete(field);
    }
    // The sent row itself needs no rebase when it carries no disjoint
    // field: markSent removes it and the winner stands. With disjoint
    // fields recorded (retry of a rejected row before any repull), it
    // rebases and stays queued for exactly those fields.
    if (options.sentRev !== undefined && options.sentRev !== null
      && (Number(row.rev) || 0) <= (Number(options.sentRev) || 0)
      && fields.size === 0) return false;
    if (rowNewerThanSent && fields.size === 0) {
      // A REJECTED row is the owner's undecided decision, never a
      // reverted in-flight edit: leave it (and its refused body) exactly
      // as it stands for the ghost judgement that follows this rebase —
      // stamp/recordSync/adopted-first-landing decides whether this
      // winner clears it (round50 F-06).
      if (row.rejected) return false;
      // Edited during the flight and reverted to the sent body: nothing
      // differs from what the server judged, so the row has nothing to
      // push — drop it rather than let its pre-winner body push
      // sequential over the winner.
      await tx.remove('outbox', row.id);
      return true;
    }
    const rebased = { ...landedBody };
    // Device-only fields live in the local row, never in the winner:
    // keep the local values whatever the landed body carried.
    if (row.body) {
      for (const key of neverSync) {
        if (row.body[key] !== undefined) rebased[key] = row.body[key];
      }
    }
    const mergedComposite = new Set();
    for (const field of fields) {
      if (!row.body || !(field in row.body)) continue;
      if (compositeFields.includes(field) && field in fieldBase) {
        const at = Date.parse(fieldAt[field] || '');
        const winnerAt = Date.parse(landedStamps[field] || '');
        rebased[field] = mergeCompositeSetting(
          fieldBase[field], landedBody[field], row.body[field],
          Number.isFinite(at) && Number.isFinite(winnerAt) && at <= winnerAt,
        );
        mergedComposite.add(field);
      } else {
        rebased[field] = row.body[field];
      }
    }
    rebased.rev = Math.max(
      Number(landedBody.rev) || 0, Number(row.rev) || 0,
      Number(row.body && row.body.rev) || 0,
    ) + 1;
    rebased.updatedAt = new Date().toISOString();
    const rebasedStamps = {};
    for (const [key, at] of Object.entries(landedStamps)) {
      if (!neverSync.has(key) && !SETTINGS_META_FIELDS.includes(key)) rebasedStamps[key] = at;
    }
    for (const field of fields) {
      const at = fieldAt[field]
        || (row.body && row.body.fieldUpdatedAt && row.body.fieldUpdatedAt[field]);
      if (!at) continue;
      // A merged composite's last change is the later of the two sides;
      // a scalar keeps its original touch time.
      rebasedStamps[field] = mergedComposite.has(field) && landedStamps[field]
        && Date.parse(landedStamps[field]) > Date.parse(at)
        ? landedStamps[field] : at;
    }
    if (Object.keys(rebasedStamps).length) rebased.fieldUpdatedAt = rebasedStamps;
    else delete rebased.fieldUpdatedAt;
    if (row.body && row.body.updatedBy) rebased.updatedBy = row.body.updatedBy;
    if (row.body && row.body.deviceId) rebased.deviceId = row.body.deviceId;
    const next = { ...row, body: rebased, rev: rebased.rev, at: rebased.updatedAt };
    delete next.logoShrinkOf;
    delete next.logoShrinkFields;
    if (fields.size) next.logoCarriedFields = [...fields];
    else delete next.logoCarriedFields;
    // The merged body now stands on this winner: its base for the next
    // landing is the winner's value, or a later winner removing a
    // sub-field this merge kept would see it as a local addition and
    // resurrect it.
    if (mergedComposite.size) {
      const nextBase = { ...fieldBase };
      for (const field of mergedComposite) nextBase[field] = landedBody[field];
      next.settingsFieldBase = nextBase;
    }
    await tx.put('outbox', next);
    if (options.applyLocal) await tx.put('settings', rebased);
    return true;
  }

  /**
   * A push-rejected row is a ghost once a NEWER server version of its
   * record lands over the local copy: the refused body is no longer in
   * the book, whatever its rev/stamp said (a local rev/stamp can run
   * ahead of the server's without the refused edit being any less
   * refused), and retrying it could only push that superseded body back
   * over the official one. Settings are no exception — with boundaries:
   * a row that is a decision awaiting the owner is not a ghost and
   * survives the landing for its explicit retry: a quarantined settings
   * edit (before-link / owner-only), a duplicate-opening refusal (retry
   * once the server row holding the key is gone), a rebased settings row
   * still carrying disjoint fields, or a still-valid logo shrink.
   *
   * The seq boundary (round49 F-06): a reset pull REPLAYS the very server
   * version the edit was rejected against. That landing is not a newer
   * version superseding the refusal — it is the known base coming back
   * over the local book, and deleting the row there silently discards a
   * decision the owner never made. Only a landed seq strictly greater
   * than the rejection base clears the row. The base is the stamp
   * markRejected recorded on the row; a legacy row without one falls
   * back to recordSync BEFORE this landing, and is stamped with it when
   * kept — a reset pull's older page regresses recordSync, and without
   * the stamp the base page after it would look newer than the regressed
   * value and delete the decision.
   *
   * Both bases absent (round50): a legacy row with no stamp whose
   * recordSync was wiped by an unlink (clearSession clears every base)
   * meets its first landing after re-linking with no way to tell the
   * rejection base from a newer version — treating the missing base as
   * 0 made any landed seq look newer and deleted the decision silently.
   * That first landing is adopted as the base instead: the row is
   * stamped with the landed seq and kept for the owner, and only a
   * strictly newer version landing later clears it. Adoption runs
   * before the owner-decision exemptions below so those rows carry the
   * adopted stamp too; the exemptions still govern every later landing.
   * Pull-direction rows are the blocked-change markers, cleaned by
   * their own seq rule, never here.
   */
  async function clearGhostRejectedInTx(tx, storeName, recordId, landedBody, landedSeq, baseSeqBeforeLanding) {
    const row = await tx.get('outbox', `${storeName}\u0000${recordId}`);
    if (!row || !row.rejected || row.direction === 'pull') return;
    const stamped = row.rejectedBaseSeq;
    // Only a real numeric stamp counts: ''/false/[] would coerce to a
    // fabricated base 0 exactly like the missing recordSync did.
    const hasStamp = typeof stamped === 'number'
      && Number.isFinite(stamped) && stamped >= 0;
    const hasRecordSyncBase = baseSeqBeforeLanding !== undefined
      && baseSeqBeforeLanding !== null && Number.isFinite(Number(baseSeqBeforeLanding));
    if (!hasStamp && !hasRecordSyncBase) {
      await tx.put('outbox', { ...row, rejectedBaseSeq: Number(landedSeq) || 0 });
      return;
    }
    if (['settings-before-link', 'owner-only', 'duplicate-opening-balance'].includes(row.reason)) return;
    if (storeName === 'settings') {
      const carried = Array.isArray(row.logoCarriedFields) && row.logoCarriedFields.length > 0;
      const shrinkStillValid = typeof row.logoShrinkOf === 'string' && Boolean(row.logoShrinkOf)
        && contentFingerprint(String((landedBody && landedBody.logoDataUrl) || '')) === row.logoShrinkOf;
      if (carried || shrinkStillValid) return;
    }
    const baseSeq = hasStamp ? Number(stamped) : Number(baseSeqBeforeLanding);
    if ((Number(landedSeq) || 0) > baseSeq) {
      await tx.remove('outbox', row.id);
      return;
    }
    // Known-version replay (or older): the decision survives. Stamp a
    // legacy row now, while the pre-landing base is still known.
    if (!hasStamp) await tx.put('outbox', { ...row, rejectedBaseSeq: baseSeq });
  }

  async function applyServerRecordLocked(storeName, body, seq, options = {}) {
    // A winner for a link that has since dropped does not land at all:
    // the record, its base seq and any blocked-row/cursor write belong to
    // the old workspace, not to the now-local book. 'unlinked' tells the
    // caller to stop applying the rest of the batch.
    const session = options.session || null;
    if (session && session.workspaceId && !(await stillLinkedTo(session))) return 'unlinked';
    // A corrupt winner is a corrupt server change: it does not land and it
    // is not skipped silently either — same visible row + held cursor as a
    // corrupt pull change, so the next pull retries it in the open.
    const problem = serverChangeProblem({ store: storeName, id: body && body.id, seq, body });
    if (problem) {
      const flagged = await flagBlockedServerChange(storeName, body, seq, 'invalid-server-change', session);
      return flagged ? true : 'unlinked';
    }
    body = healedServerBody({ store: storeName, body });
    // A conflict-lost winner is a server change like any other: if it
    // rewrites conversion factors over local movements it must not land
    // just because it arrived through push instead of pull. The local item
    // stands, a pull-rejected row shows why, and the cursor is held (or
    // rewound) before the winner's seq so the next pull retries it visibly
    // instead of advancing over it. Returns true when blocked.
    if (storeName === 'items' && body && !body.deletedAt) {
      const localItem = await db.get('items', body.id);
      if (localItem && !localItem.deletedAt && conversionChangeLocked(localItem, body)) {
        const localDocs = await db.getAll('documents');
        if (conversionLockedOver(localItem, body, localDocs)) {
          // An explicit keep-local settlement for this seq stands: the
          // winner does not land, and no blocked row / cursor rewind
          // resurrects a decision the owner already made.
          const decisions = await listPullDecisions(db);
          if (decisions.some((entry) => entry.store === storeName
            && entry.id === body.id && Number(entry.seq) >= Number(seq))) return true;
          const flagged = await flagBlockedServerChange(storeName, body, seq, 'conversion-locked-pull', session);
          return flagged ? true : 'unlinked';
        }
      }
    }
    // Device-local fields never travel: carry the local values over the
    // winner exactly as a pull does, or a settings conflict would delete
    // the quick-unlock secret and the id->name map.
    const rule = storeRule(storeName);
    if (rule && rule.neverSync && rule.neverSync.length) {
      const local = await db.get(storeName, body.id);
      if (local) {
        const keep = {};
        for (const key of rule.neverSync) if (local[key] !== undefined) keep[key] = local[key];
        if (Object.keys(keep).length) body = { ...body, ...keep };
      }
    }
    let keptNewerLocal = false;
    let unlinkedInTx = false;
    await db.tx([storeName, 'recordSync', 'outbox', 'meta'], 'readwrite', async (tx) => {
      // Re-proved inside the landing transaction: another tab's unlink
      // committing after the entry check is seen here, before any write.
      if (session && session.workspaceId
        && !(await persistedLinkMatchesInTx(tx, session))) {
        unlinkedInTx = true;
        return;
      }
      // An edit made while this batch was in flight replaced the queued
      // row with a newer rev than the one that just lost. Landing the
      // winner over it would silently erase that edit from the book
      // (its outbox row survived markSent, but the record itself was
      // stomped). Keep the local record, its queue row AND its old base
      // seq: the next push is judged against the winner by stamp, in
      // the open, exactly like any other concurrent edit. Settings are
      // exempt — the rebase below already rides their newer fields
      // over the winner field by field.
      if (storeName !== 'settings') {
        const queued = await tx.get('outbox', `${storeName}\u0000${body.id}`);
        const sentRev = Number(options.sentRev ?? options.logoShrinkSentRev) || 0;
        if (queued && !queued.rejected && queued.direction !== 'pull'
          && (Number(queued.rev) || 0) > sentRev) {
          keptNewerLocal = true;
          return;
        }
      }
      // The base this device knew before the winner lands: a rejected row
      // judged against that same seq is a decision, not a ghost (F-06).
      // A MISSING recordSync row stays null, never 0: with no stamp on a
      // legacy rejected row either, this landing is adopted as its base
      // instead of looking newer than a fabricated 0 (round50).
      const priorSync = await tx.get('recordSync', `${storeName}:${body.id}`);
      const baseSeqBeforeLanding = priorSync && priorSync.seq !== null
        && priorSync.seq !== undefined && priorSync.seq !== ''
        && Number.isFinite(Number(priorSync.seq)) && Number(priorSync.seq) >= 0
        ? Number(priorSync.seq) : null;
      await tx.put(storeName, body);
      await tx.put('recordSync', { id: `${storeName}:${body.id}`, store: storeName, recordId: body.id, seq: Number(seq) || 0 });
      // A disjoint edit queued during this batch's flight replaced the
      // shrink row with a newer rev still carrying the fingerprint and
      // the shrunk old logo: rebase it onto the winner now, or its next
      // push is sequential on the winner's seq and stomps its logo.
      if (storeName === 'settings' && ['public', 'private'].includes(body.id)) {
        await rebaseSettingsRowInTx(tx, body, {
          applyLocal: true,
          sentBody: options.logoShrinkSentBody || null,
          sentRev: options.logoShrinkSentRev,
        });
      }
      // The winner landed: a push-rejected row for this record is a ghost
      // only when the winner is newer than the base it was rejected against.
      await clearGhostRejectedInTx(tx, storeName, body.id, body, seq, baseSeqBeforeLanding);
    });
    if (unlinkedInTx) return 'unlinked';
    // the app store caches the dataset for its screens: a pulled record must be visible
    store.invalidate();
    return keptNewerLocal ? 'kept-local' : false;
  }

  /**
   * The member-settings repull flag lives in meta, not only in memory: closing
   * the app between the rejection and the repull must not lose it, or the
   * member's refused settings edit stays on screen forever. It is written
   * BEFORE the row is flagged rejected, so a crash in between still repulls.
   *
   * There are TWO settings rows ('public' and 'private'), so the flag also
   * remembers WHICH rows were refused (`settingsRepullIds`): one row landing
   * must never clear the repair of the other. A flag persisted by an older
   * build has no ids; it keeps the boolean meaning and the guards below.
   */
  async function settingsRepullIds() {
    const ids = new Set(Array.isArray(state.settingsRepullIds) ? state.settingsRepullIds : []);
    try {
      const stored = await store.getMeta('settingsRepullIds', []);
      if (Array.isArray(stored)) for (const id of stored) if (id) ids.add(id);
    } catch { /* in-memory ids still count */ }
    return [...ids];
  }
  async function persistSettingsRepull(ids, session = null) {
    const entries = { settingsRepullNeeded: ids === null ? true : ids.length > 0 };
    if (ids !== null) entries.settingsRepullIds = [...ids];
    let applied;
    try {
      applied = await writeMetaIfLinked(session, entries);
    } catch { applied = true; /* storage failure: the in-memory flag still counts */ }
    if (!applied) return false; // dropped link: neither meta nor state moves
    state.settingsRepullNeeded = entries.settingsRepullNeeded;
    if (ids !== null) state.settingsRepullIds = [...ids];
    return true;
  }
  async function markSettingsRepullNeeded(idOrIds, session = null) {
    const incoming = (Array.isArray(idOrIds) ? idOrIds : [idOrIds]).filter(Boolean);
    if (!incoming.length) {
      await persistSettingsRepull(null, session);
      return;
    }
    const ids = new Set(await settingsRepullIds());
    for (const id of incoming) ids.add(id);
    await persistSettingsRepull([...ids], session);
  }
  async function clearSettingsRepullNeeded(session = null) {
    // Nothing persisted to clear: no write at all (a tail write with
    // nothing to do is only a window for an unlink to slip into).
    try {
      const needed = await store.getMeta('settingsRepullNeeded', false);
      const ids = await store.getMeta('settingsRepullIds', []);
      if (!needed && !(Array.isArray(ids) && ids.length)) {
        state.settingsRepullNeeded = false;
        state.settingsRepullIds = [];
        return true;
      }
    } catch { /* fall through to the guarded write */ }
    let applied;
    try {
      applied = await writeMetaIfLinked(session, {
        settingsRepullNeeded: false, settingsRepullIds: [],
      });
    } catch { applied = true; /* next repull is harmless */ }
    if (!applied) return false;
    state.settingsRepullNeeded = false;
    state.settingsRepullIds = [];
    return true;
  }
  async function settingsRepullNeeded() {
    if (state.settingsRepullNeeded === true) return true;
    if ((await settingsRepullIds()).length) return true;
    try { return (await store.getMeta('settingsRepullNeeded', false)) === true; } catch { return false; }
  }

  /**
   * A duplicate-opening-balance rejection quarantines the local row (below),
   * but when the refused write was a MOVE of a row the server already holds,
   * the server's own version of that row must land back over the quarantine
   * or its party loses the opening until the owner discards. The cursor is
   * already past that row, so — exactly like refused settings — a persisted
   * flag forces one reset pull, cleared only by a complete unblocked scan.
   */
  async function openingRepullNeeded() {
    if (state.openingRepullNeeded === true) return true;
    try { return (await store.getMeta('openingBalanceRepullNeeded', false)) === true; } catch { return false; }
  }
  async function clearOpeningRepullIfRepaired(pulled, session = null) {
    if (!pulled || pulled.complete !== true) return true;
    if (pulled.blockedSeq !== null && pulled.blockedSeq !== undefined) return true;
    // Already clear in meta: no write, only the in-memory flag settles.
    try {
      if ((await store.getMeta('openingBalanceRepullNeeded', false)) !== true) {
        state.openingRepullNeeded = false;
        return true;
      }
    } catch { /* fall through to the guarded write */ }
    let applied;
    try {
      applied = await writeMetaIfLinked(session, { openingBalanceRepullNeeded: false });
    } catch { applied = true; /* next repull is harmless */ }
    if (!applied) return false; // the new link's flag is not this tail's to clear
    state.openingRepullNeeded = false;
    return true;
  }

  /**
   * The server refused this opening balance because another live row already
   * holds the party+role. Leaving the local row alive would keep counting
   * BOTH on this device — doubled figures behind a rejected pill. So the
   * local row is quarantined as a local-only tombstone (never queued: the
   * server never held this version, and pushing its tombstone would plant
   * a delete for a record other devices never saw), the surviving server
   * row lands immediately when this device does not hold it yet, and the
   * refused body stays in the rejected list with its amount for the owner
   * to retry (once the server row is gone) or discard. A retry that then
   * applies restores the row in applyPushResults; a discard's reset pull
   * proves the server state. Nothing is silently lost, and no other
   * rejection reason touches the local record.
   */
  async function quarantineDuplicateOpening(row, result, session = null, baseSeqs = null) {
    // A refusal for a link that has since dropped quarantines nothing:
    // tombstoning a local opening (or landing the survivor) on the
    // unlinked book would corrupt figures the owner now owns locally.
    if (session && session.workspaceId && !(await stillLinkedTo(session))) return false;
    const sent = row && row.body;
    const survivor = result.serverVersion && result.serverVersion.body;
    const survivorSeq = result.serverVersion && result.serverVersion.seq;
    const hasSurvivor = Boolean(survivor && survivor.id && survivor.id !== row.recordId);
    // A corrupt survivor is a corrupt server change: it does not land and
    // is not skipped silently — the same visible pull-rejected row and
    // held cursor a corrupt pull change gets, written in the quarantine
    // transaction below instead of a second, separately-guarded one.
    const survivorProblem = hasSurvivor
      ? serverChangeProblem({
        store: 'openingBalances', id: survivor.id, seq: survivorSeq, body: survivor,
      })
      : null;
    // ONE transaction carries the whole quarantine — the persisted
    // session re-proved inside it, the repull flag, the local tombstone,
    // the survivor landing (or its blocked row + cursor hold), its base
    // seq, and the rejected flag on the refused row. Checking first and
    // writing after (the old shape) left windows another tab's unlink
    // or re-link could commit inside: the flag, the tombstone or the
    // survivor then landed on the unlinked/new book. IndexedDB
    // serialises overlapping readwrite transactions, so here the unlink
    // either commits first (seen inside, nothing is written) or after
    // (the quarantine legitimately preceded it).
    let applied = false;
    let blockedSurvivor = null;
    await db.tx(['meta', 'openingBalances', 'outbox', 'recordSync'], 'readwrite', async (tx) => {
      if (session && session.workspaceId
        && !(await persistedLinkMatchesInTx(tx, session))) return;
      applied = true;
      await tx.put('meta', { key: 'openingBalanceRepullNeeded', value: true });
      if (sent && !sent.deletedAt) {
        const local = await tx.get('openingBalances', row.recordId);
        // Only the refused key is quarantined: if the owner already moved
        // the row to another party+role while the push was in flight,
        // that newer edit is pending and gets its own verdict.
        if (local && !local.deletedAt
          && local.partyId === sent.partyId && local.role === sent.role) {
          await tx.put('openingBalances', { ...local, deletedAt: new Date().toISOString() });
        }
      }
      if (hasSurvivor) {
        const held = await tx.get('openingBalances', survivor.id);
        const queued = await tx.get('outbox', recordKey('openingBalances', survivor.id));
        // Land it only when absent and unqueued: a held copy (possibly
        // with a pending edit) is never stomped by the rejection's
        // snapshot — and the held/queued judgement is read in this same
        // transaction, so a copy appearing in another tab meanwhile is
        // seen here, not stomped.
        if (!held && !queued) {
          if (survivorProblem) {
            const blockedSeq = Number(survivorSeq) || 0;
            await tx.put('outbox', pullRejectedRow(
              'openingBalances', survivor, blockedSeq, 'invalid-server-change',
            ));
            if (blockedSeq > 0) {
              const cursorRow = await tx.get('meta', 'syncCursor');
              const cursor = Number(cursorRow && cursorRow.value) || 0;
              if (cursor > blockedSeq - 1) {
                await tx.put('meta', { key: 'syncCursor', value: blockedSeq - 1 });
              }
            }
            blockedSurvivor = {
              store: 'openingBalances', id: survivor.id, seq: blockedSeq,
              reason: 'invalid-server-change',
            };
          } else {
            await tx.put('openingBalances', healedServerBody({ store: 'openingBalances', body: survivor }));
            await tx.put('recordSync', {
              id: `openingBalances:${survivor.id}`, store: 'openingBalances',
              recordId: survivor.id, seq: Number(survivorSeq) || 0,
            });
          }
        }
      }
      // The refused row is flagged in the same transaction (the caller's
      // markRejected then re-affirms it under its own guard): a crash or
      // an unlink between quarantine and flagging can never leave a
      // tombstone whose refusal is nowhere visible. A newer edit that
      // replaced the row during the flight keeps its pending verdict.
      const existing = await tx.get('outbox', row.id || recordKey('openingBalances', row.recordId));
      if (existing && (Number(existing.rev) || 0) <= (Number(row.rev) || 0)) {
        const baseSeq = baseSeqs instanceof Map
          ? baseSeqs.get(recordKey('openingBalances', row.recordId)) : undefined;
        const next = {
          ...existing, rejected: true, reason: 'duplicate-opening-balance',
          rejectedAt: new Date().toISOString(),
        };
        if (baseSeq !== undefined && baseSeq !== null
          && Number.isFinite(Number(baseSeq)) && Number(baseSeq) >= 0) {
          next.rejectedBaseSeq = Number(baseSeq);
        } else {
          delete next.rejectedBaseSeq;
        }
        await tx.put('outbox', next);
      }
    });
    if (!applied) return false;
    state.openingRepullNeeded = true;
    if (blockedSurvivor) state.pullBlocked = [blockedSurvivor];
    store.invalidate();
    return true;
  }

  /**
   * The accepted-retry counterpart of the quarantine: a quarantined
   * duplicate opening (local-only tombstone, same rev as the body just
   * accepted) comes back to life with the exact accepted body, and its
   * base seq is pinned — read, session check and writes in ONE
   * transaction, so an unlink/re-link in the window cannot restore the
   * row (or resurrect its base seq) on the unlinked/new book, and a
   * newer local delete/edit read inside the transaction is never undone
   * by a stale judgement made before it. Returns 'restored',
   * 'not-applicable' (no tombstone to revive) or 'unlinked'.
   */
  async function restoreQuarantinedOpening(row, result, session = null) {
    if (!row || !row.body || row.body.deletedAt) return 'not-applicable';
    let outcome = 'not-applicable';
    await db.tx(['meta', 'openingBalances', 'recordSync'], 'readwrite', async (tx) => {
      if (session && session.workspaceId
        && !(await persistedLinkMatchesInTx(tx, session))) {
        outcome = 'unlinked';
        return;
      }
      const local = await tx.get('openingBalances', result.id);
      if (local && local.deletedAt && Number(local.rev || 0) === Number(row.rev || 0)
        && local.partyId === row.body.partyId && local.role === row.body.role) {
        await tx.put('openingBalances', cleanBody('openingBalances', row.body));
        const seq = Number(result.seq);
        if (Number.isFinite(seq)) {
          await tx.put('recordSync', {
            id: `openingBalances:${result.id}`, store: 'openingBalances',
            recordId: result.id, seq,
          });
        }
        outcome = 'restored';
      }
    });
    if (outcome === 'restored') store.invalidate();
    return outcome;
  }

  /**
   * The settings-repair flag may only clear once every refused settings row
   * has actually landed, or a complete unblocked scan proved there is no
   * server row left to land. The compound cases that must keep it:
   *  - a settings row was kept local behind a pending edit (or skipped as
   *    invalid) while the OTHER settings row landed — `settingsChanged`
   *    alone used to clear the flag over the row that never arrived;
   *  - a pending local settings edit plus a complete UNBLOCKED scan: the
   *    scan reached the end, but the owner's row was never applied;
   *  - a conversion lock / page boundary / partial failure stopped the scan
   *    before the settings row (it can sit past the first 500-record page).
   * A row that landed and was then kept local again in the same pull counts
   * as unrepaired: the next reset pull settles it.
   */
  /**
   * Settings edited on this device BEFORE its first pull completed (edited
   * before linking, or while the first pull kept failing) must never push
   * over the workspace settings: kept local behind the pull, they would win
   * by stamp on the next push — the owner's settings silently replaced, a
   * member's refused only after staying on screen. Quarantine them as a
   * visible rejected row BEFORE the first pull and arm the settings repull,
   * so the owner's row lands over them and the local edit stays listed for
   * an explicit retry/discard decision. A first device seeding its own new
   * workspace pushes through pushAll directly and never passes here.
   */
  async function quarantineSettingsBeforeFirstPull(session = null) {
    if (session && session.workspaceId && !(await stillLinkedTo(session))) return 0;
    if (await store.getMeta('hasSyncedBefore', false)) return 0;
    const queued = (await listPending(db))
      .filter((row) => row.store === 'settings' && !isDefaultRecord(row.body));
    if (!queued.length) return 0;
    if (session && session.workspaceId && !(await stillLinkedTo(session))) return 0;
    await markSettingsRepullNeeded(queued.map((row) => row.recordId), session);
    const baseSeqs = await readBaseSeqs(queued);
    for (const row of queued) {
      await markRejected(db, row, 'settings-before-link', { baseSeqs, workspaceId: session && session.workspaceId });
    }
    return queued.length;
  }

  async function clearSettingsRepullIfRepaired(pulled, session = null) {
    if (!pulled) return;
    const kept = new Set(pulled.settingsKeptIds || []);
    const landed = new Set(pulled.settingsLandedIds || []);
    const completeUnblocked = pulled.complete === true
      && (pulled.blockedSeq === null || pulled.blockedSeq === undefined)
      && kept.size === 0;
    const ids = await settingsRepullIds();
    if (ids.length) {
      const remaining = ids.filter((id) => kept.has(id) || !landed.has(id));
      if (!remaining.length || completeUnblocked) {
        await clearSettingsRepullNeeded(session);
        return;
      }
      // Partial repair: forget the rows that landed, keep the flag (and the
      // reset pull it forces) for the rows still unrepaired.
      if (remaining.length !== ids.length) await persistSettingsRepull(remaining, session);
      else if (!session || !session.workspaceId || await stillLinkedTo(session)) {
        state.settingsRepullNeeded = true;
      }
      return;
    }
    // Legacy boolean flag, refused rows unknown: only a complete scan with
    // nothing kept local may clear it — settings landing on an incomplete
    // scan may still hide a newer row behind the failure.
    if (pulled.complete === true && kept.size === 0
      && (pulled.settingsChanged || completeUnblocked)) {
      await clearSettingsRepullNeeded(session);
    }
  }

  /** The pull-rejected outbox row for a blocked server change. */
  function pullRejectedRow(storeName, body, seq, reason = 'conversion-locked-pull') {
    return {
      id: `pull\u0000${storeName}\u0000${body.id}`,
      store: storeName,
      recordId: body.id,
      rev: Number(body.rev) || 0,
      op: 'pull',
      direction: 'pull',
      pullSeq: Number(seq) || 0,
      at: body.updatedAt || new Date().toISOString(),
      body,
      rejected: true,
      reason,
      rejectedAt: new Date().toISOString(),
    };
  }

  /** Would applying this server item rewrite conversion under local movements? */
  function conversionLockedOver(localItem, body, localDocs) {
    if (!localItem || localItem.deletedAt || !body || body.deletedAt) return false;
    if (!conversionChangeLocked(localItem, body)) return false;
    return (localDocs || []).some((doc) => !doc.deletedAt
      && (doc.lines || []).some((line) => line.itemId === body.id));
  }

  /**
   * Applies the results of one push batch: acknowledged, lost conflicts,
   * rejections. The link is re-proved before EVERY result and again before
   * the queue drain: results for a link that dropped while the batch was
   * in flight (or while earlier results were applying) must not drain or
   * flag the queue, land a winner, quarantine an opening, or resurrect a
   * base seq on the unlinked book. Rows judged before the drop but not yet
   * drained stay queued; a later re-link re-pushes them and the server
   * settles them in the open. `unlinked:true` tells the caller to stop —
   * no next batch, no pull.
   */
  async function applyPushResults(results, rows, session, baseSeqs) {
    const byKey = new Map(rows.map((row) => [recordKey(row.store, row.recordId), row]));
    const sent = [];
    let rejected = 0;
    let unacknowledged = 0;
    const unlinkedOutcome = () => ({
      acknowledged: sent.length, rejected, unacknowledged, unlinked: true,
    });
    for (const result of results) {
      const row = byKey.get(recordKey(result.store, result.id));
      if (!row) continue;
      if (session && session.workspaceId && !(await stillLinkedTo(session))) {
        return unlinkedOutcome();
      }
      if (result.status === 'rejected') {
        rejected += 1;
        if (result.store === 'settings') await markSettingsRepullNeeded(result.id, session);
        if (result.store === 'openingBalances' && result.reason === 'duplicate-opening-balance') {
          const quarantined = await quarantineDuplicateOpening(row, result, session, baseSeqs);
          if (!quarantined && session && session.workspaceId
            && !(await stillLinkedTo(session))) return unlinkedOutcome();
        }
        await markRejected(db, row, result.reason || 'rejected', { baseSeqs, rejectedBaseSeq: result.currentSeq, workspaceId: session && session.workspaceId });
        continue;
      }
      if (result.status === 'conflict-lost') {
        const winner = result.serverVersion && result.serverVersion.body;
        if (!winner) {
          // No winner body to land: acknowledging would drop the local edit
          // on the server's word alone. Leave it queued; the next push/pull
          // settles it in the open.
          unacknowledged += 1;
          continue;
        }
        const landed = await applyServerRecordLocked(result.store, winner, result.seq, {
          logoShrinkSentBody: row.body || null,
          logoShrinkSentRev: row.rev,
          sentRev: row.rev,
          session,
        });
        if (landed === 'unlinked') return unlinkedOutcome();
        // A newer local edit kept over the winner is not acknowledged:
        // it stays queued and the next push round judges it.
        if (landed !== 'kept-local') sent.push(row);
        continue;
      }
      if (result.status !== 'applied' && result.status !== 'conflict-won') {
        // A status this build does not know is not an acknowledgement:
        // treating it as one would silently drop the queued edit.
        unacknowledged += 1;
        continue;
      }
      // `conflict-won` is an acknowledgement exactly like `applied`: the
      // server stored THIS body and assigned it a seq. Leaving the row
      // queued (the old behaviour) kept it pending forever and re-pushed it
      // against its own stored copy, manufacturing a phantom conflict.
      // Without a real seq there is no base to pin, so it is not an ack:
      // the row stays queued and the next push/pull settles it in the open.
      const seq = Number(result.seq);
      if (result.status === 'conflict-won' && (!Number.isFinite(seq) || seq <= 0)) {
        unacknowledged += 1;
        continue;
      }
      // A quarantined duplicate opening accepted on retry comes back to
      // life atomically with its session check (see
      // restoreQuarantinedOpening); a newer local delete/edit is never
      // undone there and stays queued for its own verdict.
      if (result.store === 'openingBalances') {
        const restored = await restoreQuarantinedOpening(row, result, session);
        if (restored === 'unlinked') return unlinkedOutcome();
      }
      const pinned = await setBaseSeq(result.store, result.id, result.seq, session);
      if (!pinned && session && session.workspaceId
        && Number.isFinite(result.seq)) return unlinkedOutcome();
      sent.push(row);
    }
    if (session && session.workspaceId && !(await stillLinkedTo(session))) {
      return unlinkedOutcome();
    }
    const drained = await markSent(db, sent, session && session.workspaceId);
    if (sent.length && !drained) return unlinkedOutcome();
    store.invalidate();
    if (typeof window !== 'undefined' && window.dispatchEvent) {
      window.dispatchEvent(new CustomEvent('pt:sync-applied'));
    }
    return { acknowledged: sent.length, rejected, unacknowledged };
  }

  async function checkEmptyGuard() {
    const hasSyncedBefore = Boolean(await store.getMeta('hasSyncedBefore', false));
    const empty = await store.isEmpty();
    return guardAgainstEmptyPush({ hasSyncedBefore, empty });
  }

  /**
   * A logo stored by an older build can exceed the server's text ceiling and
   * would fail the very first settings push with a raw invalid-field error.
   * Re-encode it in place first; the shrunken settings row is what gets pushed.
   *
   * Shrinking is async (image decode + canvas) and a sync is running: a
   * newer logo can land meanwhile — pulled from another device or saved in
   * another tab. The save therefore carries the logo it shrank as its base
   * (baseValues, the same per-field base the settings cards use): if the
   * logo changed underneath, the store refuses inside its transaction
   * instead of stomping the newer logo with a shrink of the old one, and
   * this loop re-reads — a newer fitting logo is left alone, a newer
   * oversized one is shrunk in its turn. A disjoint settings edit during
   * the shrink (business name, phone) is not in the base and never causes
   * a false refusal. Bounded: a logo that keeps changing under us blocks
   * visibly as logo-too-large rather than spinning.
   */
  async function ensureLogoFitsSync() {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const row = await db.get('settings', 'public');
      const logo = row && row.logoDataUrl;
      if (!logo || logoFitsSync(logo)) return;
      let shrunk;
      try {
        shrunk = await shrinkLogoDataUrl(logo);
      } catch {
        const error = new Error('logo-too-large');
        error.code = 'logo-too-large';
        throw error;
      }
      if (!shrunk || shrunk === logo) return;
      try {
        await store.saveSettings('public', { logoDataUrl: shrunk }, {
          baseValues: { logoDataUrl: logo },
          // The shrink is of THIS logo only. Its fingerprint rides the
          // queued change so the server can refuse the shrink — visibly,
          // as a conflict — if a newer logo already landed there from
          // another device: push runs before pull, and the shrink save
          // stamps «now», so timestamp conflict alone stomped the newer
          // server logo with a shrink of the old one.
          logoShrinkOf: contentFingerprint(logo),
        });
        return;
      } catch (error) {
        if (!error || error.code !== 'validation.recordChangedElsewhere') throw error;
        // The logo moved while shrinking: judge the current one afresh.
      }
    }
    const current = await db.get('settings', 'public');
    if (!current || !current.logoDataUrl || logoFitsSync(current.logoDataUrl)) return;
    const error = new Error('logo-too-large');
    error.code = 'logo-too-large';
    throw error;
  }

  async function pushAllLocked(session, options = {}) {
    // Nothing is offered to a workspace this device no longer belongs to,
    // and no queue row is flagged for it either.
    if (session && session.workspaceId && !(await stillLinkedTo(session))) {
      return { sent: 0, repulled: false, unlinked: true };
    }
    // Settings are the owner's to write, 'public' included: a member device
    // reads them but never pushes them. The Worker refuses them too; here
    // they are not even offered, and the queued row is flagged rejected
    // (visible, reason owner-only) instead of silently dropped, so the next
    // pull can put the server's settings back over the local edit.
    const nonOwner = Boolean(session && session.role && session.role !== 'owner');
    if (!nonOwner) {
      // A queued settings edit on EITHER row (explicit logo/clearing,
      // disjoint field, carried row) may predate a winner already on
      // the server that this device has not pulled: pushing first
      // would judge the whole pre-winner body by timestamp and revert
      // winner fields. Pull first so the winner lands and exactly the
      // fields touched after it are rebased over it; then shrink/push
      // the rebased row.
      const queuedSettingsRows = await Promise.all([
        db.get('outbox', 'settings\u0000public'),
        db.get('outbox', 'settings\u0000private'),
      ]);
      if (queuedSettingsRows.some((queuedSettings) => queuedSettings && !queuedSettings.rejected
        && (queuedSettings.settingsFieldAt
          || (Array.isArray(queuedSettings.logoCarriedFields) && queuedSettings.logoCarriedFields.length)))) {
        const prePulled = await pullAllLocked(session, {});
        if (prePulled.unlinked) return { sent: 0, repulled: false, unlinked: true };
      }
      await ensureLogoFitsSync();
    }
    if (nonOwner) {
      const queuedSettings = (await listPending(db))
        .filter((row) => row.store === 'settings' && !isDefaultRecord(row.body));
      // The rejected local edit must not stay on screen: the cursor is
      // already past the server's settings row, so only a reset pull puts
      // the owner's settings back over it. The flag is persisted first.
      if (queuedSettings.length) {
        if (session && session.workspaceId && !(await stillLinkedTo(session))) {
          return { sent: 0, repulled: false, unlinked: true };
        }
        await markSettingsRepullNeeded(queuedSettings.map((row) => row.recordId), session);
      }
      const baseSeqs = await readBaseSeqs(queuedSettings);
      for (const row of queuedSettings) {
        await markRejected(db, row, 'owner-only', { baseSeqs, workspaceId: session && session.workspaceId });
      }
    }
    const guard = await checkEmptyGuard();
    if (!guard.safe) {
      // Never push the absence of data: re-pull everything instead, silently.
      const pulled = await pullAllLocked(session, { reset: true });
      return { repulled: true, sent: 0, pulled, unlinked: Boolean(pulled.unlinked) };
    }
    let sent = 0;
    const total = (await listPending(db)).filter((row) => !isDefaultRecord(row.body)).length;
    if (options.onProgress) options.onProgress({ phase: 'push', sent: 0, total });
    // Every round below either acknowledges/rejects at least one row or
    // stops, so the round budget can scale with the queue: a batch halved
    // by repeated 413s down to one record per request still drains in THIS
    // sync instead of leaving the tail for a later one. The fixed cap only
    // bounds edits that keep arriving while the push runs.
    const maxRounds = SYNC_TIMINGS.maxPushRounds + total;
    for (let round = 0; round < maxRounds; round += 1) {
      // Before EVERY batch: an unlink during the previous batch (or while
      // its results applied) means the next batch is never sent.
      if (session && session.workspaceId && !(await stillLinkedTo(session))) {
        return { sent, repulled: false, unlinked: true };
      }
      const rows = (await listPending(db)).filter((row) => !isDefaultRecord(row.body));
      if (!rows.length) break;
      const batch = takeBatch(rows, SYNC_TIMINGS.pushBatchLimit, SYNC_TIMINGS.pushMaxBytes);
      const baseSeqs = await readBaseSeqs(batch);
      const changes = batch.map((row) => changeFor(row, baseSeqs));
      // A 413 is the server saying the request is too big, not a reason to leave the queue
      // stuck: halve the attempt until it fits, and if a single record still does not fit,
      // reject that one row so it shows up for the owner and everything behind it moves.
      let attempt = changes;
      let response = null;
      for (;;) {
        // Halved retries are batches too: re-prove the link before each.
        if (session && session.workspaceId && !(await stillLinkedTo(session))) {
          return { sent, repulled: false, unlinked: true };
        }
        try {
          response = await api.push({
            batchId: batchIdFor(batch.slice(0, attempt.length)),
            workspaceId: session.workspaceId,
            changes: attempt,
          }, session.token);
          break;
        } catch (error) {
          if (!isPayloadTooLarge(error) && !isServerCpuFailure(error)) throw error;
          if (attempt.length > 1) {
            attempt = attempt.slice(0, Math.ceil(attempt.length / 2));
            continue;
          }
          if (isServerCpuFailure(error)) throw error;
          // A settings record refused for size needs the same repair repull
          // as any other settings rejection, or the refused local settings
          // stay on screen past the cursor. Flag first, then the row. A
          // refusal landing after unlink flags nothing.
          if (session && session.workspaceId && !(await stillLinkedTo(session))) {
            return { sent, repulled: false, unlinked: true };
          }
          if (batch[0].store === 'settings') await markSettingsRepullNeeded(batch[0].recordId, session);
          await markRejected(db, batch[0], 'payload-too-large', { baseSeqs, workspaceId: session && session.workspaceId });
          attempt = null;
          break;
        }
      }
      if (!attempt) continue;
      // The batch landed after unlink: its results are not applied (and a
      // protocol/workspace verdict for the old link blocks nothing here).
      if (session && session.workspaceId && !(await stillLinkedTo(session))) {
        return { sent, repulled: false, unlinked: true };
      }
      checkProtocol(response);
      checkWorkspace(response, session);
      setServerTime(response.serverTime);
      const applied = await applyPushResults(response.results || [], batch.slice(0, attempt.length), session, baseSeqs);
      if (applied.unlinked) return { sent, repulled: false, unlinked: true };
      sent += attempt.length;
      if (options.onProgress) options.onProgress({ phase: 'push', sent, total });
      // A halved attempt only sent a PREFIX of the queue: the remainder is
      // still pending and must go in this same sync, so only an attempt
      // that covered every queued row ends the loop. A response that
      // acknowledged and rejected nothing made no progress — stop instead
      // of re-halving the same rows until the round budget runs out.
      if (attempt.length >= rows.length) break;
      if (!applied.acknowledged && !applied.rejected) break;
    }
    return { sent, repulled: false };
  }

  /**
   * One pull page: records and cursor in the same transaction, always.
   *
   * `options.blockedBefore` carries conversion-locked changes blocked on
   * earlier pages of the same pull ([{ store, id, seq }]): paging continues
   * past them so records after the first page never starve, but the
   * persisted cursor stays before the earliest still-blocked change. A
   * later change for the same record that lands (or that a pending local
   * edit legitimately keeps local without a conversion rewrite) resolves
   * its block and lets the cursor pass.
   */
  async function applyPageLocked(changes, nextSeq, options = {}) {
    const stores = Array.from(new Set([...SYNCED_STORES, 'recordSync', 'meta', 'outbox']));
    return db.tx(stores, 'readwrite', async (tx) => {
      // With a session named, the persisted link is re-proved INSIDE the
      // page transaction — the same transaction that would write the
      // records and the cursor — so a page landing after unlink (this tab
      // or another) applies nothing at all, cursor included.
      if (options.session && options.session.workspaceId
        && !(await persistedLinkMatchesInTx(tx, options.session))) {
        const cursorRow = await tx.get('meta', 'syncCursor');
        return {
          applied: 0, keptLocal: 0, settingsChanged: false, blockedSeq: null,
          blocked: [], cursor: Number(cursorRow && cursorRow.value) || 0,
          landedKeys: [], keptKeys: [], settingsLandedIds: [], settingsKeptIds: [],
          unlinked: true,
        };
      }
      const outbox = await tx.getAll('outbox');
      const pendingKeys = new Set(outbox.filter((row) => !row.rejected).map((row) => recordKey(row.store, row.recordId)));
      const decisionsRow = await tx.get('meta', 'pullChangeDecisions');
      const pullDecisions = (decisionsRow && Array.isArray(decisionsRow.value)
        ? decisionsRow.value : [])
        .filter((entry) => entry && entry.decision === 'keep-local');
      let applied = 0;
      let keptLocal = 0;
      let settingsChanged = false;
      // Which records actually landed vs were kept local in this page. The
      // settings-repair flag and the discard verification both decide from
      // these, never from "some settings row changed" alone.
      const landedKeys = new Set();
      const keptKeys = new Set();
      const settingsLandedIds = new Set();
      const settingsKeptIds = new Set();
      // A conversion-locked pull change is a REJECTED row, never a silent
      // skip: the cursor must not advance over it, the status pill counts it,
      // and retrying re-pulls it. Later changes still apply (they replay
      // idempotently next pull); a later change for the same record
      // supersedes the blocked one and clears its row.
      const blocked = new Map();
      for (const row of options.blockedBefore || []) {
        if (!row || !row.store || !row.id) continue;
        const seq = Number(row.seq) || 0;
        if (seq > 0) {
          blocked.set(recordKey(row.store, row.id), {
            store: row.store, id: row.id, seq, reason: row.reason || 'conversion-locked-pull',
          });
        }
      }
      // A corrupt change is blocked exactly like a conversion-locked one.
      // Only a later change that can itself land supersedes an earlier one:
      // a valid change followed by a corrupt one lands, then the corrupt one
      // blocks; a corrupt change followed by a valid fix is superseded by it.
      const problems = changes.map((change) => serverChangeProblem(change));
      const superseded = new Set();
      const earliestSupersededSeq = new Map();
      for (let index = 0; index < changes.length; index += 1) {
        for (let later = index + 1; later < changes.length; later += 1) {
          const laterChange = changes[later];
          if (laterChange.store === changes[index].store && laterChange.id === changes[index].id
            && problems[later] === null) {
            superseded.add(index);
            const key = recordKey(changes[index].store, changes[index].id);
            const seq = Number(changes[index].seq) || 0;
            if (seq > 0 && (!earliestSupersededSeq.has(key) || seq < earliestSupersededSeq.get(key))) {
              earliestSupersededSeq.set(key, seq);
            }
            break;
          }
        }
      }
      let localDocs = null;
      for (let changeIndex = 0; changeIndex < changes.length; changeIndex += 1) {
        const change = changes[changeIndex];
        const rule = storeRule(change.store);
        const recordId = typeof change.id === 'string' && change.id ? change.id : 'unknown';
        const key = recordKey(change.store, recordId);
        const seq = Number(change.seq) || 0;
        if (problems[changeIndex]) {
          if (superseded.has(changeIndex)) continue;
          // Never a silent skip: visible pull-rejected row, cursor held
          // before this seq, status/toast warn. A settings change that
          // cannot land is unrepaired, not absent.
          keptLocal += 1;
          keptKeys.add(key);
          if (change.store === 'settings' && change.id) settingsKeptIds.add(change.id);
          const holdSeq = Math.min(
            seq > 0 ? seq : (Number(nextSeq) || Infinity),
            earliestSupersededSeq.get(key) || Infinity,
          );
          const prior = blocked.get(key);
          if (Number.isFinite(holdSeq) && (!prior || holdSeq <= prior.seq)) {
            blocked.set(key, {
              store: change.store, id: recordId, seq: holdSeq, reason: 'invalid-server-change',
            });
          }
          const safeBody = change.body && typeof change.body === 'object' && !Array.isArray(change.body)
            ? change.body : { id: recordId };
          await tx.put('outbox', pullRejectedRow(change.store, safeBody, seq, 'invalid-server-change'));
          continue;
        }
        let body = healedServerBody(change);
        // Conversion lock on pull too: an older/other device must not rewrite
        // how existing movements convert by syncing a changed factor over
        // them. This check runs BEFORE the pending-local-edit keep: a local
        // edit waiting to push must not let the cursor advance over a
        // blocked server change for the same item (the push would then
        // decide against a winner this device never visibly refused).
        if (change.store === 'items' && !body.deletedAt && !superseded.has(changeIndex)) {
          const localItem = await tx.get('items', change.id);
          if (localItem && !localItem.deletedAt && conversionChangeLocked(localItem, body)) {
            if (localDocs === null) localDocs = await tx.getAll('documents');
            if (conversionLockedOver(localItem, body, localDocs)) {
              // Settled by explicit keep-local decision for this seq (or an
              // earlier superseded one): skip without blocking, so the
              // cursor passes and the decision survives every re-pull. A
              // newer change for the same item blocks again, visibly.
              const decision = pullDecisions.find((entry) => entry.store === change.store
                && entry.id === change.id && Number(entry.seq) >= seq);
              if (decision) {
                const priorBlock = blocked.get(key);
                if (priorBlock && Number(decision.seq) >= priorBlock.seq) blocked.delete(key);
                const settledRow = await tx.get('outbox', `pull\u0000${change.store}\u0000${change.id}`);
                if (settledRow && settledRow.direction === 'pull'
                  && Number(decision.seq) >= (Number(settledRow.pullSeq) || 0)) {
                  await tx.remove('outbox', settledRow.id);
                }
                continue;
              }
              keptLocal += 1;
              keptKeys.add(key);
              // Hold the cursor before the earliest unapplied change for
              // this record, including one this blocked change superseded
              // in the same page: never advance over any of them.
              const holdSeq = Math.min(seq || Infinity, earliestSupersededSeq.get(key) || Infinity);
              const prior = blocked.get(key);
              if (Number.isFinite(holdSeq) && (!prior || holdSeq < prior.seq)) {
                blocked.set(key, {
                  store: change.store, id: change.id, seq: holdSeq, reason: 'conversion-locked-pull',
                });
              }
              await tx.put('outbox', pullRejectedRow(change.store, body, seq));
              continue;
            }
          }
        }
        if (superseded.has(changeIndex)) {
          // A later change for this record in the page decides the final
          // state; this one never applies and never blocks on its own.
          // But a pending settings row touched after THIS winner and
          // before the next one (explicit logo, disjoint field) must be
          // rebased onto this winner first, marking those fields carried,
          // or the next winner's landing judges them by their old touch
          // time and drops them silently.
          if (change.store === 'settings' && ['public', 'private'].includes(change.id) && pendingKeys.has(key)) {
            await rebaseSettingsRowInTx(tx, body, { applyLocal: true });
          }
          if (pendingKeys.has(key)) keptLocal += 1;
          continue;
        }
        if (pendingKeys.has(key)) {
          // A pending settings row (either row) whose fields were touched after
          // this winner was saved (explicit logo/clearing or a disjoint
          // edit queued before the pull, an edit over a carried row
          // before a newer winner) must NOT keep the whole pre-winner
          // body local: the winner lands and exactly those fields are
          // rebased over it below, or the next push reverts winner
          // fields — or a stale shrink loses the disjoint edit silently.
          const pendingRow = change.store === 'settings' && ['public', 'private'].includes(change.id)
            ? await tx.get('outbox', `settings\u0000${change.id}`)
            : null;
          const fieldAt = pendingRow && pendingRow.settingsFieldAt
            && typeof pendingRow.settingsFieldAt === 'object' ? pendingRow.settingsFieldAt : {};
          const rebaseEligible = Boolean(pendingRow) && (
            (Array.isArray(pendingRow.logoCarriedFields) && pendingRow.logoCarriedFields.length > 0)
            || touchedAfterWinnerFields(fieldAt, body).length > 0
            || compositeMergeFields(pendingRow, body).length > 0);
          if (!rebaseEligible) {
          // Keep the local edit and its old base seq; the server decides on
          // push. The newest server state is not conversion-locked (checked
          // above), so it supersedes any earlier blocked change for this
          // record: clear that block instead of holding the cursor forever.
          keptLocal += 1;
          keptKeys.add(key);
          if (change.store === 'settings') settingsKeptIds.add(change.id);
          const prior = blocked.get(key);
          if (prior && seq >= prior.seq) {
            blocked.delete(key);
            const pullRow = await tx.get('outbox', `pull\u0000${change.store}\u0000${change.id}`);
            if (pullRow && pullRow.direction === 'pull') await tx.remove('outbox', pullRow.id);
          }
          continue;
          }
          // Eligible: fall through — the winner lands and the rebase
          // below rides the touched-after-winner fields over it.
        }
        // A field marked neverSync lives on this device only, so the server's copy of the row
        // never carries it. Replacing the row wholesale would delete the quick-unlock secret
        // and the id->name map on every pull; carry the local values over instead.
        if (rule.neverSync && rule.neverSync.length) {
          const local = await tx.get(change.store, change.id);
          if (local) {
            const keep = {};
            for (const key2 of rule.neverSync) {
              if (local[key2] !== undefined) keep[key2] = local[key2];
            }
            if (Object.keys(keep).length) body = { ...body, ...keep };
          }
        }
        // The base this device knew before this change lands: a rejected
        // row judged against that same seq is a decision, not a ghost,
        // when a reset pull replays it (round49 F-06). A MISSING
        // recordSync row stays null, never 0: with no stamp on a legacy
        // rejected row either, this first landing after an unlink/re-link
        // is adopted as its base instead of deleting it (round50).
        const priorSync = await tx.get('recordSync', `${change.store}:${change.id}`);
        const baseSeqBeforeLanding = priorSync && priorSync.seq !== null
          && priorSync.seq !== undefined && priorSync.seq !== ''
          && Number.isFinite(Number(priorSync.seq)) && Number(priorSync.seq) >= 0
          ? Number(priorSync.seq) : null;
        await tx.put(change.store, body);
        await tx.put('recordSync', { id: `${change.store}:${change.id}`, store: change.store, recordId: change.id, seq });
        // A quarantined/carried rejected settings row survives the repull
        // that lands the winner; rebased onto it here, retrying it later
        // pushes only its disjoint fields, never the stale body over the
        // winner. A plain rejected settings row is a ghost (below).
        if (change.store === 'settings' && ['public', 'private'].includes(change.id)) {
          await rebaseSettingsRowInTx(tx, body, { applyLocal: true });
        }
        // This record landed: any pull-rejected row / block for it is resolved.
        const prior = blocked.get(key);
        if (prior && seq >= prior.seq) blocked.delete(key);
        const pullRow = await tx.get('outbox', `pull\u0000${change.store}\u0000${change.id}`);
        if (pullRow && pullRow.direction === 'pull'
          && seq >= (Number(pullRow.pullSeq) || 0)) {
          await tx.remove('outbox', pullRow.id);
        }
        // A push-rejected row for this record is a ghost once a server
        // version NEWER than its rejection base lands over the local copy,
        // whatever the rev/stamp comparison said — settings included, bar
        // the quarantined/carried decision rows. A reset replay of the
        // base itself keeps the row (see clearGhostRejectedInTx).
        await clearGhostRejectedInTx(tx, change.store, change.id, body, seq, baseSeqBeforeLanding);
        // The two settings rows decide what the open screen looks like, so the caller is told
        // a pull carried one: a device that is already running must repaint, not wait for a reload.
        if (change.store === 'settings') {
          settingsChanged = true;
          settingsLandedIds.add(change.id);
        }
        landedKeys.add(key);
        applied += 1;
      }
      const blockedRows = [...blocked.values()].sort((a, b) => a.seq - b.seq);
      const blockedSeq = blockedRows.length ? blockedRows[0].seq : null;
      const cursor = blockedSeq === null
        ? (Number(nextSeq) || 0)
        : Math.min(Number(nextSeq) || 0, Math.max(0, blockedSeq - 1));
      await tx.put('meta', { key: 'syncCursor', value: cursor });
      return {
        applied, keptLocal, settingsChanged, blockedSeq, blocked: blockedRows, cursor,
        landedKeys: [...landedKeys], keptKeys: [...keptKeys],
        settingsLandedIds: [...settingsLandedIds], settingsKeptIds: [...settingsKeptIds],
      };
    });
  }

  /**
   * Settles discard-verification markers after a COMPLETE reset scan, the
   * only scan that can prove a record's absence from the server. A marker
   * clears when the server copy landed in this scan, when a pending or
   * rejected row already makes the record's state visible, or when the
   * local record is gone/deleted/default. Otherwise the discarded record
   * exists only on this device: it is re-flagged rejected
   * (`not-on-server`) instead of staying silently diverged, and the caller
   * reports it as a warning, never a success. The record itself is never
   * deleted — discarding promised not to delete any record.
   */
  async function verifyDiscardMarkers(landedKeys, keptKeys, session = null) {
    const markers = await listDiscardVerify(db);
    if (!markers.length) return { diverged: [], unverified: 0 };
    const landed = new Set(landedKeys || []);
    const kept = new Set(keptKeys || []);
    const diverged = [];
    const stores = Array.from(new Set([...SYNCED_STORES, 'meta', 'outbox', 'recordSync']));
    await db.tx(stores, 'readwrite', async (tx) => {
      // A scan whose link dropped before verification settles nothing:
      // markers survive for the next link's scan instead of re-flagging
      // records on the unlinked book.
      if (session && session.workspaceId
        && !(await persistedLinkMatchesInTx(tx, session))) return;
      const outbox = await tx.getAll('outbox');
      const queuedKeys = new Set(outbox.map((row) => recordKey(row.store, row.recordId)));
      for (const marker of markers) {
        const key = recordKey(marker.store, marker.id);
        if (!SYNCED_STORES.includes(marker.store)) continue;
        if (landed.has(key) || kept.has(key) || queuedKeys.has(key)) continue;
        const local = await tx.get(marker.store, marker.id);
        if (!local || local.deletedAt || isDefaultRecord(local)) continue;
        // A keep-local settlement accepted exactly this rev: the absence
        // is decided, not a divergence to re-flag forever.
        const acceptedRow = await tx.get('meta', NOT_ON_SERVER_ACCEPTED_META_KEY);
        const accepted = acceptedRow && Array.isArray(acceptedRow.value)
          ? acceptedRow.value : [];
        if (accepted.some((entry) => entry && entry.store === marker.store
          && entry.id === marker.id
          && Number(entry.rev) === (Number(local.rev) || 0))) continue;
        const priorSync = await tx.get('recordSync', `${marker.store}:${marker.id}`);
        await tx.put('outbox', {
          id: key,
          store: marker.store,
          recordId: marker.id,
          rev: Number(local.rev) || 0,
          op: 'put',
          at: local.updatedAt || new Date().toISOString(),
          body: local,
          rejected: true,
          reason: 'not-on-server',
          rejectedAt: new Date().toISOString(),
          // Same F-06 stamp: only a server version newer than the base
          // this device knew may clear this decision on landing.
          rejectedBaseSeq: priorSync ? Number(priorSync.seq) || 0 : 0,
        });
        diverged.push({ store: marker.store, id: marker.id });
      }
      // Only the markers this scan settled are cleared: a discard that
      // happened while the pull was running left a newer marker behind,
      // and wiping it would re-open the silent-divergence hole.
      const settled = new Set(markers.map((marker) => recordKey(marker.store, marker.id)));
      const currentRow = await tx.get('meta', DISCARD_VERIFY_META_KEY);
      const current = currentRow && Array.isArray(currentRow.value) ? currentRow.value : [];
      const remaining = current.filter((entry) => entry && entry.store && entry.id
        && !settled.has(recordKey(entry.store, entry.id)));
      await tx.put('meta', { key: DISCARD_VERIFY_META_KEY, value: remaining });
    });
    return { diverged, unverified: 0 };
  }

  async function pullAllLocked(session, options = {}) {
    const reset = Boolean(options.reset);
    // The outcome shape callers already handle, for a link that dropped
    // before or during the pull: incomplete, nothing (further) applied,
    // and `unlinked` so tails (repull flags, callbacks, lastSyncAt) skip.
    const unlinkedOutcome = unlinkedPullOutcome;
    if (session && session.workspaceId && !(await stillLinkedTo(session))) {
      return unlinkedOutcome({
        cursor: Number(await store.getMeta('syncCursor', 0)) || 0,
      });
    }
    let since = reset ? 0 : Number(await store.getMeta('syncCursor', 0)) || 0;
    if (reset) {
      // The cursor reset is sync state too: written only while still
      // linked to this workspace, in the same transaction as its
      // persisted-session check, so a re-link in the window keeps the
      // new link's cursor.
      const resetApplied = await writeMetaIfLinked(session, { syncCursor: 0 });
      if (!resetApplied) {
        return unlinkedOutcome({
          cursor: Number(await store.getMeta('syncCursor', 0)) || 0,
        });
      }
    }
    let applied = 0;
    let keptLocal = 0;
    let pages = 0;
    let settingsChanged = false;
    const landedKeys = new Set();
    const keptKeys = new Set();
    const settingsLandedIds = new Set();
    const settingsKeptIds = new Set();
    let blocked = [];
    let cursor = since;
    let complete = false;
    let unlinked = false;
    for (let guard = 0; guard < SYNC_TIMINGS.maxPullPages; guard += 1) {
      // Before EVERY page fetch: an unlink during the previous page (or
      // while it applied) means the next page is never requested with the
      // old link's token.
      if (session && session.workspaceId && !(await stillLinkedTo(session))) {
        unlinked = true;
        break;
      }
      const response = await api.pull({ workspaceId: session.workspaceId, since, limit: SYNC_TIMINGS.pullLimit }, session.token);
      // And before applying the landing page — licence, records, cursor:
      // a page that lands after unlink applies none of them.
      if (session && session.workspaceId && !(await stillLinkedTo(session))) {
        unlinked = true;
        break;
      }
      checkProtocol(response);
      checkWorkspace(response, session);
      // The owner's licence travels with every pull, so a device learns about a change the
      // next time it reaches the server, and keeps working until then.
      await applyLicenseLocked(session, response.license === 'locked');
      setServerTime(response.serverTime);
      const changes = Array.isArray(response.changes) ? response.changes : [];
      const nextSeq = Number.isFinite(response.nextSeq) ? Number(response.nextSeq) : since;
      const page = await applyPageLocked(changes, nextSeq, { blockedBefore: blocked, session });
      if (page.unlinked) {
        unlinked = true;
        cursor = page.cursor;
        break;
      }
      applied += page.applied;
      keptLocal += page.keptLocal;
      settingsChanged = settingsChanged || page.settingsChanged;
      for (const key of page.landedKeys || []) landedKeys.add(key);
      for (const key of page.keptKeys || []) keptKeys.add(key);
      for (const id of page.settingsLandedIds || []) settingsLandedIds.add(id);
      for (const id of page.settingsKeptIds || []) settingsKeptIds.add(id);
      blocked = page.blocked || [];
      cursor = page.cursor;
      pages += 1;
      state.applied = applied;
      state.pullBlocked = blocked;
      const hasMore = Boolean(response.hasMore);
      if (options.onProgress) options.onProgress({ applied, keptLocal, since: nextSeq, cursor, pages, hasMore, blockedSeq: page.blockedSeq });
      if (onProgress) onProgress({ applied, keptLocal, since: nextSeq, cursor, pages, hasMore, blockedSeq: page.blockedSeq });
      if (!hasMore) {
        complete = true;
        break;
      }
      // A blocked change holds the PERSISTED cursor before it, but fetching
      // continues from nextSeq: records after the first page (the client's
      // book is ~720 records against a 500 page) must never starve behind
      // one locked item. They replay idempotently on the next pull, which
      // starts again from the held cursor.
      if (nextSeq <= since) break; // server not advancing: stop, incomplete
      since = nextSeq;
    }
    // The link can also drop after the last page applied, before the tail
    // writes: hasSyncedBefore and discard verification belong to the link
    // and must not resurrect over clearSession's reset.
    if (!unlinked && session && session.workspaceId
      && !(await stillLinkedTo(session))) {
      unlinked = true;
      complete = false;
    }
    // Discard verification needs a complete reset scan: an incremental or
    // partial pull cannot prove a discarded record is absent from the
    // server, so its marker survives (and keeps the status rejected) until
    // a scan that can prove it. A conversion-blocked but complete scan did
    // fetch every page, so absence is proven even while the cursor is held.
    let diverged = [];
    let unverifiedDiscardCount = 0;
    if (reset && complete && !unlinked) {
      const verified = await verifyDiscardMarkers(landedKeys, keptKeys, session);
      diverged = verified.diverged;
    } else {
      unverifiedDiscardCount = (await listDiscardVerify(db)).length;
    }
    // The store's cached dataset was built before these records arrived, and the derived
    // stores are rebuilt once for the whole pull, never per record. This
    // stays even after unlink: pages that landed before it are local data
    // now, and their derived stores must match them.
    store.invalidate();
    await store.refreshDerivedStores();
    // The link can also drop while derived stores rebuild: re-prove it
    // before any tail write or state claim below.
    if (!unlinked && session && session.workspaceId
      && !(await stillLinkedTo(session))) {
      unlinked = true;
      complete = false;
    }
    // Only a complete, unblocked scan earns «has synced»: an incomplete or
    // blocked first pull must keep pull-before-first-push (and the settings
    // quarantine) armed for the next attempt instead of letting this device
    // push over a book it never fully received. The write is atomic with
    // its persisted-session check: an unlink/re-link committing in the
    // tail window is seen inside the transaction, the flag does not
    // resurrect, and the outcome reports the dropped link so caller
    // tails (lastSyncAt, callbacks, state) skip entirely.
    if (complete && !blocked.length && !unlinked) {
      const tailApplied = await writeMetaIfLinked(session, { hasSyncedBefore: true });
      if (!tailApplied) {
        unlinked = true;
        complete = false;
      }
    }
    if (!unlinked) {
      state.pullIncomplete = !complete || blocked.length > 0;
      state.initialDone = true;
      state.pullBlocked = blocked;
    }
    const blockedSeq = blocked.length ? Math.min(...blocked.map((row) => row.seq)) : null;
    return {
      applied, keptLocal, pages, settingsChanged,
      settingsLandedIds: [...settingsLandedIds],
      settingsKeptIds: [...settingsKeptIds],
      blocked, blockedSeq, blockedCount: blocked.length,
      blockedReason: blocked.length ? (blocked[0].reason || 'conversion-locked-pull') : null,
      diverged, divergedCount: diverged.length, unverifiedDiscardCount,
      cursor, complete, unlinked,
    };
  }

  async function handleError(error, session = null) {
    // An error landing for a link this device has since dropped is moot:
    // no login overlay (onNeedsLogin), no blocked screen, no licence lock,
    // no retry — the book is local now and the old workspace's verdict
    // must not reach the person over it.
    if (session && session.workspaceId && !(await stillLinkedTo(session))) {
      state.lastError = null;
      return { retry: false, unlinked: true };
    }
    if (error instanceof api.SyncHttpError) {
      if (error.status === 401) {
        state.lastError = 'login-required';
        if (onNeedsLogin) onNeedsLogin();
        return { retry: false };
      }
      if (error.status === 403 && error.code === 'license-locked') {
        // Same unlink race as the pull licence answer: a refusal for a
        // link this device has since dropped must not re-lock it. With
        // no session in hand, fall back to the current one.
        await applyLicenseLocked(session || (getSession ? getSession() : null), true);
        state.lastError = 'license-locked';
        return { retry: false };
      }
      if (error.status === 403 && error.code === 'device-revoked') {
        state.blocked = { kind: 'revoked' };
        state.lastError = 'device-revoked';
        if (onBlocked) onBlocked(state.blocked);
        return { retry: false };
      }
      if (error.status === 426 || error.code === 'client-too-old') {
        state.blocked = { kind: 'protocol', minClientProtocol: error.payload && error.payload.minClientProtocol };
        state.lastError = 'client-too-old';
        if (onBlocked) onBlocked(state.blocked);
        return { retry: false };
      }
      if (error.status === 409 && error.code === 'workspace-mismatch') {
        state.blocked = { kind: 'workspace-mismatch', serverWorkspaceId: error.payload && error.payload.serverWorkspaceId };
        state.lastError = 'workspace-mismatch';
        if (onBlocked) onBlocked(state.blocked);
        return { retry: false };
      }
      state.lastError = error.code || `http-${error.status}`;
      return { retry: error.isNetwork || error.status >= 500 || error.status === 429 };
    }
    if (error && error.code === 'logo-too-large') {
      state.blocked = { kind: 'logo' };
      state.lastError = 'logo-too-large';
      if (onBlocked) onBlocked(state.blocked);
      return { retry: false };
    }
    state.lastError = String((error && error.code) || (error && error.message) || error);
    return { retry: true };
  }

  function scheduleRetry() {
    if (typeof setTimeout !== 'function') return;
    state.backoffMs = Math.min(state.backoffMs ? state.backoffMs * 2 : SYNC_TIMINGS.backoffStartMs, SYNC_TIMINGS.backoffMaxMs);
    if (state.retryTimer) clearTimeout(state.retryTimer);
    state.retryTimer = setTimeout(() => {
      state.retryTimer = null;
      syncNow({ reason: 'retry' });
    }, state.backoffMs);
    if (state.retryTimer && typeof state.retryTimer.unref === 'function') state.retryTimer.unref();
  }

  async function syncNow(options = {}) {
    if (mode === 'demo') return { skipped: 'demo' };
    const session0 = getSession ? getSession() : null;
    if (!session0 || !session0.workspaceId) return { skipped: 'not-linked' };
    // Logo and revoked blocks are the ones an explicit resync can clear:
    // the logo by fixing it in settings, revoked by the owner un-revoking
    // the device — after which «زامن الآن» (manual) or signing in (login)
    // must actually retry instead of staying blocked forever. If either
    // still holds, the attempt re-blocks visibly. Protocol/mismatch stay
    // blocked. Automatic reasons never release either block, and offline
    // manual does not clear-then-reblock over the work.
    if (state.blocked && ['logo', 'revoked'].includes(state.blocked.kind)
      && ['manual', 'login'].includes(options.reason)
      && isOnline()) {
      state.blocked = null;
      state.lastError = null;
    }
    if (state.blocked) return { skipped: 'blocked' };
    // The one lock is held (or queued for): syncNow never queues behind an
    // explicit pull/discard — it asks for a rerun once the lock goes idle.
    if (lockBusy > 0) {
      state.rerun = true;
      return { skipped: 'busy' };
    }
    if (!isOnline()) {
      await publish();
      return { skipped: 'offline' };
    }
    return withSyncLock(() => syncNowLocked(session0));
  }

  async function syncNowLocked(session) {
    state.lastError = null;
    let result = {};
    const target = session;
    try {
      await publish();
      if (ensureAccess) session = await ensureAccess();
      // The link this sync was started for dropped while access was being
      // ensured (or was replaced by another workspace): nothing is sent
      // for it, and its expired token raises no login overlay over the
      // now-local (or newly linked) book.
      if (!(await stillLinkedTo(target))) {
        state.lastError = null;
        return { skipped: 'unlinked' };
      }
      if (!session?.token || (session.expiresAt && Date.parse(session.expiresAt) <= serverNow())) {
        state.lastError = 'login-required';
        if (onNeedsLogin) onNeedsLogin();
        return { skipped: 'login' };
      }
      const first = pullBeforeFirstPush && !(await store.getMeta('hasSyncedBefore', false));
      if (first) await quarantineSettingsBeforeFirstPull(session);
      // A locked licence stops writes at the door: nothing is even offered to the server.
      const locked = typeof store.licenseLocked === 'function' ? await store.licenseLocked() : false;
      const pushed = locked
        ? { sent: 0, skipped: 'license-locked' }
        : (first ? { sent: 0, skipped: 'first-pull' } : await pushAllLocked(session));
      // Unlinked during the push: no pull follows for the old link.
      if (pushed.unlinked) {
        state.lastError = null;
        return { skipped: 'unlinked', pushed };
      }
      const repullSettings = await settingsRepullNeeded();
      // A discarded rejected row whose verification re-pull failed (or never
      // ran) forces a reset scan here: an incremental pull past the cursor
      // cannot prove the server copy landed and must not call the record
      // synced while it may exist only on this device.
      const verifyDiscards = (await listDiscardVerify(db)).length > 0;
      const repullOpening = await openingRepullNeeded();
      const pulled = await pullAllLocked(session, { reset: first || repullSettings || verifyDiscards || repullOpening });
      // Unlinked during the pull: no repull flag is cleared, no first-pull
      // or remote-data callback fires, and no lastSyncAt is written for
      // the dropped link.
      if (pulled.unlinked) {
        state.lastError = null;
        return { skipped: 'unlinked', pushed, pulled };
      }
      // Only once the owner's settings actually landed (or a complete
      // unblocked scan proved none exist): a conversion lock before the
      // settings row must not clear the repair flag early.
      if (repullSettings || first) await clearSettingsRepullIfRepaired(pulled, session);
      if (repullOpening) await clearOpeningRepullIfRepaired(pulled, session);
      // The link can drop while the flags clear: no first-pull or
      // remote-data callback fires over the unlinked/new book.
      if (!(await stillLinkedTo(session))) {
        state.lastError = null;
        return { skipped: 'unlinked', pushed, pulled };
      }
      if (first && onFirstPull) await onFirstPull();
      else if (pulled.applied && onRemoteData) onRemoteData(pulled);
      // hasSyncedBefore + lastSyncAt in one session-conditioned
      // transaction; an unlink in the tail window claims no state.
      const tail = await finishPullTail(session, pulled);
      if (tail.unlinked) {
        state.lastError = null;
        return { skipped: 'unlinked', pushed, pulled };
      }
      const pullClean = tail.pullClean;
      state.backoffMs = 0;
      result = {
        pushed, pulled,
        blockedSeq: pulled.blockedSeq, blockedCount: pulled.blockedCount,
        blockedReason: pulled.blockedReason || null,
        divergedCount: pulled.divergedCount || 0,
        complete: pulled.complete,
      };
    } catch (error) {
      const outcome = await handleError(error, session);
      if (outcome.retry) scheduleRetry();
      result = { error: state.lastError };
    } finally {
      await publish();
    }
    return result;
  }

  function noteChange() {
    if (mode === 'demo') return;
    if (typeof setTimeout !== 'function') return;
    if (state.debounceTimer) clearTimeout(state.debounceTimer);
    state.debounceTimer = setTimeout(() => {
      state.debounceTimer = null;
      syncNow({ reason: 'change' });
    }, SYNC_TIMINGS.pushDebounceMs);
    if (state.debounceTimer && typeof state.debounceTimer.unref === 'function') state.debounceTimer.unref();
  }

  async function initialPullLocked(options = {}) {
    // Capture the target link before ensuring access: if renewal itself
    // fails after an unlink, the error still knows which link it
    // belonged to and stays silent instead of surfacing over the
    // now-local book.
    const target = getSession ? getSession() : null;
    let session = target;
    try {
      session = ensureAccess ? await ensureAccess() : target;
      if (!session || !session.workspaceId) throw new SyncEngineNotAvailableError('initial pull');
      // Unlinked while access was being ensured: an incomplete outcome,
      // not a login error over the now-local book.
      if (!(await stillLinkedTo(session))) {
        state.lastError = null;
        return unlinkedPullOutcome({
          cursor: Number(await store.getMeta('syncCursor', 0)) || 0,
        });
      }
      if (!session.token || (session.expiresAt && Date.parse(session.expiresAt) <= serverNow())) {
        throw new api.SyncHttpError(401, 'login-required');
      }
      await quarantineSettingsBeforeFirstPull(session);
      const pulled = await pullAllLocked(session, { ...options, reset: options.reset !== false });
      if (pulled.unlinked) {
        state.lastError = null;
        return pulled;
      }
      if (options.reset !== false) {
        await clearSettingsRepullIfRepaired(pulled, session);
        await clearOpeningRepullIfRepaired(pulled, session);
      }
      // hasSyncedBefore + lastSyncAt in one session-conditioned
      // transaction; an unlink/re-link in the tail window (or while the
      // flags cleared) reports the dropped link and claims no state.
      const tail = await finishPullTail(session, pulled);
      if (tail.unlinked) {
        state.lastError = null;
        return { ...pulled, complete: false, unlinked: true };
      }
      await publish();
      return pulled;
    } catch (error) {
      // Completely silent after unlink: no throw to the login view, no
      // onNeedsLogin, no licence lock, no error state — the book is
      // local (or newly linked) now and the old workspace's verdict
      // must not reach the person over it. While still linked the
      // error propagates exactly as before; the login view owns it.
      const link = (session && session.workspaceId) ? session : target;
      if (link && link.workspaceId && !(await stillLinkedTo(link))) {
        state.lastError = null;
        return unlinkedPullOutcome({
          cursor: Number(await store.getMeta('syncCursor', 0)) || 0,
        });
      }
      throw error;
    }
  }

  async function fullRepullLocked() {
    await publish();
    // Capture the target link before ensuring access: if renewal itself
    // fails after an unlink, handleError still knows which link the error
    // belonged to and stays silent instead of raising onNeedsLogin.
    let session = getSession ? getSession() : null;
    try {
      session = ensureAccess ? await ensureAccess() : session;
      if (!session || !session.workspaceId) throw new SyncEngineNotAvailableError('full re-pull');
      if (!(await stillLinkedTo(session))) {
        state.lastError = null;
        return unlinkedPullOutcome({
          cursor: Number(await store.getMeta('syncCursor', 0)) || 0,
        });
      }
      if (!session.token || (session.expiresAt && Date.parse(session.expiresAt) <= serverNow())) throw new api.SyncHttpError(401, 'login-required');
      const pulled = await pullAllLocked(session, { reset: true });
      if (pulled.unlinked) {
        state.lastError = null;
        return pulled;
      }
      await clearSettingsRepullIfRepaired(pulled, session);
      await clearOpeningRepullIfRepaired(pulled, session);
      const tail = await finishPullTail(session, pulled);
      if (tail.unlinked) {
        state.lastError = null;
        return { ...pulled, complete: false, unlinked: true };
      }
      state.lastError = tail.pullClean ? null : 'pull-incomplete';
      return pulled;
    } catch (error) {
      const outcome = await handleError(error, session);
      // The link dropped while the re-pull was in flight: its error is
      // moot and surfaces as an incomplete outcome, not a failure toast.
      if (outcome.unlinked) {
        return unlinkedPullOutcome({
          cursor: Number(await store.getMeta('syncCursor', 0)) || 0,
        });
      }
      throw error;
    } finally {
      await publish();
    }
  }

  // Public entry points: every one of them takes the SAME lock. Explicit
  // operations queue in arrival order; none can interleave with another.
  function initialPull(options = {}) {
    return withSyncLock(() => initialPullLocked(options));
  }
  function fullRepull() {
    return withSyncLock(() => fullRepullLocked());
  }
  function pushAll(session, options = {}) {
    return withSyncLock(() => pushAllLocked(session, options));
  }
  function pullAll(session, options = {}) {
    return withSyncLock(() => pullAllLocked(session, options));
  }
  function applyPage(changes, nextSeq, options = {}) {
    // Default to this device's current session so a direct call is guarded
    // exactly like a pull page; no session (local/test use) stays unguarded.
    const session = options.session !== undefined
      ? options.session : (getSession ? getSession() : null);
    return withSyncLock(() => applyPageLocked(changes, nextSeq, { ...options, session }));
  }
  function applyServerRecord(storeName, body, seq, options = {}) {
    const session = options.session !== undefined
      ? options.session : (getSession ? getSession() : null);
    return withSyncLock(() => applyServerRecordLocked(storeName, body, seq, { ...options, session }));
  }

  /**
   * Discard + verification re-pull as ONE locked operation: the discard can
   * never race a push deciding the same row, and no sync can slip between
   * the discard and the scan that proves the server copy landed. Returns
   * { discarded, outcome }; discarded:false (a newer pending edit already
   * replaced the row, or it is gone) runs NO pull and claims no success.
   * A failed re-pull is an incomplete outcome, never a success — the
   * verification marker keeps the status rejected until a scan proves it.
   */
  async function repullOutcomeLocked() {
    try {
      return await fullRepullLocked();
    } catch {
      return { complete: false, blockedSeq: null };
    }
  }
  function discardRejectedAndRepull(rowId) {
    return withSyncLock(async () => {
      const discarded = await discardRejected(db, rowId);
      if (!discarded) return { discarded: false, outcome: null };
      return { discarded: true, outcome: await repullOutcomeLocked() };
    });
  }
  function discardAllRejectedAndRepull() {
    return withSyncLock(async () => {
      const discarded = await discardAllRejected(db);
      if (!discarded) return { discarded: 0, outcome: null };
      return { discarded, outcome: await repullOutcomeLocked() };
    });
  }
  /**
   * Retry under the same lock. A pull-side row retries by re-pulling; a
   * push-side row is un-flagged and queued. { retried:false } when the row
   * is no longer rejected — the caller must not announce a retry that
   * never happened.
   */
  async function rebaseRejectedSettingsRow(row) {
    if (row.store === 'settings' && ['public', 'private'].includes(row.recordId)
      && (row.logoShrinkOf || row.settingsFieldAt
        || (Array.isArray(row.logoCarriedFields) && row.logoCarriedFields.length))) {
      // An explicit retry is the owner's decision to push this edit:
      // rebase it onto the landed local winner first, so exactly its
      // disjoint fields push — never the whole pre-winner body over
      // winner fields, and a quarantined edit rides only now.
      await db.tx(['settings', 'outbox'], 'readwrite', async (tx) => {
        const local = await tx.get('settings', row.recordId);
        if (local) {
          await rebaseSettingsRowInTx(tx, local, {
            applyLocal: true, requireLogoMoved: true, allowQuarantinedTouch: true,
          });
        }
      });
    }
  }
  function retryRejectedAndRepull(rowId) {
    return withSyncLock(async () => {
      const row = await db.get('outbox', rowId);
      if (!row || !row.rejected) return { retried: false, outcome: null };
      if (row.direction === 'pull') {
        return { retried: true, outcome: await repullOutcomeLocked() };
      }
      await rebaseRejectedSettingsRow(row);
      const next = await retryRejected(db, rowId);
      if (!next) return { retried: false, outcome: null };
      noteChange();
      return { retried: true, outcome: null };
    });
  }
  /**
   * «أعد محاولة الكل»: every push-side rejected row re-queued in dependency
   * order (items before documents), then ONE sync under the same lock — the
   * owner never presses retry 41 times. Pull-side rows retry by the re-pull
   * inside that same sync. Returns the counts and how many are STILL
   * rejected after the sync, so the screen reports the truth, not hope.
   */
  /**
   * Explicit settlement for the two states discard cannot end (C13):
   * not-on-server ('delete-local' | 'keep-local') and conversion-locked-pull
   * ('keep-local' | 'accept-server'). Conversion decisions and deleting a
   * local-only record are the owner's; keeping a local-only record (the
   * non-owner settings case) is open to whoever holds the device. A settled
   * conversion decision pulls incrementally at once so the freed cursor is
   * proven, not promised. Returns { settled, reason?, outcome }.
   */
  function settleRejected(rowId, decision) {
    return withSyncLock(async () => {
      const row = await db.get('outbox', rowId);
      if (!row || !row.rejected) return { settled: false, reason: 'not-rejected', outcome: null };
      const session = getSession ? getSession() : null;
      const isOwner = !session || !session.role || session.role === 'owner';
      if (row.direction === 'pull' && row.reason === 'conversion-locked-pull') {
        if (!isOwner) return { settled: false, reason: 'owner-only', outcome: null };
        const result = await settleConversionLockedPull(db, rowId, decision);
        if (!result.settled) return { ...result, outcome: null };
        store.invalidate();
        let outcome = null;
        if (session && session.workspaceId) {
          try {
            outcome = await pullAllLocked(session, { reset: false });
          } catch {
            outcome = { complete: false, blockedSeq: null };
          }
        }
        return { ...result, outcome };
      }
      if (row.direction !== 'pull' && row.reason === 'not-on-server') {
        if (decision === 'delete-local' && !isOwner) {
          return { settled: false, reason: 'owner-only', outcome: null };
        }
        const result = await settleNotOnServer(db, rowId, decision);
        if (result.settled) store.invalidate();
        return { ...result, outcome: null };
      }
      return { settled: false, reason: 'not-settleable', outcome: null };
    });
  }
  function retryAllRejectedAndSync() {
    return withSyncLock(async () => {
      const rows = await db.getAll('outbox');
      for (const row of rows.filter((entry) => entry.rejected && entry.direction !== 'pull')) {
        await rebaseRejectedSettingsRow(row);
      }
      const { retried, pullCount, ids, pullIds } = await retryAllRejected(db);
      if (!retried && !pullCount) {
        return {
          retried: 0, pullCount: 0, remaining: 0,
          pendingRemaining: 0, rejectedRemaining: 0, synced: false, outcome: null,
        };
      }
      const session = getSession ? getSession() : null;
      const outcome = session && session.workspaceId ? await syncNowLocked(session) : null;
      // The truth the screen reports: of the rows THIS press re-queued,
      // how many the server has not acknowledged yet. A re-queued row is
      // pending, not rejected, so counting rejected rows alone reported
      // «وصلت كلها للخادم» over a failed sync / no session while every
      // row still sat in the queue. Any of the retried ids still in the
      // outbox — pending or rejected again — is unacknowledged; pull-side
      // rows still rejected are unrepaired.
      const retriedIds = new Set([...(ids || []), ...(pullIds || [])]);
      const after = (await db.getAll('outbox')).filter((row) => retriedIds.has(row.id));
      const rejectedRemaining = after.filter((row) => row.rejected).length;
      const pendingRemaining = after.length - rejectedRemaining;
      const remaining = after.length;
      const synced = Boolean(outcome && !outcome.error && !outcome.skipped
        && outcome.complete !== false);
      return {
        retried, pullCount, remaining, pendingRemaining, rejectedRemaining,
        synced, outcome,
      };
    });
  }

  function addListener(target, event, handler) {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(event, handler);
    state.listeners.push(() => target.removeEventListener(event, handler));
  }

  function start() {
    if (state.started) return state;
    state.started = true;
    const global = typeof window !== 'undefined' ? window : null;
    addListener(global, 'online', () => { syncNow({ reason: 'online' }); });
    addListener(global, 'offline', () => { publish(); });
    // the store dispatches on `document` without bubbling, so listen there, not on window
    addListener(typeof document !== 'undefined' ? document : global, 'pt:saved', () => { noteChange(); });
    if (typeof document !== 'undefined') {
      addListener(document, 'visibilitychange', () => {
        if (document.visibilityState === 'visible') syncNow({ reason: 'visible' });
      });
    }
    if (typeof setInterval === 'function') {
      state.intervalTimer = setInterval(() => {
        const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
        if (visible) syncNow({ reason: 'interval' });
      }, SYNC_TIMINGS.pullIntervalMs);
      if (state.intervalTimer && typeof state.intervalTimer.unref === 'function') state.intervalTimer.unref();
    }
    publish();
    return state;
  }

  function stop() {
    state.started = false;
    for (const off of state.listeners) off();
    state.listeners = [];
    if (state.retryTimer) clearTimeout(state.retryTimer);
    if (state.intervalTimer) clearInterval(state.intervalTimer);
    if (state.debounceTimer) clearTimeout(state.debounceTimer);
    state.retryTimer = null;
    state.intervalTimer = null;
    state.debounceTimer = null;
  }

  return {
    start,
    stop,
    syncNow,
    noteChange,
    initialPull,
    fullRepull,
    pushAll,
    pullAll,
    discardRejectedAndRepull,
    discardAllRejectedAndRepull,
    retryRejectedAndRepull,
    retryAllRejectedAndSync,
    settleRejected,
    withSyncLock,
    publish,
    applyPage,
    applyServerRecord,
    setBaseSeq,
    readBaseSeqs,
    get state() {
      return state;
    },
    get blocked() {
      return state.blocked;
    },
    clearBlocked() {
      state.blocked = null;
      state.lastError = null;
    },
  };
}
