// Backup, snapshots and restore. Source stores only: derived data is rebuilt after import.

import { BACKUP_DB_NAME, SCHEMA_VERSION, SYNCED_STORES, migrateSnapshot, isConnectionClosingError } from './db.js';
import { makeAuditRow } from './audit.js';
import { newId } from './store.js';
import { storeRule, validateBody, normalizeLegacyBody } from './sync/rules.js';
import { conversionChangeLocked } from './domain/qty.js';

export const BACKUP_FORMAT = 'pt-app-backup';
export const BACKUP_FORMAT_VERSION = 1;
export const SERVER_EXPORT_FORMAT = 'nomo-server-export';
export const SNAPSHOT_STORE = 'snapshots';
export const DAILY_SNAPSHOT_LIMIT = 7;
export const RISKY_SNAPSHOT_LIMIT = 5;

export function backupFileName(dateString, kind) {
  const date = String(dateString || new Date().toISOString()).slice(0, 10);
  // The name has to be recognisable outside the app: nomo-backup[-auto]-YYYY-MM-DD.json
  return kind === 'auto' ? `nomo-backup-auto-${date}.json` : `nomo-backup-${date}.json`;
}

/** Stable stringify (sorted keys) so the checksum does not depend on key order. */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry) ?? 'null').join(',')}]`;
  }
  // Mirror JSON exactly: keys holding undefined/function/symbol are dropped
  // from the written file, so they must not enter the checksum either —
  // otherwise a backup exported after editing a record (whose draft carries
  // undefined fields) could never be restored (checksum mismatch).
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined && typeof value[key] !== 'function' && typeof value[key] !== 'symbol')
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

/** FNV-1a 32-bit, twice with different offsets, as an integrity check (not a security hash). */
export function checksumOf(value) {
  const text = stableStringify(value);
  const hash = (seed) => {
    let state = seed;
    for (let index = 0; index < text.length; index += 1) {
      state ^= text.charCodeAt(index);
      state = Math.imul(state, 0x01000193) >>> 0;
    }
    return state.toString(16).padStart(8, '0');
  };
  return `${hash(0x811c9dc5)}${hash(0x9e3779b9)}`;
}

export function countRecords(data) {
  const counts = {};
  for (const storeName of SYNCED_STORES) {
    counts[storeName] = Array.isArray(data[storeName]) ? data[storeName].length : 0;
  }
  return counts;
}

export function totalRecords(counts) {
  return Object.values(counts || {}).reduce((sum, value) => sum + Number(value || 0), 0);
}

/**
 * The stores that hold the owner's actual book. Settings, audit rows and recurring
 * templates are not a book on their own, so a snapshot holding only those is empty.
 */
export const BUSINESS_STORES = ['parties', 'items', 'documents', 'payments', 'accounts', 'transfers', 'expenses'];

export function businessRecordCount(counts) {
  return BUSINESS_STORES.reduce((sum, storeName) => sum + Number((counts || {})[storeName] || 0), 0);
}

/**
 * A fresh book is not empty in the literal sense: the app seeds two default accounts
 * (cash and bank) on first run. Counting those would still make an untouched book look
 * like data, so «has a book» means one of the stores the owner actually fills.
 */
export const BOOK_STORES = ['parties', 'items', 'documents', 'payments', 'transfers', 'expenses'];

export function hasBookData(counts) {
  return BOOK_STORES.some((storeName) => Number((counts || {})[storeName] || 0) > 0);
}

/**
 * A backup never carries a secret or sync metadata: no token, no PIN hash, no base seq.
 * `meta`, `outbox` and `recordSync` are local-only stores and are not in SYNCED_STORES at
 * all; this also strips the fields a rule marks as never-synced (settings.quickUnlock).
 */
/** The settings rows: one per workspace, so their identity is the id, never the stamp. */
const SETTINGS_SINGLETONS = ['public', 'private'];

export function sanitizeForBackup(data) {
  const out = {};
  for (const storeName of SYNCED_STORES) {
    const rule = storeRule(storeName);
    const rows = Array.isArray(data[storeName]) ? data[storeName] : [];
    // A backup is his own file: only true secrets are kept out of it. A field that is merely
    // device-local (the id -> name map) stays in, so restoring brings the names back.
    const strip = rule ? (rule.neverBackup || rule.neverSync || []) : [];
    out[storeName] = storeName === 'documents' ? rows.map((row) => ({ ...row, lines: Array.isArray(row.lines) ? row.lines.map((line, index) => ({ ...line, index })) : row.lines })) : strip.length
      ? rows.map((row) => {
        const copy = { ...row };
        for (const key of strip) delete copy[key];
        return copy;
      })
      : rows;
  }
  return out;
}

export function buildBackupFile({ data, createdAt, schemaVersion }) {
  const payload = sanitizeForBackup(data || {});
  return {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    app: 'ptApp',
    createdAt: createdAt || new Date().toISOString(),
    schemaVersion: schemaVersion || SCHEMA_VERSION,
    counts: countRecords(payload),
    checksum: checksumOf(payload),
    data: payload,
  };
}


/**
 * A server export (`GET /admin/export`, format `nomo-server-export`) is a
 * flat record list, not a backup file. Convert it to the exact backup shape
 * the importer already validates, so the recovery runbook's «download the
 * server copy, then import it» actually works in the app. Anything malformed
 * (unknown store, duplicate id, body/id mismatch, counts that disagree) is
 * refused as an invalid file instead of being half-converted. The bodies are
 * the server's current shapes; legacy shapes are healed by the same
 * normalisation every import goes through.
 */
export function normalizeBackupFile(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || parsed.format !== SERVER_EXPORT_FORMAT) return parsed;
  const invalid = { format: BACKUP_FORMAT, formatVersion: BACKUP_FORMAT_VERSION,
    schemaVersion: SCHEMA_VERSION, createdAt: parsed.createdAt || null,
    counts: {}, checksum: '', data: null, serverExportInvalid: true };
  if (parsed.formatVersion !== 1 || !Array.isArray(parsed.records)) return invalid;
  const data = {};
  for (const storeName of SYNCED_STORES) data[storeName] = [];
  const seen = new Set();
  for (const record of parsed.records) {
    if (!record || typeof record !== 'object' || Array.isArray(record)
      || !SYNCED_STORES.includes(record.store)
      || typeof record.id !== 'string' || !record.id
      || !record.body || typeof record.body !== 'object' || Array.isArray(record.body)
      || record.body.id !== record.id) return invalid;
    const key = `${record.store}\u0000${record.id}`;
    if (seen.has(key)) return invalid;
    seen.add(key);
    data[record.store].push(record.body);
  }
  if (parsed.counts !== undefined) {
    if (!parsed.counts || typeof parsed.counts !== 'object' || Array.isArray(parsed.counts)) return invalid;
    for (const [storeName, count] of Object.entries(parsed.counts)) {
      if (!SYNCED_STORES.includes(storeName) || Number(count) !== data[storeName].length) return invalid;
    }
  }
  const payload = sanitizeForBackup(data);
  return {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    app: 'ptApp',
    createdAt: parsed.createdAt || null,
    schemaVersion: SCHEMA_VERSION,
    counts: countRecords(payload),
    checksum: checksumOf(payload),
    data: payload,
    serverExport: true,
    workspaceId: parsed.workspaceId || null,
  };
}

/**
 * Whether boot may silently revive a local snapshot into an empty book.
 * Only an UNLINKED device may: on a linked device whose first pull failed or
 * is incomplete, the snapshot is an older (possibly wiped) book, and reviving
 * it would queue it into the workspace and merge two books silently. There
 * the snapshot stays in the backup centre for an explicit manual decision
 * and the workspace book arrives by pull, never by resurrection.
 */
export function silentRecoveryDecision({ linked, empty, pending, hasSnapshot } = {}) {
  if (!empty || pending > 0 || !hasSnapshot) return 'none';
  return linked ? 'blocked-linked' : 'recover';
}

export function validateBackupFile(parsed) {
  parsed = normalizeBackupFile(parsed);
  const errors = [];
  if (parsed && parsed.serverExportInvalid) errors.push('backup.invalidFile');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, errors: ['backup.invalidFile'], counts: {} };
  }
  if (parsed.format !== BACKUP_FORMAT) errors.push('backup.wrongFormat');
  // Version stamps must be real integers in range: 'x' or a missing schema
  // used to slip past Number(...) comparisons and skip migration silently.
  if (!Number.isInteger(parsed.formatVersion)
    || parsed.formatVersion < 1 || parsed.formatVersion > BACKUP_FORMAT_VERSION) {
    errors.push('backup.newerSchema');
  }
  if (!Number.isInteger(parsed.schemaVersion)
    || parsed.schemaVersion < 1 || parsed.schemaVersion > SCHEMA_VERSION) {
    errors.push('backup.newerSchema');
  }
  const dataOk = parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data);
  if (!dataOk) errors.push('backup.missingData');
  // The checksum is mandatory: without it any hand-made file would pass. It is
  // an integrity check, not a signature — the row validation below is what
  // stops a crafted file with a correctly computed checksum.
  if (dataOk && (!parsed.checksum || checksumOf(parsed.data) !== parsed.checksum)) {
    errors.push('backup.checksumMismatch');
  }
  if (dataOk) {
    // Every synced store must be present as an array. A missing table used to
    // pass and then be CLEARED by a replace import — a truncated file wiped
    // whole tables. Old legitimate backups carry every store (buildBackupFile
    // always writes them all), so requiring them breaks nothing real.
    for (const storeName of SYNCED_STORES) {
      if (!Array.isArray(parsed.data[storeName])) {
        errors.push('backup.invalidFile');
        break;
      }
    }
    if (!errors.includes('backup.invalidFile')) {
      // Row structure, validated with the same rules the server applies —
      // after migrating an older snapshot and healing legacy shapes, so an
      // old legitimate backup still restores while corrupt rows (negative
      // paidNow, junk lines, duplicate ids) are refused before anything is
      // cleared.
      const migrated = Number.isInteger(parsed.schemaVersion) && parsed.schemaVersion < SCHEMA_VERSION
        ? migrateSnapshot(parsed.data, parsed.schemaVersion)
        : parsed.data;
      outer: for (const storeName of SYNCED_STORES) {
        const seen = new Set();
        for (const row of migrated[storeName] || []) {
          if (!row || typeof row !== 'object' || Array.isArray(row)
            || typeof row.id !== 'string' || !row.id || seen.has(row.id)) {
            errors.push('backup.invalidFile');
            break outer;
          }
          seen.add(row.id);
          if (storeName === 'settings' && !SETTINGS_SINGLETONS.includes(row.id)) {
            errors.push('backup.invalidFile');
            break outer;
          }
          const localOnly = (storeRule(storeName) || {}).neverSync || [];
          const stripped = { ...row };
          for (const key of localOnly) delete stripped[key];
          const healed = normalizeLegacyBody(storeName, stripped);
          if (!validateBody(storeName, healed).ok) {
            errors.push('backup.invalidFile');
            break outer;
          }
        }
      }
    }
    if (parsed.counts !== undefined) {
      const actual = countRecords(parsed.data);
      const countsOk = parsed.counts && typeof parsed.counts === 'object'
        && SYNCED_STORES.every((storeName) => Number(parsed.counts[storeName] || 0) === actual[storeName]);
      if (!countsOk) errors.push('backup.invalidFile');
    }
  }
  const counts = countRecords(parsed.data || {});
  return {
    ok: errors.length === 0, errors, counts,
    serverExport: Boolean(parsed.serverExport),
    workspaceId: parsed.workspaceId || null,
  };
}

/** Refuses to replace non-empty stores with an empty payload. */
export function assertSafeReplace(currentCounts, incomingCounts) {
  const current = totalRecords(currentCounts);
  const incoming = totalRecords(incomingCounts);
  if (current > 0 && incoming === 0) {
    throw new Error('backup.emptyWriteBlocked');
  }
  return true;
}

export function openBackupDatabase(factory) {
  const idb = factory || globalThis.indexedDB;
  if (!idb) return Promise.reject(new Error('IndexedDB is not available in this browser'));
  return new Promise((resolve, reject) => {
    const request = idb.open(BACKUP_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(SNAPSHOT_STORE)) {
        database.createObjectStore(SNAPSHOT_STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      // Same lifecycle rule as the main database: step aside on upgrade and
      // let the next request reopen instead of dying on a closing connection.
      database.onversionchange = () => { try { database.close(); } catch { /* closing */ } };
      resolve(database);
    };
    request.onerror = () => reject(request.error || new Error('Could not open the backup database'));
  });
}

function backupRequestOnce(database, mode, fn) {
  return new Promise((resolve, reject) => {
    let transaction;
    try {
      transaction = database.transaction(SNAPSHOT_STORE, mode);
    } catch (error) {
      reject(error);
      return;
    }
    let result;
    const store = transaction.objectStore(SNAPSHOT_STORE);
    result = fn(store);
    transaction.oncomplete = () => resolve(result && result.result !== undefined ? result.result : result);
    transaction.onerror = () => reject(transaction.error || new Error('Backup transaction failed'));
    transaction.onabort = () => reject(transaction.error || new Error('Backup transaction aborted'));
  });
}

// Callers hold the connection they opened at boot; when the browser
// closes it underneath them, every later call arrives with the same dead
// handle. Remember the one fresh connection opened for that handle and
// reuse it, instead of leaking a new IndexedDB connection per call for
// the rest of the session.
const reopenedBackupConnections = new WeakMap();

async function backupRequest(database, mode, fn) {
  const live = reopenedBackupConnections.get(database) || database;
  try {
    return await backupRequestOnce(live, mode, fn);
  } catch (error) {
    if (!isConnectionClosingError(error)) throw error;
    // The snapshot connection was closed underneath us (browser/SW update):
    // reopen it once and retry — a closing connection committed nothing.
    const fresh = await openBackupDatabase();
    reopenedBackupConnections.set(database, fresh);
    reopenedBackupConnections.set(live, fresh);
    try { live.close(); } catch { /* already closing */ }
    return backupRequestOnce(fresh, mode, fn);
  }
}

/**
 * The calendar day an instant falls on, in the device's own timezone — the same frame
 * `today()` (js/ui/format.js) uses for the file name. Stamps are stored in UTC, so comparing
 * their first ten characters with a local day key is wrong for the hours around midnight:
 * at 00:30 in Cairo a backup stamped 22:30Z still reads as yesterday and the guard fires again
 * on every open. `offsetMinutes` exists so a test can pin a timezone.
 */
export function localDayOf(value, offsetMinutes) {
  if (!value) return '';
  const time = new Date(value);
  if (Number.isNaN(time.getTime())) return String(value).slice(0, 10);
  const offset = Number.isFinite(offsetMinutes) ? offsetMinutes : time.getTimezoneOffset();
  return new Date(time.getTime() - offset * 60000).toISOString().slice(0, 10);
}

/** The day a stored snapshot belongs to, local: the day it recorded, else derived from `at`. */
export function snapshotDay(snapshot) {
  if (!snapshot) return '';
  if (snapshot.day) return String(snapshot.day);
  return localDayOf(snapshot.at);
}

export async function saveSnapshot(database, { kind, data, at, schemaVersion, note }) {
  const stamp = at || new Date().toISOString();
  const id = `${kind}-${stamp}-${newId().slice(0, 8)}`;
  const record = {
    id,
    kind,
    at: stamp,
    // the local day this snapshot belongs to, so «once per day» never depends on reading a UTC
    // stamp back as if it were local
    day: localDayOf(stamp),
    schemaVersion: schemaVersion || SCHEMA_VERSION,
    note: note || '',
    counts: countRecords(data),
    data,
  };
  await backupRequest(database, 'readwrite', (store) => store.put(record));
  await pruneSnapshots(database);
  return record;
}

export async function listSnapshots(database) {
  const rows = await backupRequest(database, 'readonly', (store) => store.getAll());
  return (rows || []).sort((a, b) => (a.at < b.at ? 1 : -1)).map((row) => ({ ...row, data: undefined }));
}

export async function getSnapshot(database, id) {
  return backupRequest(database, 'readonly', (store) => store.get(id));
}

export async function pruneSnapshots(database) {
  const rows = await backupRequest(database, 'readonly', (store) => store.getAll());
  const daily = (rows || []).filter((row) => row.kind === 'daily').sort((a, b) => (a.at < b.at ? 1 : -1));
  const risky = (rows || [])
    .filter((row) => row.kind !== 'daily')
    .sort((a, b) => (a.at < b.at ? 1 : -1));
  const drop = [...daily.slice(DAILY_SNAPSHOT_LIMIT), ...risky.slice(RISKY_SNAPSHOT_LIMIT)];
  for (const row of drop) {
    await backupRequest(database, 'readwrite', (store) => store.delete(row.id));
  }
  return drop.map((row) => row.id);
}

/** Latest snapshot that still holds data, used for silent auto-recovery. */
export async function latestUsableSnapshot(database) {
  const rows = await backupRequest(database, 'readonly', (store) => store.getAll());
  const usable = (rows || [])
    .filter((row) => hasBookData(row.counts || countRecords(row.data || {})))
    .sort((a, b) => (a.at < b.at ? 1 : -1));
  return usable[0] || null;
}

/**
 * Replaces every synced store with the backup payload.
 * A pre-import snapshot is taken first; imported records get fresh revisions so they
 * sync like any edit and never bypass the outbox.
 */
export async function importBackup({ dbAccess, store, backupDatabase, parsed, userId, deviceId, clock, mergeOnly = false, requireSnapshot = false, rollbackSnapshot = false, expectedWorkspaceId = null, allowForeignWorkspace = false }) {
  // The dedicated pre-merge rollback: only meaningful as a merge on a linked
  // device. A plain merge restore can never roll a merge back (the merged
  // rows carry a newer stamp and merge never deletes), so restoring the
  // pre-import snapshot through this path force-applies its rows and
  // tombstones what appeared after it — as normal queued edits that sync.
  parsed = normalizeBackupFile(parsed);
  const rollback = Boolean(mergeOnly && rollbackSnapshot);
  // An import writes the whole book, so it is refused while the licence is read-only.
  if (store && typeof store.assertWritable === 'function') {
    try {
      await store.assertWritable();
    } catch (error) {
      return { ok: false, errors: ['validation.licenseReadOnly'], counts: {} };
    }
  }
  const validation = validateBackupFile(parsed);
  if (!validation.ok) return { ok: false, errors: validation.errors, counts: validation.counts };
  // A server export names its workspace. Merging a foreign workspace's
  // export into this linked book would mix two books and upload the
  // foreign rows here, so it is refused before snapshot or write unless
  // the caller explicitly confirmed that exact consequence. Replace on
  // an unlinked device stays allowed (recovery seeding). Ordinary
  // backups carry no workspaceId and cannot be checked this way.
  if (mergeOnly && validation.serverExport && expectedWorkspaceId
    && validation.workspaceId !== expectedWorkspaceId && !allowForeignWorkspace) {
    return { ok: false, errors: ['backup.foreignWorkspaceRefused'], counts: validation.counts };
  }
  const currentCounts = await store.counts();
  if (!mergeOnly) assertSafeReplace(currentCounts, validation.counts);
  const current = await dbAccess.readSnapshot(SYNCED_STORES);
  // A merge over a live book is protected, never silent: the caller (the
  // backup centre on a linked device) requires the pre-import snapshot, and
  // without it nothing is written at all.
  if (rollback && !backupDatabase) {
    // A rollback without its own fresh pre-rollback snapshot would itself
    // be irreversible: refuse before anything is written.
    return { ok: false, errors: ['backup.mergeSnapshotRequired'], counts: {} };
  }
  if (mergeOnly && requireSnapshot && !backupDatabase) {
    return { ok: false, errors: ['backup.mergeSnapshotRequired'], counts: {} };
  }
  if (backupDatabase) {
    try {
      await saveSnapshot(backupDatabase, {
        kind: 'pre-import',
        data: current,
        note: 'before import',
      });
    } catch (error) {
      if (mergeOnly && requireSnapshot) {
        return { ok: false, errors: ['backup.mergeSnapshotRequired'], counts: {} };
      }
      throw error;
    }
  }
  const now = clock ? clock() : new Date().toISOString();
  // An older backup is migrated to the current schema before anything is written.
  if (parsed.schemaVersion && Number(parsed.schemaVersion) < SCHEMA_VERSION) {
    parsed = { ...parsed, data: migrateSnapshot(parsed.data, Number(parsed.schemaVersion)) };
  }
  const counts = {};
  const skippedCounts = {};
  const protectedItems = [];
  const protectedParties = [];
  const protectedOpeningBalances = [];
  // Items whose conversion is locked by movements already on this device: a
  // merge may complete a missing datum on them, never rewrite a recorded
  // one — the incoming row is held back and reported, not applied silently.
  const itemsWithMovements = new Set();
  for (const document of current.documents || []) {
    for (const line of document.lines || []) if (line && line.itemId) itemsWithMovements.add(line.itemId);
  }
  // The party division lock, judged on the book as the merge will leave it:
  // a merge (or a pre-import rollback) must not move a party that still has
  // movements, exactly as the editor, the local store and the server refuse
  // it — the incoming party row is held back and reported instead of
  // stranding its documents, vouchers and opening balances in the old
  // division. Movements the merge itself deletes (a newer tombstone in the
  // file, or a rollback tombstoning what the snapshot never held) release
  // the lock, and a brand-new movement the file books in the target
  // division does not lock a move into that division; a movement that was
  // already live on this device locks it whatever division it sits in.
  const finalMovements = [];
  if (mergeOnly) {
    const movementStores = ['documents', 'payments', 'openingBalances'];
    const finalByKey = new Map();
    for (const storeName of movementStores) {
      const existing = new Map((current[storeName] || [])
        .map((row) => [row.id, normalizeLegacyBody(storeName, row)]));
      for (const row of existing.values()) {
        if (!row.deletedAt && row.partyId) {
          finalByKey.set(`${storeName}\u0000${row.id}`, { partyId: row.partyId, division: row.division, preExisting: true });
        }
      }
      const incoming = (sanitizeForBackup(parsed.data)[storeName] || [])
        .map((row) => normalizeLegacyBody(storeName, row));
      const incomingIds = new Set(incoming.map((row) => row.id));
      for (const row of incoming) {
        const previous = existing.get(row.id);
        const applies = rollback || !previous
          || String(row.updatedAt || '') > String(previous.updatedAt || '');
        if (!applies) continue;
        const key = `${storeName}\u0000${row.id}`;
        if (row.deletedAt || !row.partyId) finalByKey.delete(key);
        else {
          finalByKey.set(key, {
            partyId: row.partyId,
            division: row.division,
            preExisting: Boolean(previous && !previous.deletedAt),
          });
        }
      }
      if (rollback) {
        for (const key of [...finalByKey.keys()]) {
          const [keyStore, keyId] = key.split('\u0000');
          if (keyStore === storeName && !incomingIds.has(keyId)) finalByKey.delete(key);
        }
      }
    }
    finalMovements.push(...finalByKey.values());
  }
  const partyMoveLocked = (row) => finalMovements.some((movement) => movement.partyId === row.id
    && (movement.preExisting
      || (movement.division !== row.division && movement.division !== 'shared')));
  const partyDivisionProtected = (storeName, previous, row) => mergeOnly
    && storeName === 'parties' && previous && !row.deletedAt
    && row.division && previous.division && row.division !== previous.division
    && partyMoveLocked(row);
  // One live opening balance per party+role — the same rule the editor,
  // the local store and the server enforce, judged on the book as this
  // import will leave it. A merge/restore/server-export file carrying a
  // second live row under a different id used to land beside the first
  // and double the balance silently (the server only refused it later,
  // on push). The duplicate is held back and reported instead: the row
  // already on this device wins a merge, the earliest-created row wins
  // inside a file that itself carries two, and a same-id edit — or a
  // historical duplicate already live here — is never held. An applying
  // tombstone for the old row (or a rollback tombstoning it for being
  // absent from the snapshot) frees the key for its replacement.
  const heldOpeningIds = new Set();
  {
    const incomingOpenings = (sanitizeForBackup(parsed.data).openingBalances || [])
      .map((row) => normalizeLegacyBody('openingBalances', row));
    const existingOpenings = new Map((current.openingBalances || [])
      .map((row) => [row.id, normalizeLegacyBody('openingBalances', row)]));
    const openingApplies = (row) => {
      if (rollback) return true;
      const previous = existingOpenings.get(row.id);
      if (!mergeOnly || !previous) return true;
      return String(row.updatedAt || '') > String(previous.updatedAt || '');
    };
    const incomingById = new Map(incomingOpenings.map((row) => [row.id, row]));
    const occupants = new Map();
    const occupy = (row) => {
      const key = `${row.partyId}\u0000${row.role}`;
      if (!occupants.has(key)) occupants.set(key, new Set());
      occupants.get(key).add(row.id);
    };
    if (mergeOnly) {
      for (const previous of existingOpenings.values()) {
        if (previous.deletedAt) continue;
        if (rollback && !incomingById.has(previous.id)) continue;
        const incoming = incomingById.get(previous.id);
        if (incoming && openingApplies(incoming)) continue;
        occupy(previous);
      }
    }
    const alreadyLive = (row) => {
      const previous = existingOpenings.get(row.id);
      return Boolean(mergeOnly && previous && !previous.deletedAt
        && previous.partyId === row.partyId && previous.role === row.role);
    };
    const candidates = incomingOpenings
      .filter((row) => !row.deletedAt && openingApplies(row))
      .sort((a, b) => (alreadyLive(b) - alreadyLive(a))
        || String(a.createdAt || a.updatedAt || '').localeCompare(String(b.createdAt || b.updatedAt || ''))
        || String(a.id).localeCompare(String(b.id)));
    for (const row of candidates) {
      const key = `${row.partyId}\u0000${row.role}`;
      const held = occupants.get(key);
      if (alreadyLive(row) || !held || held.size === 0 || held.has(row.id)) {
        occupy(row);
      } else {
        heldOpeningIds.add(row.id);
      }
    }
  }
  const changed = [];
  const prepared = new Map();
  const tombstonedCounts = {};
  const revivedCounts = {};
  for (const storeName of SYNCED_STORES) {
    // Rows land HEALED: the same legacy normalisation sync applies, so an
    // imported old book reads identically on this device, after sync, and
    // on a device that never syncs. Comparisons use healed stamps on both
    // sides, so a date-only stamp never outranks a real timestamp.
    const incoming = (sanitizeForBackup(parsed.data)[storeName] || [])
      .map((row) => normalizeLegacyBody(storeName, row));
    const existing = new Map((current[storeName] || [])
      .map((row) => [row.id, normalizeLegacyBody(storeName, row)]));
    // The audit trail is append-only: a rollback never force-applies or
    // tombstones it. Settings singletons force-apply but are never
    // tombstoned for being absent from the snapshot.
    const forceStore = rollback && storeName !== 'auditLog';
    const records = incoming.filter((row) => {
      const previous = existing.get(row.id);
      if (storeName === 'openingBalances' && heldOpeningIds.has(row.id)) {
        protectedOpeningBalances.push(row.id);
        return false;
      }
      if (forceStore) {
        if (storeName === 'items' && previous
          && itemsWithMovements.has(row.id) && conversionChangeLocked(previous, row)) {
          protectedItems.push(row.id);
          return false;
        }
        if (partyDivisionProtected(storeName, previous, row)) {
          protectedParties.push(row.id);
          return false;
        }
        return true;
      }
      // A merge restore must not resurrect a record deleted after this backup
      // was taken: the incoming copy predates the deletion, so the tombstone
      // stands and nothing is queued. A copy stamped after the deletion is a
      // deliberate later restore and still lands.
      if (mergeOnly && previous && String(row.updatedAt || '') <= String(previous.updatedAt || '')) return false;
      if (mergeOnly && previous && previous.deletedAt && !row.deletedAt
        && String(row.updatedAt || '') <= String(previous.deletedAt)) return false;
      if (mergeOnly && storeName === 'items' && previous
        && itemsWithMovements.has(row.id) && conversionChangeLocked(previous, row)) {
        protectedItems.push(row.id);
        return false;
      }
      if (partyDivisionProtected(storeName, previous, row)) {
        protectedParties.push(row.id);
        return false;
      }
      return true;
    }).map((row) => {
      const previous = existing.get(row.id);
      // A settings row is one per workspace, so its identity is the id and not the stamp:
      // restoring over a row that already exists keeps the identity it had. Importing the
      // file's own createdAt/createdBy there would be refused as an immutable-field change
      // on every later push. Every other store imports exactly as before.
      const keepsIdentity = storeName === 'settings' && SETTINGS_SINGLETONS.indexOf(row.id) !== -1 && Boolean(previous);
      return {
        ...row,
        createdAt: keepsIdentity ? previous.createdAt : (row.createdAt || previous && previous.createdAt || now),
        createdBy: keepsIdentity ? previous.createdBy : (row.createdBy || previous && previous.createdBy || userId),
        // The row keeps its OWN stamp, author and device: stamping every
        // merged/rolled-back row «now» made an old backup outrank a newer
        // edit from another device on push (last-writer-wins by updatedAt).
        // With the original stamp, a sequential push still applies, and a
        // genuinely newer server edit wins as a visible conflict instead of
        // being silently overwritten by the restore. The import itself is
        // recorded by the audit row below, not by rewriting every stamp.
        updatedAt: row.updatedAt || now,
        updatedBy: row.updatedBy || userId,
        deviceId: row.deviceId || deviceId,
        deletedAt: row.deletedAt || null,
        rev: Math.max(Number(row.rev) || 1, previous ? (Number(previous.rev) || 1) + 1 : 0),
      };
    });
    let tombstoned = 0;
    if (forceStore && storeName !== 'settings') {
      const incomingIds = new Set(incoming.map((row) => row.id));
      for (const previous of existing.values()) {
        if (incomingIds.has(previous.id) || previous.deletedAt) continue;
        // What the merge (or anything after the snapshot) added is
        // tombstoned as a normal queued delete, never hard-deleted and
        // never silently kept: the rollback is visible and syncs.
        records.push({
          ...previous,
          // Same rule as the merged rows: the tombstone keeps the record's
          // own updatedAt (deletedAt carries the rollback moment), so a
          // newer edit of this record on another device is protected by
          // the conflict rule instead of being deleted by an old snapshot.
          deletedAt: now,
          rev: (previous.rev || 1) + 1,
        });
        tombstoned += 1;
      }
    }
    tombstonedCounts[storeName] = tombstoned;
    counts[storeName] = records.length;
    skippedCounts[storeName] = incoming.length - (records.length - tombstoned);
    prepared.set(storeName, records);
    let revived = 0;
    for (const record of records) {
      // A record this import brings back over a local tombstone — above all
      // the pre-import rollback reviving what was deleted after the
      // snapshot — is a deliberate resurrection. It must queue with the
      // `restore` flag, or the server's tombstone wins on push
      // (conflict-lost) and the revival silently reverts on every device
      // while the rollback toast already claimed it applied.
      const previous = existing.get(record.id);
      const isRevival = Boolean(previous && previous.deletedAt && !record.deletedAt);
      if (isRevival) revived += 1;
      changed.push({ store: storeName, record, revived: isRevival });
    }
    revivedCounts[storeName] = revived;
  }
  // A queued row this import replaces may carry Worker instructions the
  // import did not revoke (restore / stockTimelineOverride / the P0-03
  // chequeViaBody undo step): carry them over, exactly as putOutbox does,
  // or the imported final body is judged without its legal sequence.
  const queuedByKey = new Map((await dbAccess.getAll('outbox').catch(() => []))
    .map((row) => [row.id, row]));
  const outboxRows = changed.map(({ store: storeName, record, revived }) => {
    const row = store.outboxRow(storeName, record, record.deletedAt ? 'delete' : 'put');
    const queued = queuedByKey.get(row.id);
    const next = { ...row };
    if (revived || (queued && queued.restore === true && row.op === 'put')) next.restore = true;
    if (queued && queued.stockTimelineOverride === true) next.stockTimelineOverride = true;
    if (queued && queued.chequeViaBody && queued.chequeViaBody.cheque) {
      next.chequeViaBody = queued.chequeViaBody;
    }
    return next;
  });
  const auditRow = makeAuditRow({
    id: newId(),
    at: now,
    userId,
    deviceId,
    action: 'import',
    entity: 'backup',
    entityId: parsed.createdAt || now,
    division: null,
    summary: `import ${Object.entries(counts).map(([key, value]) => `${key}:${value}`).join(' ')}`
      + (mergeOnly ? ` skipped:${totalRecords(skippedCounts)} protected:${protectedItems.length + protectedParties.length + protectedOpeningBalances.length} revived:${totalRecords(revivedCounts)}` : '')
      + (!mergeOnly && protectedOpeningBalances.length ? ` protected:${protectedOpeningBalances.length}` : '')
      + (rollback ? ` rollback tombstoned:${totalRecords(tombstonedCounts)} revived:${totalRecords(revivedCounts)}` : ''),
  });
  // Seed the document counters past every imported number, so a restored book
  // never reissues a number it already contains.
  const seqMax = new Map();
  for (const document of parsed.data.documents || []) {
    const match = /-([A-Z]{1,3})-([A-Z0-9]+)-(\d+)$/.exec(String(document.number || ''));
    if (!match || !document.division || !document.type) continue;
    const key = `seq:${document.division}:${document.type}`;
    seqMax.set(key, Math.max(seqMax.get(key) || 0, Number(match[3])));
  }
  // Everything is validated and prepared before the first clear, and the whole
  // replace lands in ONE transaction: a refused file, a dying connection or
  // any mid-write failure aborts it entire — never a half-replaced book.
  // A linked device merges: it never deletes what it already has, and it never
  // drops queued changes. An unlinked device replaces, which is the only place
  // a replace is allowed (the server is the other copy then, not this file).
  await dbAccess.tx([...SYNCED_STORES, 'outbox', 'meta'], 'readwrite', async (tx) => {
    for (const storeName of SYNCED_STORES) {
      const records = prepared.get(storeName) || [];
      if (!mergeOnly) await tx.clear(storeName);
      if (records.length) tx.putMany(storeName, records);
    }
    if (!mergeOnly) await tx.clear('outbox');
    if (outboxRows.length) tx.putMany('outbox', outboxRows);
    await tx.put('auditLog', auditRow);
    await tx.put('outbox', store.outboxRow('auditLog', auditRow, 'put'));
    for (const [key, value] of seqMax) {
      const existing = await tx.get('meta', key).catch(() => null);
      if (!existing || Number(existing.value || 0) < value) {
        await tx.put('meta', { key, value });
      }
    }
  });
  store.invalidate();
  // Announce the write like every other business write: without pt:saved
  // the sync engine never queued a push and the status badge kept saying
  // «متزامن» over records that had not reached the server.
  if (store && typeof store.notifySaved === 'function') store.notifySaved();
  // Derived stores are a cache rebuilt from the source stores; if that rebuild
  // hiccups the import itself has already committed and must not read as failed.
  try {
    await store.refreshDerivedStores();
  } catch { /* rebuilt on next load */ }
  // A merge reports exactly what landed and what was held back (newer on
  // this device, or conversion-protected), so the caller can say so instead
  // of a silent «تم الاستيراد» over a partly-skipped file.
  return {
    ok: true,
    counts,
    mergeOnly,
    rollbackSnapshot: rollback,
    tombstonedCounts,
    tombstonedTotal: totalRecords(tombstonedCounts),
    revivedCounts,
    revivedTotal: totalRecords(revivedCounts),
    appliedTotal: totalRecords(counts),
    skippedCounts,
    skippedTotal: totalRecords(skippedCounts),
    protectedItems,
    protectedParties,
    protectedOpeningBalances,
    protectedTotal: protectedItems.length + protectedParties.length + protectedOpeningBalances.length,
  };
}

export function downloadText(filename, text) {
  if (typeof document === 'undefined') throw new Error('download is only available in the browser');
  const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export async function storageStatus() {
  if (typeof navigator === 'undefined' || !navigator.storage) {
    return { supported: false, persisted: false, usage: null, quota: null };
  }
  const persisted = typeof navigator.storage.persisted === 'function' ? await navigator.storage.persisted() : false;
  let usage = null;
  let quota = null;
  if (typeof navigator.storage.estimate === 'function') {
    const estimate = await navigator.storage.estimate();
    usage = estimate.usage || 0;
    quota = estimate.quota || 0;
  }
  return { supported: true, persisted, usage, quota };
}

export async function requestPersistentStorage() {
  if (typeof navigator === 'undefined' || !navigator.storage || typeof navigator.storage.persist !== 'function') {
    return false;
  }
  try {
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

export function shouldRunAutoBackup(lastBackupAt, today, offsetMinutes) {
  const last = lastBackupAt ? localDayOf(lastBackupAt, offsetMinutes) : null;
  return last !== String(today).slice(0, 10);
}
