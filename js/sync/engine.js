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
import { listPending, markSent, markRejected, pendingCount, batchIdFor } from './outbox.js';
import { storeRule, normalizeLegacyBody } from './rules.js';
import { setServerTime, syncedNow } from './clock.js';
import { PROTOCOL_VERSION } from '../config/backend.js';
import { shrinkLogoDataUrl, logoFitsSync } from '../docs/logo.js';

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
  };
}

function estimateChangeBytes(row) {
  const body = cleanBody(row.store, row.body);
  return JSON.stringify({ store: row.store, id: row.recordId, baseSeq: 0, deleted: false, body }).length + 64;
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
    initialDone: false,
    applied: 0,
    retryTimer: null,
    intervalTimer: null,
    debounceTimer: null,
    listeners: [],
  };

  async function publish() {
    const session = getSession ? getSession() : null;
    const linked = Boolean(session && session.workspaceId);
    let pending = 0;
    try {
      pending = await pendingCount(db);
    } catch {
      pending = 0;
    }
    let statusState = 'local';
    if (linked) {
      if (state.blocked && state.blocked.kind === 'protocol') statusState = 'protocol';
      else if (state.blocked && state.blocked.kind === 'revoked') statusState = 'locked';
      else if (state.blocked) statusState = 'error';
      else if (!isOnline()) statusState = 'offline';
      else if (state.running) statusState = 'syncing';
      else if (state.lastError === 'login-required' || !session.token
        || (session.expiresAt && Date.parse(session.expiresAt) <= Date.now())) statusState = 'locked';
      else if (state.lastError) statusState = 'error';
      else if (pending > 0) statusState = 'pending';
      else statusState = state.checkedThisRun ? 'synced' : 'waiting';
    }
    if (statusStore) {
      statusStore.set({
        state: statusState,
        linked,
        pendingChanges: pending,
        lastSyncAt: state.lastSyncAt,
        message: state.lastError,
        blocked: state.blocked,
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

  async function readBaseSeqs(rows) {
    const map = new Map();
    const stored = await db.getAll('recordSync');
    for (const row of stored) map.set(recordKey(row.store, row.recordId), Number(row.seq) || 0);
    const out = new Map();
    for (const row of rows) out.set(recordKey(row.store, row.recordId), map.get(recordKey(row.store, row.recordId)) || 0);
    return out;
  }

  async function setBaseSeq(storeName, recordId, seq) {
    if (!Number.isFinite(seq)) return;
    await db.put('recordSync', { id: `${storeName}:${recordId}`, store: storeName, recordId, seq: Number(seq) });
  }

  async function applyServerRecord(storeName, body, seq) {
    await db.tx([storeName, 'recordSync'], 'readwrite', async (tx) => {
      await tx.put(storeName, body);
      await tx.put('recordSync', { id: `${storeName}:${body.id}`, store: storeName, recordId: body.id, seq: Number(seq) || 0 });
    });
    // the app store caches the dataset for its screens: a pulled record must be visible
    store.invalidate();
  }

  /** Applies the results of one push batch: acknowledged, lost conflicts, rejections. */
  async function applyPushResults(results, rows, session) {
    const byKey = new Map(rows.map((row) => [recordKey(row.store, row.recordId), row]));
    const sent = [];
    for (const result of results) {
      const row = byKey.get(recordKey(result.store, result.id));
      if (!row) continue;
      if (result.status === 'rejected') {
        await markRejected(db, row, result.reason || 'rejected');
        continue;
      }
      if (result.status === 'conflict-lost') {
        const winner = result.serverVersion && result.serverVersion.body;
        if (winner) await applyServerRecord(result.store, winner, result.seq);
        sent.push(row);
        continue;
      }
      await setBaseSeq(result.store, result.id, result.seq);
      sent.push(row);
    }
    await markSent(db, sent);
    store.invalidate();
    if (typeof window !== 'undefined' && window.dispatchEvent) {
      window.dispatchEvent(new CustomEvent('pt:sync-applied'));
    }
    return { acknowledged: sent.length, rejected: results.filter((row) => row.status === 'rejected').length };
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
   */
  async function ensureLogoFitsSync() {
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
    if (shrunk && shrunk !== logo) await store.saveSettings('public', { logoDataUrl: shrunk });
  }

  async function pushAll(session, options = {}) {
    await ensureLogoFitsSync();
    const guard = await checkEmptyGuard();
    if (!guard.safe) {
      // Never push the absence of data: re-pull everything instead, silently.
      const pulled = await pullAll(session, { reset: true });
      return { repulled: true, sent: 0, pulled };
    }
    let sent = 0;
    const total = (await listPending(db)).filter((row) => !isDefaultRecord(row.body)).length;
    if (options.onProgress) options.onProgress({ phase: 'push', sent: 0, total });
    for (let round = 0; round < SYNC_TIMINGS.maxPushRounds; round += 1) {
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
        try {
          response = await api.push({
            batchId: batchIdFor(batch.slice(0, attempt.length)),
            workspaceId: session.workspaceId,
            changes: attempt,
          }, session.token);
          break;
        } catch (error) {
          if (!isPayloadTooLarge(error)) throw error;
          if (attempt.length > 1) {
            attempt = attempt.slice(0, Math.ceil(attempt.length / 2));
            continue;
          }
          await markRejected(db, batch[0], 'payload-too-large');
          attempt = null;
          break;
        }
      }
      if (!attempt) continue;
      checkProtocol(response);
      checkWorkspace(response, session);
      setServerTime(response.serverTime);
      await applyPushResults(response.results || [], batch.slice(0, attempt.length), session);
      sent += attempt.length;
      if (options.onProgress) options.onProgress({ phase: 'push', sent, total });
      if (batch.length >= rows.length) break;
    }
    return { sent, repulled: false };
  }

  /** One pull page: records and cursor in the same transaction, always. */
  async function applyPage(changes, nextSeq) {
    const stores = Array.from(new Set([...SYNCED_STORES, 'recordSync', 'meta', 'outbox']));
    return db.tx(stores, 'readwrite', async (tx) => {
      const outbox = await tx.getAll('outbox');
      const pendingKeys = new Set(outbox.filter((row) => !row.rejected).map((row) => recordKey(row.store, row.recordId)));
      let applied = 0;
      let keptLocal = 0;
      let settingsChanged = false;
      for (const change of changes) {
        const rule = storeRule(change.store);
        if (!rule || !change.body || change.body.id !== change.id) continue;
        if (pendingKeys.has(recordKey(change.store, change.id))) {
          // Keep the local edit and its old base seq; the server decides on push.
          keptLocal += 1;
          continue;
        }
        let body = change.body;
        // A field marked neverSync lives on this device only, so the server's copy of the row
        // never carries it. Replacing the row wholesale would delete the quick-unlock secret
        // and the id->name map on every pull; carry the local values over instead.
        if (rule.neverSync && rule.neverSync.length) {
          const local = await tx.get(change.store, change.id);
          if (local) {
            const keep = {};
            for (const key of rule.neverSync) {
              if (local[key] !== undefined) keep[key] = local[key];
            }
            if (Object.keys(keep).length) body = { ...body, ...keep };
          }
        }
        await tx.put(change.store, body);
        await tx.put('recordSync', { id: `${change.store}:${change.id}`, store: change.store, recordId: change.id, seq: Number(change.seq) || 0 });
        // The two settings rows decide what the open screen looks like, so the caller is told
        // a pull carried one: a device that is already running must repaint, not wait for a reload.
        if (change.store === 'settings') settingsChanged = true;
        applied += 1;
      }
      await tx.put('meta', { key: 'syncCursor', value: Number(nextSeq) || 0 });
      return { applied, keptLocal, settingsChanged };
    });
  }

  async function pullAll(session, options = {}) {
    const reset = Boolean(options.reset);
    let since = reset ? 0 : Number(await store.getMeta('syncCursor', 0)) || 0;
    if (reset) await store.setMeta('syncCursor', 0);
    let applied = 0;
    let keptLocal = 0;
    let pages = 0;
    let settingsChanged = false;
    for (let guard = 0; guard < SYNC_TIMINGS.maxPullPages; guard += 1) {
      const response = await api.pull({ workspaceId: session.workspaceId, since, limit: SYNC_TIMINGS.pullLimit }, session.token);
      checkProtocol(response);
      checkWorkspace(response, session);
      // The owner's licence travels with every pull, so a device learns about a change the
      // next time it reaches the server, and keeps working until then.
      if (typeof store.setLicenseLocked === 'function') await store.setLicenseLocked(response.license === 'locked');
      setServerTime(response.serverTime);
      const changes = Array.isArray(response.changes) ? response.changes : [];
      const nextSeq = Number.isFinite(response.nextSeq) ? Number(response.nextSeq) : since;
      const page = await applyPage(changes, nextSeq);
      applied += page.applied;
      keptLocal += page.keptLocal;
      settingsChanged = settingsChanged || page.settingsChanged;
      since = nextSeq;
      pages += 1;
      state.applied = applied;
      if (options.onProgress) options.onProgress({ applied, keptLocal, since, pages, hasMore: Boolean(response.hasMore) });
      if (onProgress) onProgress({ applied, keptLocal, since, pages, hasMore: Boolean(response.hasMore) });
      if (!response.hasMore) break;
    }
    // The store's cached dataset was built before these records arrived, and the derived
    // stores are rebuilt once for the whole pull, never per record.
    store.invalidate();
    await store.refreshDerivedStores();
    await store.setMeta('hasSyncedBefore', true);
    state.initialDone = true;
    return { applied, keptLocal, pages, settingsChanged };
  }

  async function handleError(error) {
    if (error instanceof api.SyncHttpError) {
      if (error.status === 401) {
        state.lastError = 'login-required';
        if (onNeedsLogin) onNeedsLogin();
        return { retry: false };
      }
      if (error.status === 403 && error.code === 'license-locked') {
        if (typeof store.setLicenseLocked === 'function') await store.setLicenseLocked(true);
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
    let session = getSession ? getSession() : null;
    if (!session || !session.workspaceId) return { skipped: 'not-linked' };
    if (state.blocked) return { skipped: 'blocked' };
    if (state.running) {
      state.rerun = true;
      return { skipped: 'busy' };
    }
    if (!isOnline()) {
      await publish();
      return { skipped: 'offline' };
    }
    state.running = true;
    state.lastError = null;
    let result = {};
    try {
      await publish();
      if (ensureAccess) session = await ensureAccess();
      if (!session?.token || (session.expiresAt && Date.parse(session.expiresAt) <= Date.now())) {
        state.lastError = 'login-required';
        if (onNeedsLogin) onNeedsLogin();
        return { skipped: 'login' };
      }
      const first = pullBeforeFirstPush && !(await store.getMeta('hasSyncedBefore', false));
      // A locked licence stops writes at the door: nothing is even offered to the server.
      const locked = typeof store.licenseLocked === 'function' ? await store.licenseLocked() : false;
      const pushed = locked
        ? { sent: 0, skipped: 'license-locked' }
        : (first ? { sent: 0, skipped: 'first-pull' } : await pushAll(session));
      const pulled = await pullAll(session, { reset: first });
      if (first && onFirstPull) await onFirstPull();
      else if (pulled.applied && onRemoteData) onRemoteData(pulled);
      state.lastSyncAt = syncedNow();
      await store.setMeta('lastSyncAt', state.lastSyncAt);
      state.checkedThisRun = true;
      state.backoffMs = 0;
      result = { pushed, pulled };
    } catch (error) {
      const outcome = await handleError(error);
      if (outcome.retry) scheduleRetry();
      result = { error: state.lastError };
    } finally {
      state.running = false;
      await publish();
    }
    if (state.rerun) {
      state.rerun = false;
      noteChange();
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

  async function initialPull(options = {}) {
    const session = ensureAccess ? await ensureAccess() : (getSession ? getSession() : null);
    if (!session || !session.workspaceId) throw new SyncEngineNotAvailableError('initial pull');
    if (!session.token || (session.expiresAt && Date.parse(session.expiresAt) <= Date.now())) throw new api.SyncHttpError(401, 'login-required');
    const pulled = await pullAll(session, { ...options, reset: options.reset !== false });
    state.lastSyncAt = syncedNow();
    await store.setMeta('lastSyncAt', state.lastSyncAt);
    state.checkedThisRun = true;
    await publish();
    return pulled;
  }

  async function fullRepull() {
    state.running = true;
    await publish();
    try {
      const session = ensureAccess ? await ensureAccess() : (getSession ? getSession() : null);
      if (!session || !session.workspaceId) throw new SyncEngineNotAvailableError('full re-pull');
      if (!session.token || (session.expiresAt && Date.parse(session.expiresAt) <= Date.now())) throw new api.SyncHttpError(401, 'login-required');
      const pulled = await pullAll(session, { reset: true });
      state.lastSyncAt = syncedNow();
      await store.setMeta('lastSyncAt', state.lastSyncAt);
      state.checkedThisRun = true;
      state.lastError = null;
      return pulled;
    } catch (error) {
      await handleError(error);
      throw error;
    } finally {
      state.running = false;
      await publish();
    }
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
