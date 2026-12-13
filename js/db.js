// IndexedDB promise wrapper + versioned idempotent migrations.
// Databases: ptApp (real), ptDemo (demo), ptBackup (snapshots).
export const SOURCE_STORES = [
  'parties', 'openingBalances', 'items', 'documents', 'payments', 'accounts',
  'transfers', 'expenses', 'recurringExpenseTemplates', 'allocationPolicies',
  'auditLog', 'settings', 'counters',
];
export const LOCAL_STORES = ['meta', 'outbox'];
export const ALL_STORES = [...SOURCE_STORES, ...LOCAL_STORES];
export const SCHEMA_VERSION = 1;

// Ordered migrations: each receives (db, tx) during onupgradeneeded and is idempotent.
export const MIGRATIONS = [
  {
    version: 1,
    up(db) {
      for (const name of ALL_STORES) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'id' });
      }
    },
  },
  // Future schema changes append here; never edit a shipped migration.
];

export function openDb(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, SCHEMA_VERSION);
    req.onupgradeneeded = (ev) => {
      const db = req.result;
      for (const m of MIGRATIONS) {
        if (m.version > ev.oldVersion && m.version <= SCHEMA_VERSION) m.up(db, req.transaction);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('db-blocked'));
  });
}

function txPromise(db, storeNames, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeNames, mode);
    let result;
    let fnDone = false;
    tx.oncomplete = () => { if (fnDone) resolve(result); };
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('tx-aborted'));
    Promise.resolve()
      .then(() => fn(tx))
      .then((v) => { result = v; fnDone = true; if (tx._finished) resolve(result); })
      .catch((e) => { try { tx.abort(); } catch (_) {} reject(e); });
    tx.addEventListener('complete', () => { tx._finished = true; });
  });
}
const reqPromise = (req) => new Promise((res, rej) => {
  req.onsuccess = () => res(req.result);
  req.onerror = () => rej(req.error);
});

export class Db {
  constructor(raw, name) { this.raw = raw; this.name = name; }
  static async open(name) { return new Db(await openDb(name), name); }
  getAll(store) {
    return txPromise(this.raw, [store], 'readonly', (tx) => reqPromise(tx.objectStore(store).getAll()));
  }
  get(store, id) {
    return txPromise(this.raw, [store], 'readonly', (tx) => reqPromise(tx.objectStore(store).get(id)));
  }
  // Atomic multi-store write: writes = [{store, record} | {store, deleteId}]
  async write(writes) {
    const stores = [...new Set(writes.map((w) => w.store))];
    await txPromise(this.raw, stores, 'readwrite', (tx) => {
      for (const w of writes) {
        const os = tx.objectStore(w.store);
        if (w.deleteId) os.delete(w.deleteId);
        else os.put(w.record);
      }
    });
  }
  async clearStores(stores) {
    await txPromise(this.raw, stores, 'readwrite', (tx) => {
      for (const s of stores) tx.objectStore(s).clear();
    });
  }
  close() { this.raw.close(); }
}

// --- Snapshot database (ptBackup) ---
export async function openBackupDb() {
  const raw = await new Promise((resolve, reject) => {
    const req = indexedDB.open('ptBackup', 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('snapshots')) {
        req.result.createObjectStore('snapshots', { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return new Db(raw, 'ptBackup');
}
export async function saveSnapshot(kind, payload) {
  const db = await openBackupDb();
  const snap = { id: kind + '-' + new Date().toISOString(), kind, at: new Date().toISOString(), payload };
  await db.write([{ store: 'snapshots', record: snap }]);
  // prune: keep last 7 daily + last 5 pre-risky
  const all = (await db.getAll('snapshots')).sort((a, b) => (a.at < b.at ? 1 : -1));
  const keep = new Set([
    ...all.filter((s) => s.kind === 'daily').slice(0, 7),
    ...all.filter((s) => s.kind !== 'daily').slice(0, 5),
  ].map((s) => s.id));
  const drop = all.filter((s) => !keep.has(s.id));
  if (drop.length) await db.write(drop.map((s) => ({ store: 'snapshots', deleteId: s.id })));
  db.close();
  return snap.id;
}
export async function latestSnapshot() {
  const db = await openBackupDb();
  const all = (await db.getAll('snapshots')).sort((a, b) => (a.at < b.at ? 1 : -1));
  db.close();
  return all[0] || null;
}
export async function listSnapshots() {
  const db = await openBackupDb();
  const all = (await db.getAll('snapshots')).sort((a, b) => (a.at < b.at ? 1 : -1));
  db.close();
  return all.map(({ id, kind, at }) => ({ id, kind, at }));
}
