// Backup, snapshots and restore. Source stores only: derived data is rebuilt after import.

import { BACKUP_DB_NAME, SCHEMA_VERSION, SYNCED_STORES } from './db.js';
import { makeAuditRow } from './audit.js';
import { newId } from './store.js';

export const BACKUP_FORMAT = 'pt-app-backup';
export const BACKUP_FORMAT_VERSION = 1;
export const SNAPSHOT_STORE = 'snapshots';
export const DAILY_SNAPSHOT_LIMIT = 7;
export const RISKY_SNAPSHOT_LIMIT = 5;

export function backupFileName(dateString, kind) {
  const date = String(dateString || new Date().toISOString()).slice(0, 10);
  return kind === 'auto' ? `backup-auto-${date}.json` : `backup-${date}.json`;
}

/** Stable stringify (sorted keys) so the checksum does not depend on key order. */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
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

export function buildBackupFile({ data, createdAt, schemaVersion }) {
  const payload = {};
  for (const storeName of SYNCED_STORES) payload[storeName] = data[storeName] || [];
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
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, errors: ['backup.invalidFile'], counts: {} };
  }
  if (parsed.format !== BACKUP_FORMAT) errors.push('backup.wrongFormat');
  if (!parsed.data || typeof parsed.data !== 'object') errors.push('backup.missingData');
  if (parsed.schemaVersion && Number(parsed.schemaVersion) > SCHEMA_VERSION) errors.push('backup.newerSchema');
  if (parsed.data && parsed.checksum && checksumOf(parsed.data) !== parsed.checksum) errors.push('backup.checksumMismatch');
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
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open the backup database'));
  });
}

function backupRequest(database, mode, fn) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(SNAPSHOT_STORE, mode);
    let result;
    const store = transaction.objectStore(SNAPSHOT_STORE);
    result = fn(store);
    transaction.oncomplete = () => resolve(result && result.result !== undefined ? result.result : result);
    transaction.onerror = () => reject(transaction.error || new Error('Backup transaction failed'));
    transaction.onabort = () => reject(transaction.error || new Error('Backup transaction aborted'));
  });
}

export async function saveSnapshot(database, { kind, data, at, schemaVersion, note }) {
  const id = `${kind}-${at || new Date().toISOString()}-${newId().slice(0, 8)}`;
  const record = {
    id,
    kind,
    at: at || new Date().toISOString(),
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
    .filter((row) => totalRecords(row.counts || countRecords(row.data || {})) > 0)
    .sort((a, b) => (a.at < b.at ? 1 : -1));
  return usable[0] || null;
}

/**
 * Replaces every synced store with the backup payload.
 * A pre-import snapshot is taken first; imported records get fresh revisions so they
 * sync like any edit and never bypass the outbox.
 */
export async function importBackup({ dbAccess, store, backupDatabase, parsed, userId, deviceId, clock }) {
  const validation = validateBackupFile(parsed);
  if (!validation.ok) return { ok: false, errors: validation.errors, counts: validation.counts };
  const currentCounts = await store.counts();
  assertSafeReplace(currentCounts, validation.counts);
  const current = await dbAccess.readSnapshot(SYNCED_STORES);
  if (backupDatabase) {
    await saveSnapshot(backupDatabase, {
      kind: 'pre-import',
      data: current,
      note: 'before import',
    });
  }
  const now = clock ? clock() : new Date().toISOString();
  const counts = {};
  for (const storeName of SYNCED_STORES) {
    const incoming = parsed.data[storeName] || [];
    const existing = new Map((current[storeName] || []).map((row) => [row.id, row]));
    const records = incoming.map((row) => {
      const previous = existing.get(row.id);
      return {
        ...row,
        createdAt: row.createdAt || previous && previous.createdAt || now,
        createdBy: row.createdBy || previous && previous.createdBy || userId,
        updatedAt: now,
        updatedBy: userId,
        deviceId,
        deletedAt: row.deletedAt || null,
        rev: (previous ? previous.rev || 1 : row.rev || 1) + (previous ? 1 : 0),
      };
    });
    counts[storeName] = records.length;
    await dbAccess.clear(storeName);
    if (records.length) await dbAccess.putMany(storeName, records);
  }
  await dbAccess.clear('outbox');
  const outboxRows = [];
  for (const storeName of SYNCED_STORES) {
    const records = await dbAccess.getAll(storeName);
    for (const record of records) outboxRows.push(store.outboxRow(storeName, record, record.deletedAt ? 'delete' : 'put'));
  }
  if (outboxRows.length) await dbAccess.putMany('outbox', outboxRows);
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
  await dbAccess.put('auditLog', auditRow);
  store.invalidate();
  await store.refreshDerivedStores();
  return { ok: true, counts };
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

export function shouldRunAutoBackup(lastBackupAt, today) {
  const last = lastBackupAt ? String(lastBackupAt).slice(0, 10) : null;
  return last !== String(today).slice(0, 10);
}
