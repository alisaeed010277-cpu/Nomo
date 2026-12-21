// Backup, snapshots and restore. Source stores only: derived data is rebuilt after import.

import { BACKUP_DB_NAME, SCHEMA_VERSION, SYNCED_STORES, migrateSnapshot, isConnectionClosingError } from './db.js';
import { makeAuditRow } from './audit.js';
import { newId } from './store.js';
import { storeRule, validateBody, normalizeLegacyBody } from './sync/rules.js';

export const BACKUP_FORMAT = 'pt-app-backup';
export const BACKUP_FORMAT_VERSION = 1;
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
    out[storeName] = strip.length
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

export function validateBackupFile(parsed) {
  const errors = [];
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
  return { ok: errors.length === 0, errors, counts };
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

async function backupRequest(database, mode, fn) {
  try {
    return await backupRequestOnce(database, mode, fn);
  } catch (error) {
    if (!isConnectionClosingError(error)) throw error;
    // The snapshot connection was closed underneath us (browser/SW update):
    // reopen it once and retry — a closing connection committed nothing.
    const fresh = await openBackupDatabase();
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
export async function importBackup({ dbAccess, store, backupDatabase, parsed, userId, deviceId, clock, mergeOnly = false }) {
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
  const currentCounts = await store.counts();
  if (!mergeOnly) assertSafeReplace(currentCounts, validation.counts);
  const current = await dbAccess.readSnapshot(SYNCED_STORES);
  if (backupDatabase) {
    await saveSnapshot(backupDatabase, {
      kind: 'pre-import',
      data: current,
      note: 'before import',
    });
  }
  const now = clock ? clock() : new Date().toISOString();
  // An older backup is migrated to the current schema before anything is written.
  if (parsed.schemaVersion && Number(parsed.schemaVersion) < SCHEMA_VERSION) {
    parsed = { ...parsed, data: migrateSnapshot(parsed.data, Number(parsed.schemaVersion)) };
  }
  const counts = {};
  const changed = [];
  const prepared = new Map();
  for (const storeName of SYNCED_STORES) {
    // Rows land as written; legacy shapes heal at sync time (cleanBody and the
    // Worker normalize identically), so a restore round-trips exactly.
    const incoming = sanitizeForBackup(parsed.data)[storeName] || [];
    const existing = new Map((current[storeName] || []).map((row) => [row.id, row]));
    const records = incoming.filter((row) => {
      const previous = existing.get(row.id);
      // A merge restore must not resurrect a record deleted after this backup
      // was taken: the incoming copy predates the deletion, so the tombstone
      // stands and nothing is queued. A copy stamped after the deletion is a
      // deliberate later restore and still lands.
      if (mergeOnly && previous && previous.deletedAt && !row.deletedAt
        && String(row.updatedAt || '') <= String(previous.deletedAt)) return false;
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
        updatedAt: now,
        updatedBy: userId,
        deviceId,
        deletedAt: row.deletedAt || null,
        rev: (previous ? previous.rev || 1 : row.rev || 1) + (previous ? 1 : 0),
      };
    });
    counts[storeName] = records.length;
    prepared.set(storeName, records);
    for (const record of records) changed.push({ store: storeName, record });
  }
  const outboxRows = changed.map(({ store: storeName, record }) => store.outboxRow(storeName, record, record.deletedAt ? 'delete' : 'put'));
  const auditRow = makeAuditRow({
    id: newId(),
    at: now,
    userId,
    deviceId,
    action: 'import',
    entity: 'backup',
    entityId: parsed.createdAt || now,
    division: null,
    summary: `import ${Object.entries(counts).map(([key, value]) => `${key}:${value}`).join(' ')}`,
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
  // Derived stores are a cache rebuilt from the source stores; if that rebuild
  // hiccups the import itself has already committed and must not read as failed.
  try {
    await store.refreshDerivedStores();
  } catch { /* rebuilt on next load */ }
  return { ok: true, counts, mergeOnly };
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
