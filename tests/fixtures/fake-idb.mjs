// A small in-memory IndexedDB stand-in used by the node tests.
// It implements only what js/db.js and js/store.js use: open with version upgrades,
// object stores with keyPath, indexes, get/getAll/put/delete/clear/count, and
// transactions whose oncomplete fires once their requests have settled.

function clone(value) {
  if (value === undefined) return undefined;
  return typeof structuredClone === 'function'
    ? structuredClone(value)
    : JSON.parse(JSON.stringify(value));
}

function makeRequest() {
  return { result: undefined, error: null, onsuccess: null, onerror: null };
}

class FakeObjectStore {
  constructor(name, keyPath) {
    this.name = name;
    this.keyPath = keyPath;
    this.data = new Map();
    this.indexes = new Map();
    this.pending = 0;
  }

  get indexNames() {
    const names = [...this.indexes.keys()];
    return { contains: (name) => names.includes(name), length: names.length };
  }

  createIndex(name, keyPath) {
    const index = new FakeIndex(this, name, keyPath);
    this.indexes.set(name, index);
    return index;
  }

  index(name) {
    const found = this.indexes.get(name);
    if (!found) throw new Error(`NotFoundError: no index ${name} on ${this.name}`);
    return found;
  }

  run(work) {
    const request = makeRequest();
    this.pending += 1;
    setTimeout(() => {
      let failed = null;
      try {
        request.result = work();
      } catch (error) {
        failed = error;
        request.error = error;
      }
      this.pending -= 1;
      if (failed) {
        if (typeof request.onerror === 'function') request.onerror({ target: request });
      } else if (typeof request.onsuccess === 'function') {
        request.onsuccess({ target: request });
      }
    }, 0);
    return request;
  }

  put(record) {
    return this.run(() => {
      const copy = clone(record);
      const key = copy[this.keyPath];
      // Real IndexedDB throws when the store's keyPath yields nothing; the fake
      // must too, or a schema mismatch silently "works" in tests.
      if (key === undefined || key === null) {
        throw new Error("DataError: Evaluating the object store's key path did not yield a value");
      }
      this.data.set(key, copy);
      return key;
    });
  }

  add(record) {
    return this.run(() => {
      const key = record[this.keyPath];
      if (this.data.has(key)) throw new Error('ConstraintError: key already exists');
      const copy = clone(record);
      this.data.set(key, copy);
      return key;
    });
  }

  get(key) {
    return this.run(() => clone(this.data.get(key)));
  }

  getAll() {
    return this.run(() => clone([...this.data.values()]));
  }

  count() {
    return this.run(() => this.data.size);
  }

  delete(key) {
    return this.run(() => {
      this.data.delete(key);
      return undefined;
    });
  }

  clear() {
    return this.run(() => {
      this.data.clear();
      return undefined;
    });
  }
}

class FakeIndex {
  constructor(store, name, keyPath) {
    this.store = store;
    this.name = name;
    this.keyPath = keyPath;
  }

  rows(value) {
    const rows = [...this.store.data.values()];
    if (value === undefined) return rows;
    return rows.filter((row) => row[this.keyPath] === value);
  }

  getAll(value) {
    return this.store.run(() => clone(this.rows(value)));
  }

  get(value) {
    return this.store.run(() => clone(this.rows(value)[0]));
  }

  count(value) {
    return this.store.run(() => this.rows(value).length);
  }
}

class FakeTransaction {
  constructor(db, storeNames, mode) {
    this.db = db;
    this.mode = mode;
    this.error = null;
    this.finished = false;
    this.oncomplete = null;
    this.onerror = null;
    this.onabort = null;
    this.names = Array.isArray(storeNames) ? [...storeNames] : [storeNames];
    for (const name of this.names) {
      if (!db.stores.has(name)) throw new Error(`NotFoundError: no store ${name}`);
    }
    this.check();
  }

  objectStore(name) {
    const store = this.db.stores.get(name);
    if (!store) throw new Error(`NotFoundError: no store ${name}`);
    return store;
  }

  pending() {
    for (const store of this.db.stores.values()) {
      if (store.pending > 0) return true;
    }
    return false;
  }

  check() {
    setTimeout(() => {
      if (this.finished) return;
      if (this.pending()) {
        this.check();
        return;
      }
      this.finished = true;
      if (this.error) {
        if (typeof this.onerror === 'function') this.onerror({ target: this });
        if (typeof this.onabort === 'function') this.onabort({ target: this });
      } else if (typeof this.oncomplete === 'function') {
        this.oncomplete({ target: this });
      }
    }, 0);
  }
}

class FakeDatabase {
  constructor(name) {
    this.name = name;
    this.version = 0;
    this.stores = new Map();
  }

  get objectStoreNames() {
    const names = [...this.stores.keys()];
    return { contains: (name) => names.includes(name), length: names.length };
  }

  createObjectStore(name, options = {}) {
    const store = new FakeObjectStore(name, options.keyPath || 'id');
    this.stores.set(name, store);
    return store;
  }

  deleteObjectStore(name) {
    this.stores.delete(name);
  }

  transaction(storeNames, mode = 'readonly') {
    return new FakeTransaction(this, storeNames, mode);
  }

  close() {}
}

export function createFakeIndexedDB() {
  const databases = new Map();
  return {
    databases,
    open(name, version) {
      const request = makeRequest();
      setTimeout(() => {
        let db = databases.get(name);
        const isNew = !db;
        if (!db) {
          db = new FakeDatabase(name);
          databases.set(name, db);
        }
        const target = version === undefined ? db.version || 1 : version;
        const needsUpgrade = isNew || target > db.version;
        const fireSuccess = () => setTimeout(() => {
          request.result = db;
          if (typeof request.onsuccess === 'function') request.onsuccess({ target: request });
        }, 0);
        if (needsUpgrade) {
          const oldVersion = db.version;
          db.version = target;
          const transaction = new FakeTransaction(db, [], 'versionchange');
          request.transaction = transaction;
          request.result = db;
          if (typeof request.onupgradeneeded === 'function') {
            request.onupgradeneeded({ target: request, oldVersion, newVersion: target });
          }
          transaction.oncomplete = fireSuccess;
          transaction.onerror = fireSuccess;
          return;
        }
        request.result = db;
        fireSuccess();
      }, 0);
      return request;
    },
  };
}
