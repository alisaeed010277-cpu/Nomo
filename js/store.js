// Central store: in-memory cache of source stores + atomic writes with audit & outbox.
// Derived data (stock replay, balances, aggregates) is rebuilt locally, never synced/backed up.
import { Db, SOURCE_STORES, SCHEMA_VERSION, saveSnapshot, latestSnapshot } from './db.js';
import { replayStock } from './domain/stock.js';
import { auditRecord } from './audit.js';
import { outboxRecord } from './sync/outbox.js';
import { getCurrentUser } from './auth/permissions.js';
import { DIVISION_CONFIG, DOC_TYPE_PREFIX } from './config/divisions.js';
import { SHARED_CATEGORIES_DEFAULT, DIRECT_CATEGORIES_DEFAULT } from './i18n/ar.js';

export const DEMO_FLAG_KEY = 'pt-demo-mode';
export function isDemoMode() {
  try { return localStorage.getItem(DEMO_FLAG_KEY) === '1'; } catch { return false; }
}

function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
export const newId = uuid;
export const nowIso = () => new Date().toISOString();
export const todayStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

class Store {
  constructor() {
    this.data = {};
    for (const s of SOURCE_STORES) this.data[s] = [];
    this.meta = null;
    this.settings = null;
    this.stock = null;
    this.listeners = new Set();
    this.demo = false;
    this.recovered = false;
  }
  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit() { for (const fn of this.listeners) fn(); }

  async init() {
    this.demo = isDemoMode();
    this.db = await Db.open(this.demo ? 'ptDemo' : 'ptApp');
    await this.loadAll();
    if (!this.meta) {
      // Completely empty DB: silent auto-recovery from snapshot (real mode only).
      if (!this.demo) {
        const snap = await latestSnapshot().catch(() => null);
        if (snap && snap.payload && snap.payload.stores) {
          await this.replaceAll(snap.payload.stores, { skipGuard: true });
          await this.loadAll();
          this.recovered = true;
        }
      }
    }
    if (!this.meta) await this.bootstrap();
    this.rebuildDerived();
    return this;
  }

  async loadAll() {
    for (const s of SOURCE_STORES) this.data[s] = await this.db.getAll(s);
    const metas = await this.db.getAll('meta');
    this.meta = metas.find((m) => m.id === 'meta') || null;
    this.settings = this.data.settings.find((s) => s.id === 'settings' && !s.deletedAt) || null;
  }

  async bootstrap() {
    const deviceId = uuid();
    this.meta = {
      id: 'meta', schemaVersion: SCHEMA_VERSION, deviceId, deviceCode: 'A',
      installedAt: nowIso(), lastBackupAt: null, lastSyncSeq: 0, hasSyncedBefore: false,
      quickUnlock: null,
    };
    const settings = this.baseFields({
      id: 'settings', businessName: '', logo: null,
      sharedCategories: [...SHARED_CATEGORIES_DEFAULT],
      directCategories: [...DIRECT_CATEGORIES_DEFAULT],
      allowNegativeStock: true, nearExpiryDays: [30, 60, 90],
      closedMonths: [], divisionNames: {}, divisionColours: {},
    });
    const cash = this.baseFields({
      name: 'الخزينة الرئيسية', kind: 'cash', scope: 'shared', openingBalance: 0, active: true,
    });
    await this.db.write([
      { store: 'meta', record: this.meta },
      { store: 'settings', record: settings },
      { store: 'accounts', record: cash },
    ]);
    await this.loadAll();
  }

  baseFields(fields) {
    const user = getCurrentUser();
    return {
      id: uuid(), createdAt: nowIso(), updatedAt: nowIso(),
      createdBy: user.id, updatedBy: user.id,
      deviceId: this.meta ? this.meta.deviceId : 'unknown',
      deletedAt: null, rev: 1, ...fields,
    };
  }

  rebuildDerived() {
    const items = new Map(this.data.items.filter((i) => !i.deletedAt).map((i) => [i.id, i]));
    this.stock = replayStock(this.data.documents, items);
  }

  live(store) { return this.data[store].filter((r) => !r.deletedAt); }
  byId(store, id) { return this.data[store].find((r) => r.id === id) || null; }

  isMonthClosed(date) {
    const month = (date || '').slice(0, 7);
    return !!(this.settings && (this.settings.closedMonths || []).includes(month));
  }

  // Create or update a record atomically with audit + outbox.
  async save(store, fields, opts = {}) {
    const existing = fields.id ? this.byId(store, fields.id) : null;
    const user = getCurrentUser();
    let record;
    if (existing) {
      record = {
        ...existing, ...fields,
        updatedAt: nowIso(), updatedBy: user.id, rev: (existing.rev || 1) + 1,
        // immutable fields
        createdAt: existing.createdAt, createdBy: existing.createdBy,
      };
      if (store === 'documents') {
        record.division = existing.division; record.type = existing.type; record.number = existing.number;
      }
    } else {
      record = this.baseFields(fields);
    }
    const writes = [{ store, record }];
    if (!opts.skipAudit) {
      const audit = auditRecord({
        userId: user.id, deviceId: this.meta.deviceId,
        action: existing ? 'update' : 'create', entity: store, entityId: record.id,
        division: record.division || record.scope || null,
        summary: opts.summary || record.name || record.number || '',
        before: existing ? stripForAudit(existing) : null,
      });
      writes.push({ store: 'auditLog', record: audit });
    }
    if (store !== 'auditLog') writes.push({ store: 'outbox', record: outboxRecord(store, record) });
    await this.db.write(writes);
    this.upsertCache(store, record);
    if (writes.some((w) => w.store === 'auditLog')) {
      const a = writes.find((w) => w.store === 'auditLog').record;
      this.upsertCache('auditLog', a);
    }
    if (store === 'settings') this.settings = record;
    this.rebuildDerived();
    this.emit();
    this.maybePersist();
    return record;
  }

  async softDelete(store, id, summary) {
    const existing = this.byId(store, id);
    if (!existing) return;
    const user = getCurrentUser();
    const record = { ...existing, deletedAt: nowIso(), updatedAt: nowIso(), updatedBy: user.id, rev: (existing.rev || 1) + 1 };
    const audit = auditRecord({
      userId: user.id, deviceId: this.meta.deviceId, action: 'delete',
      entity: store, entityId: id, division: record.division || record.scope || null,
      summary: summary || record.name || record.number || '', before: stripForAudit(existing),
    });
    await this.db.write([
      { store, record },
      { store: 'auditLog', record: audit },
      { store: 'outbox', record: outboxRecord(store, record) },
    ]);
    this.upsertCache(store, record);
    this.upsertCache('auditLog', audit);
    this.rebuildDerived();
    this.emit();
    return record;
  }

  upsertCache(store, record) {
    const arr = this.data[store];
    const i = arr.findIndex((r) => r.id === record.id);
    if (i >= 0) arr[i] = record; else arr.push(record);
  }

  // Document numbering inside one IDB transaction: prefix+type+deviceCode+sequence.
  async nextDocumentNumber(division, type) {
    const cfg = DIVISION_CONFIG[division];
    const key = `${division}|${type}`;
    const counter = this.data.counters.find((c) => c.id === key);
    const seq = (counter ? counter.seq : 0) + 1;
    const record = counter
      ? { ...counter, seq, rev: (counter.rev || 1) + 1, updatedAt: nowIso() }
      : this.baseFields({ id: key, seq });
    await this.db.write([{ store: 'counters', record }]);
    this.upsertCache('counters', record);
    return `${cfg.prefix}-${DOC_TYPE_PREFIX[type]}-${this.meta.deviceCode}-${String(seq).padStart(4, '0')}`;
  }

  async saveMeta(patch) {
    this.meta = { ...this.meta, ...patch };
    await this.db.write([{ store: 'meta', record: this.meta }]);
  }

  // Replace all source stores (import/restore). Empty-write guard unless skipGuard.
  async replaceAll(stores, opts = {}) {
    const currentCount = SOURCE_STORES.reduce((a, s) => a + this.live(s).length, 0);
    const incomingCount = SOURCE_STORES.reduce((a, s) => a + ((stores[s] || []).filter((r) => !r.deletedAt).length), 0);
    if (!opts.skipGuard && currentCount > 0 && incomingCount === 0) {
      throw new Error('empty-write-guard');
    }
    if (!this.demo && !opts.skipSnapshot) {
      await saveSnapshot('pre-risky', this.snapshotPayload()).catch(() => {});
    }
    await this.db.clearStores(SOURCE_STORES);
    const writes = [];
    for (const s of SOURCE_STORES) {
      for (const record of stores[s] || []) writes.push({ store: s, record });
    }
    // write in chunks to keep transactions manageable
    for (let i = 0; i < writes.length; i += 500) {
      await this.db.write(writes.slice(i, i + 500));
    }
    await this.loadAll();
    if (!this.settings) {
      const settings = this.baseFields({
        id: 'settings', businessName: '', logo: null,
        sharedCategories: [...SHARED_CATEGORIES_DEFAULT],
        directCategories: [...DIRECT_CATEGORIES_DEFAULT],
        allowNegativeStock: true, nearExpiryDays: [30, 60, 90], closedMonths: [],
        divisionNames: {}, divisionColours: {},
      });
      await this.db.write([{ store: 'settings', record: settings }]);
      await this.loadAll();
    }
    this.rebuildDerived();
    this.emit();
  }

  snapshotPayload() {
    const stores = {};
    for (const s of SOURCE_STORES) stores[s] = this.data[s];
    return { schemaVersion: SCHEMA_VERSION, exportedAt: nowIso(), stores };
  }

  async maybePersist() {
    if (this._persistAsked) return;
    this._persistAsked = true;
    try {
      if (navigator.storage && navigator.storage.persist) await navigator.storage.persist();
    } catch { /* ignore */ }
  }
  async storagePersisted() {
    try {
      if (navigator.storage && navigator.storage.persisted) return await navigator.storage.persisted();
    } catch { /* ignore */ }
    return false;
  }
}

function stripForAudit(record) {
  const { lines, ...rest } = record;
  return lines ? { ...rest, lines: lines.length } : rest;
}

export const store = new Store();
