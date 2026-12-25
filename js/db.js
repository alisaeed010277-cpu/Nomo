// IndexedDB access: schema, promise wrapper, versioned migrations.
// Every schema change from the first release goes through an ordered, idempotent
// migration in MIGRATIONS. A snapshot is taken before a migration runs (see backup.js).

export const DB_NAME = 'ptApp';
export const DEMO_DB_NAME = 'ptDemo';
export const BACKUP_DB_NAME = 'ptBackup';

// Synced stores are the source of truth and are the only ones in backup files.
export const SYNCED_STORES = [
  'parties',
  'openingBalances',
  'items',
  'documents',
  'payments',
  'accounts',
  'transfers',
  'expenses',
  'recurringExpenseTemplates',
  'allocationPolicies',
  'auditLog',
  'settings',
];

// Local-only stores. Derived data is rebuilt on each device and never synced.
// recordSync holds the server seq each record was last pulled at (the base version a
// push is compared against). It is sync metadata: never in a backup, never in a record.
export const LOCAL_STORES = ['meta', 'outbox', 'syncState', 'recordSync', 'stockMovements', 'aggregates'];

export const ALL_STORES = [...SYNCED_STORES, ...LOCAL_STORES];

export const SCHEMA_VERSION = 5;

const STORE_DEFS = {
  parties: { keyPath: 'id', indexes: [['byDivision', 'division'], ['byNormalized', 'nameNormalized']] },
  openingBalances: { keyPath: 'id', indexes: [['byParty', 'partyId'], ['byDivision', 'division']] },
  items: { keyPath: 'id', indexes: [['byDivision', 'division'], ['byNormalized', 'nameNormalized']] },
  documents: {
    keyPath: 'id',
    indexes: [
      ['byDivision', 'division'],
      ['byParty', 'partyId'],
      ['byDate', 'date'],
      ['byNumber', 'number'],
      ['bySource', 'sourceDocumentId'],
    ],
  },
  payments: { keyPath: 'id', indexes: [['byDivision', 'division'], ['byParty', 'partyId'], ['byDate', 'date']] },
  accounts: { keyPath: 'id', indexes: [['byDivision', 'division']] },
  transfers: { keyPath: 'id', indexes: [['byDate', 'date']] },
  expenses: { keyPath: 'id', indexes: [['byDivision', 'division'], ['byDate', 'date']] },
  recurringExpenseTemplates: { keyPath: 'id', indexes: [['byScope', 'scope']] },
  allocationPolicies: { keyPath: 'id', indexes: [['byScope', 'scope']] },
  auditLog: { keyPath: 'id', indexes: [['byAt', 'at'], ['byEntity', 'entityId']] },
  settings: { keyPath: 'id', indexes: [] },
  meta: { keyPath: 'key', indexes: [] },
  outbox: { keyPath: 'id', indexes: [['byStore', 'store']] },
  syncState: { keyPath: 'id', indexes: [] },
  recordSync: { keyPath: 'id', indexes: [['byStore', 'store']] },
  stockMovements: { keyPath: 'id', indexes: [['byItem', 'itemId'], ['byDivision', 'division']] },
  aggregates: { keyPath: 'id', indexes: [] },
};

export const STORE_SCHEMA = STORE_DEFS;

/**
 * Ordered migrations. Each entry upgrades data written by earlier versions.
 * transform maps store -> (record, ctx) => record|null (null = leave untouched).
 * Every transform must be idempotent: running it twice changes nothing.
 */
export const MIGRATIONS = [
  {
    version: 2,
    name: 'add-division-to-openingBalances-and-accounts',
    transform: {
      // Resolution 3: openingBalances and accounts carry a division column so the
      // server can scope a record without a join.
      openingBalances: (record, ctx) => {
        if (record.division) return null;
        const division = ctx.partyDivision(record.partyId) || 'shared';
        return { ...record, division };
      },
      accounts: (record) => {
        if (record.division) return null;
        const division = record.scope === 'shared' || !record.scope ? 'shared' : record.scope;
        return { ...record, division };
      },
    },
  },
  {
    // v5: the digit-style setting is gone (one numbering system: Western), and credit
    // terms that were stored as a fraction of a day (0.35 for 35) become whole days.
    // Idempotent: a record with neither problem is returned untouched.
    version: 5,
    name: 'drop-digit-style-and-normalise-credit-days',
    transform: {
      settings: (record) => {
        let changed = false;
        const next = { ...record };
        if (Object.prototype.hasOwnProperty.call(next, 'digits')) {
          delete next.digits;
          changed = true;
        }
        for (const key of ['creditDaysCustomer', 'creditDaysSupplier']) {
          const value = next[key];
          if (typeof value === 'number' && value > 0 && value < 1) {
            next[key] = Math.round(value * 100);
            changed = true;
          }
        }
        return changed ? next : null;
      },
    },
  },
  {
    // v4 adds the local-only `recordSync` store (one base seq per synced record).
    // The store itself is created by the version bump in ensureStores(); there is no
    // record to rewrite, so the transform is empty and re-running it changes nothing.
    // A snapshot of every synced store is taken before the upgrade (main.js).
    version: 4,
    name: 'add-recordSync-base-version-store',
    transform: {},
  },
];

// Migrations always run oldest-first, whatever order they were appended
// in above (v5 was written before v4): a later transform may rely on an
// earlier one's shape. Sorting here, once, keeps every consumer honest.
MIGRATIONS.sort((a, b) => a.version - b.version);

/** Applies every migration newer than fromVersion to one record. Pure; used by tests. */
export function migrateRecord(store, record, fromVersion, ctx) {
  let current = record;
  for (const step of MIGRATIONS) {
    if (step.version <= fromVersion) continue;
    const fn = step.transform[store];
    if (!fn) continue;
    const next = fn(current, ctx);
    if (next) current = next;
  }
  return current;
}

/** Pure migration over a plain snapshot {store: [records]}. Returns a new snapshot. */
export function migrateSnapshot(snapshot, fromVersion) {
  const partyDivision = (partyId) => {
    const party = (snapshot.parties || []).find((row) => row.id === partyId);
    return party ? party.division : null;
  };
  const ctx = { partyDivision };
  const out = {};
  for (const [store, rows] of Object.entries(snapshot)) {
    out[store] = Array.isArray(rows)
      ? rows.map((row) => migrateRecord(store, row, fromVersion, ctx))
      : rows;
  }
  return out;
}

function requestPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB request failed'));
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('IndexedDB transaction failed'));
    transaction.onabort = () => reject(transaction.error || new Error('IndexedDB transaction aborted'));
  });
}

/**
 * Repairs stores whose on-disk keyPath no longer matches STORE_DEFS.
 *
 * An earlier release created every store with `keyPath: 'id'`, including `meta`,
 * which this release reads and writes by `key`. IndexedDB never rewrites an
 * existing store's keyPath, so such a database throws
 * "Evaluating the object store's key path did not yield a value" on the first
 * meta write and the whole app fails to boot. Recreate the store with the
 * current keyPath and carry the rows over, renaming the key field when the
 * record still holds the old one.
 */
function repairStoreKeyPaths(db, transaction, done) {
  const names = Object.keys(STORE_DEFS).filter((name) => {
    if (!db.objectStoreNames.contains(name)) return false;
    const existing = transaction.objectStore(name);
    return existing.keyPath !== STORE_DEFS[name].keyPath;
  });
  const next = (index) => {
    if (index >= names.length) {
      done();
      return;
    }
    const name = names[index];
    const def = STORE_DEFS[name];
    const store = transaction.objectStore(name);
    const previousKeyPath = store.keyPath;
    const request = store.getAll();
    const carry = () => {
      const rows = request.result || [];
      db.deleteObjectStore(name);
      const recreated = db.createObjectStore(name, { keyPath: def.keyPath });
      for (const [indexName, keyPath] of def.indexes) {
        if (!recreated.indexNames.contains(indexName)) recreated.createIndex(indexName, keyPath, { unique: false });
      }
      for (const row of rows) {
        const record = { ...row };
        if (typeof previousKeyPath === 'string' && record[def.keyPath] === undefined && record[previousKeyPath] !== undefined) {
          record[def.keyPath] = record[previousKeyPath];
          if (previousKeyPath !== def.keyPath) delete record[previousKeyPath];
        }
        if (record[def.keyPath] === undefined || record[def.keyPath] === null) continue;
        recreated.put(record);
      }
      next(index + 1);
    };
    request.onsuccess = carry;
    request.onerror = () => next(index + 1);
  };
  next(0);
}

function ensureStores(db, transaction) {
  for (const [name, def] of Object.entries(STORE_DEFS)) {
    const store = db.objectStoreNames.contains(name)
      ? transaction.objectStore(name)
      : db.createObjectStore(name, { keyPath: def.keyPath });
    for (const [indexName, keyPath] of def.indexes) {
      if (!store.indexNames.contains(indexName)) store.createIndex(indexName, keyPath, { unique: false });
    }
  }
}

function runDataMigrations(db, transaction, oldVersion) {
  const steps = MIGRATIONS
    .filter((step) => step.version > oldVersion)
    .sort((a, b) => a.version - b.version);
  if (steps.length === 0) return;
  const partiesRequest = transaction.objectStore('parties').getAll();
  partiesRequest.onsuccess = () => {
    const parties = partiesRequest.result || [];
    const byId = new Map(parties.map((party) => [party.id, party.division]));
    const ctx = { partyDivision: (partyId) => byId.get(partyId) || null };
    for (const step of steps) {
      for (const [storeName, fn] of Object.entries(step.transform)) {
        const request = transaction.objectStore(storeName).getAll();
        request.onsuccess = () => {
          const target = transaction.objectStore(storeName);
          for (const record of request.result || []) {
            const next = fn(record, ctx);
            if (next) target.put(next);
          }
        };
      }
    }
  };
}

/** Opens (and upgrades) the database. Returns the raw IDBDatabase. */
export function openDatabase(options = {}) {
  const factory = options.factory || globalThis.indexedDB;
  if (!factory) return Promise.reject(new Error('IndexedDB is not available in this browser'));
  const name = options.name || DB_NAME;
  // anyVersion: open whatever schema is on disk (reopen after another tab upgraded).
  const version = options.anyVersion ? undefined : (options.version || SCHEMA_VERSION);
  return new Promise((resolve, reject) => {
    let request;
    try {
      request = factory.open(name, version);
    } catch (error) {
      reject(error);
      return;
    }
    request.onupgradeneeded = (event) => {
      const db = request.result;
      const transaction = request.transaction;
      const oldVersion = event.oldVersion || 0;
      repairStoreKeyPaths(db, transaction, () => {
        ensureStores(db, transaction);
        runDataMigrations(db, transaction, oldVersion);
      });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open the database'));
    request.onblocked = () => reject(new Error('Database is blocked by another open tab'));
  });
}

/** Current on-disk version without upgrading; null when the database does not exist yet. */
export function currentVersion(options = {}) {
  const factory = options.factory || globalThis.indexedDB;
  const name = options.name || DB_NAME;
  if (!factory) return Promise.resolve(null);
  return new Promise((resolve) => {
    let request;
    try {
      request = factory.open(name);
    } catch {
      resolve(null);
      return;
    }
    request.onsuccess = () => {
      const version = request.result.version;
      request.result.close();
      resolve(version || null);
    };
    request.onerror = () => resolve(null);
  });
}

/** True when the browser has closed (or is closing) this connection underneath us. */
export function isConnectionClosingError(error) {
  if (!error) return false;
  const message = String(error.message || error);
  return /database connection is closing/i.test(message)
    || (error.name === 'InvalidStateError' && /clos/i.test(message));
}

/**
 * Promise wrapper around one database connection.
 *
 * The connection is not immortal: Chrome force-closes IndexedDB connections
 * (a service-worker update taking over, another tab upgrading the schema, the
 * browser reclaiming the page), and the live 3.3.9 restore died exactly that
 * way — every later transaction threw «The database connection is closing»
 * until a manual reload, because the app held one raw connection forever with
 * no onversionchange/onclose handling and no reopen path. So this wrapper owns
 * the connection lifecycle: it marks itself dead on versionchange/close, and
 * any operation that meets a closing connection reopens once and retries.
 * Retrying is safe: a closing connection aborts its transaction, so nothing
 * from the failed attempt committed.
 */
export function createDbAccess(db, options = {}) {
  let current = db;
  let dead = false;
  let reopening = null;
  const name = options.name || (db && db.name) || DB_NAME;
  const factory = options.factory || globalThis.indexedDB;

  function watch(connection) {
    if (!connection) return;
    connection.onversionchange = () => {
      // Another tab/context is upgrading: step aside so it is not blocked,
      // and reopen lazily on the next operation.
      try { connection.close(); } catch { /* already closing */ }
      if (current === connection) dead = true;
    };
    connection.onclose = () => {
      if (current === connection) dead = true;
    };
  }
  watch(current);

  async function reopen() {
    if (!reopening) {
      reopening = (async () => {
        let next;
        try {
          next = await openDatabase({ factory, name, version: options.version });
        } catch (error) {
          if (error && error.name === 'VersionError') {
            // The on-disk schema is newer than this build (another tab already
            // upgraded): open at whatever version exists instead of dying.
            next = await openDatabase({ factory, name, version: undefined, anyVersion: true });
          } else {
            throw error;
          }
        }
        current = next;
        dead = false;
        watch(current);
        return current;
      })().finally(() => { reopening = null; });
    }
    return reopening;
  }

  async function run(operation) {
    if (dead) await reopen();
    try {
      return await operation(current);
    } catch (error) {
      if (!isConnectionClosingError(error)) throw error;
      dead = true;
      await reopen();
      return operation(current);
    }
  }

  function store(connection, name, mode) {
    const transaction = connection.transaction(name, mode || 'readonly');
    return { transaction, objectStore: transaction.objectStore(name) };
  }

  async function getAll(name, mode) {
    return run(async (connection) => {
      const { transaction, objectStore } = store(connection, name, mode);
      const rows = await requestPromise(objectStore.getAll());
      await transactionDone(transaction);
      return rows || [];
    });
  }

  async function get(name, key) {
    return run(async (connection) => {
      const { transaction, objectStore } = store(connection, name);
      const row = await requestPromise(objectStore.get(key));
      await transactionDone(transaction);
      return row || null;
    });
  }

  async function getAllByIndex(name, indexName, value) {
    return run(async (connection) => {
      const { transaction, objectStore } = store(connection, name);
      const rows = await requestPromise(objectStore.index(indexName).getAll(value));
      await transactionDone(transaction);
      return rows || [];
    });
  }

  async function put(name, record) {
    return run(async (connection) => {
      const { transaction, objectStore } = store(connection, name, 'readwrite');
      await requestPromise(objectStore.put(record));
      await transactionDone(transaction);
      return record;
    });
  }

  async function putMany(name, records) {
    if (!records.length) return 0;
    return run(async (connection) => {
      const { transaction, objectStore } = store(connection, name, 'readwrite');
      for (const record of records) objectStore.put(record);
      await transactionDone(transaction);
      return records.length;
    });
  }

  async function remove(name, key) {
    return run(async (connection) => {
      const { transaction, objectStore } = store(connection, name, 'readwrite');
      await requestPromise(objectStore.delete(key));
      await transactionDone(transaction);
    });
  }

  async function clear(name) {
    return run(async (connection) => {
      const { transaction, objectStore } = store(connection, name, 'readwrite');
      await requestPromise(objectStore.clear());
      await transactionDone(transaction);
    });
  }

  async function count(name) {
    return run(async (connection) => {
      const { transaction, objectStore } = store(connection, name);
      const value = await requestPromise(objectStore.count());
      await transactionDone(transaction);
      return value || 0;
    });
  }

  /**
   * Runs fn inside one readwrite transaction over the given stores.
   * fn receives a helper with promise-based operations bound to that transaction.
   */
  async function tx(storeNames, mode, fn) {
    const names = Array.from(new Set(storeNames));
    return run(async (connection) => {
      const transaction = connection.transaction(names, mode || 'readwrite');
      const helper = {
        transaction,
        store(name) {
          return transaction.objectStore(name);
        },
        get(name, key) {
          return requestPromise(transaction.objectStore(name).get(key));
        },
        getAll(name) {
          return requestPromise(transaction.objectStore(name).getAll());
        },
        put(name, record) {
          return requestPromise(transaction.objectStore(name).put(record));
        },
        putMany(name, records) {
          const objectStore = transaction.objectStore(name);
          for (const record of records) objectStore.put(record);
          return records.length;
        },
        remove(name, key) {
          return requestPromise(transaction.objectStore(name).delete(key));
        },
        clear(name) {
          return requestPromise(transaction.objectStore(name).clear());
        },
        count(name) {
          return requestPromise(transaction.objectStore(name).count());
        },
      };
      const done = transactionDone(transaction);
      try {
        const result = await fn(helper);
        await done;
        return result;
      } catch (error) {
        // IndexedDB aborts a transaction on an unhandled request error, but a JavaScript throw
        // inside fn leaves it alive and every write made so far still commits. That would let a
        // late failure keep the earlier half of a bulk write. Abort explicitly, then report.
        try { transaction.abort(); } catch { /* already finished */ }
        try { await done; } catch { /* the abort is what rejects it */ }
        throw error;
      }
    });
  }

  /**
   * Every named store read inside ONE readonly transaction, so the snapshot is
   * a single consistent moment: a write committing mid-export can never leave
   * a voucher in the backup without its invoice. All requests are launched
   * immediately inside the transaction (an IndexedDB transaction dies if it
   * waits on unrelated work between requests).
   */
  async function readSnapshot(storeNames) {
    const names = Array.from(new Set(storeNames));
    return tx(names, 'readonly', async (helper) => {
      const pending = names.map((name) => [name, helper.getAll(name)]);
      const snapshot = {};
      for (const [name, request] of pending) snapshot[name] = (await request) || [];
      return snapshot;
    });
  }

  return {
    get db() { return current; },
    getAll,
    get,
    getAllByIndex,
    put,
    putMany,
    remove,
    clear,
    count,
    tx,
    readSnapshot,
    close() {
      dead = true;
      try { current.close(); } catch { /* already closing */ }
    },
  };
}
