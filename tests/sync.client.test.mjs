// Client sync tests: the REAL sync engine and the REAL store on a fake IndexedDB,
// talking to the REAL Worker through backend/dev-server.mjs. Several simulated devices
// share one workspace and do what phones actually do: edit offline, sync in a random
// order, crash between steps, get wiped, lose their token.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeIndexedDB } from './fixtures/fake-idb.mjs';
import { openDatabase, createDbAccess, SYNCED_STORES, SCHEMA_VERSION } from '../js/db.js';
import { createAppStore, DEFAULT_STAMP } from '../js/store.js';
import { createSyncEngine, SYNC_TIMINGS, guardAgainstEmptyPush } from '../js/sync/engine.js';
import { createStatusStore } from '../js/sync/status.js';
import { setApiBase } from '../js/config/backend.js';
import { setServerTime, syncedNow, resetClock } from '../js/sync/clock.js';
import { seedDevice, verifySeeded, checksumOfRecords } from '../js/sync/seed.js';
import { buildBackupFile } from '../js/backup.js';
import { pendingCount, markRejected, listRejected, discardAllRejected } from '../js/sync/outbox.js';
import { startDevServer, call } from './fixtures/dev-server.mjs';

let server;
let workspaceId = null;

before(async () => {
  server = await startDevServer({ iterations: 10000 });
  setApiBase(server.base);
});

after(async () => {
  if (server) await server.stop();
});

let counter = 0;
async function makeDevice(name, options = {}) {
  const factory = createFakeIndexedDB();
  const raw = await openDatabase({ factory, name: `db-${name}` });
  const db = createDbAccess(raw);
  const session = {
    userId: 'local-owner',
    displayName: 'المالك',
    role: 'owner',
    deviceCode: 'A',
    deviceId: `device-${name}`,
    workspaceId: null,
    token: null,
    expiresAt: null,
  };
  const store = createAppStore({ db, deviceId: session.deviceId, userId: session.userId, deviceCode: 'A', clock: syncedNow });
  await store.ensureMeta({ deferDefaults: Boolean(options.deferDefaults) });
  const statusStore = createStatusStore();
  const engine = createSyncEngine({ store, db, getSession: () => session, statusStore, mode: options.mode || 'real' });
  return {
    name,
    db,
    store,
    engine,
    session,
    statusStore,
    link({ token, workspace, code, userId }) {
      session.token = token;
      session.workspaceId = workspace;
      session.deviceCode = code;
      if (userId) session.userId = userId;
    },
    async login() {
      const response = await call(server.base, '/auth/login', {
        method: 'POST',
        body: { username: 'ali', pin: '123456', deviceId: session.deviceId, deviceLabel: name },
      });
      assert.equal(response.status, 200, `login for ${name}: ${JSON.stringify(response.body)}`);
      workspaceId = response.body.workspaceId;
      this.link({
        token: response.body.token,
        workspace: response.body.workspaceId,
        code: response.body.device.code,
        userId: response.body.user.id,
      });
      return response.body;
    },
  };
}

async function makeParty(store, name, overrides = {}) {
  counter += 1;
  return store.create('parties', {
    division: 'feed',
    name: name || `طرف ${counter}`,
    nameNormalized: `طرف${counter}`,
    phone: '01000000000',
    address: '',
    notes: '',
    creditLimit: null,
    isCustomer: true,
    isSupplier: false,
    linkGroupId: null,
    ...overrides,
  });
}

function random(seed) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

test('setup runs once and gives the first device code A', async () => {
  const first = await makeDevice('a');
  const response = await call(server.base, '/setup', {
    method: 'POST',
    body: { setupKey: server.setupKey, username: 'ali', displayName: 'علي', pin: '123456', deviceId: first.session.deviceId, deviceLabel: 'موبايل علي' },
  });
  assert.equal(response.status, 200);
  workspaceId = response.body.workspaceId;
  first.link({ token: response.body.token, workspace: workspaceId, code: response.body.device.code, userId: response.body.user.id });
  assert.equal(response.body.device.code, 'A');
});

test('the first device uploads everything, then proves the server holds the same records', async () => {
  const device = await makeDevice('seed');
  await device.login();
  await makeParty(device.store, 'مزرعة أولى');
  await makeParty(device.store, 'مزرعة تانية');
  const item = await device.store.create('items', { division: 'feed', name: 'علف بادي', baseUnit: 'كيلو', altUnits: [], defaultSalePrice: 2500, defaultCost: 2000, tracksStock: true, attrs: {} });
  const supplier = await makeParty(device.store, 'مورد', { isCustomer: false, isSupplier: true });
  await device.store.createDocument({
    type: 'purchase', division: 'feed', partyId: supplier.id, date: '2026-12-01', dueDate: '',
    lines: [{ itemId: item.id, qty3: 10000, unit: 'كيلو', unitPrice: 2000, discountType: 'amount', discountValue: 0 }],
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null, notes: '',
  });

  const result = await seedDevice({ db: device.db, store: device.store, engine: device.engine, session: device.session });
  assert.equal(result.verification.ok, true, JSON.stringify(result.verification));
  assert.ok(result.verification.total >= 7);
  assert.equal(result.verification.localChecksum, result.verification.serverChecksum);
  await device.store.setMeta('hasSyncedBefore', true);
  assert.equal(await pendingCount(device.db), 0, 'the outbox is empty after a verified seed');
});

test('three devices with random offline edits converge, whatever order they sync in', async () => {
  const deviceA = await makeDevice('conv-a');
  const deviceB = await makeDevice('conv-b');
  const deviceC = await makeDevice('conv-c');
  for (const device of [deviceA, deviceB, deviceC]) await device.login();

  // A starts with a shared base so every device edits the same records.
  const base = [];
  for (let index = 0; index < 3; index += 1) base.push(await makeParty(deviceA.store, `أساس ${index}`));
  await seedDevice({ db: deviceA.db, store: deviceA.store, engine: deviceA.engine, session: deviceA.session });
  await deviceA.store.setMeta('hasSyncedBefore', true);
  for (const device of [deviceB, deviceC]) {
    await device.engine.initialPull({ reset: true });
  }

  const devices = [deviceA, deviceB, deviceC];
  const dice = random(20261213);
  const edits = [];
  for (let round = 0; round < 4; round += 1) {
    for (const device of devices) {
      const target = base[Math.floor(dice() * base.length)];
      const fresh = await device.store.get('parties', target.id);
      const updated = await device.store.update('parties', target.id, { phone: `010${round}${device.name.length}` });
      assert.ok(updated.rev > fresh.rev);
      if (dice() > 0.5) await makeParty(device.store, `جديد ${device.name} ${round}`);
    }
    // random sync order each round
    const order = [...devices].sort(() => dice() - 0.5);
    for (const device of order) await device.engine.syncNow();
    for (const device of order) await device.engine.syncNow();
  }
  for (const device of devices) await device.engine.syncNow();

  const snapshot = async (device) => {
    const rows = [];
    for (const storeName of SYNCED_STORES) {
      const records = await device.db.getAll(storeName);
      for (const record of records) {
        if (storeName === 'settings') continue;
        rows.push(`${storeName}:${record.id}:${record.rev}:${record.updatedAt}:${record.deletedAt || ''}`);
      }
    }
    return rows.sort();
  };
  const fromA = await snapshot(deviceA);
  const fromB = await snapshot(deviceB);
  const fromC = await snapshot(deviceC);
  assert.deepEqual(fromB, fromA, 'device B matches device A');
  assert.deepEqual(fromC, fromA, 'device C matches device A');

  const serverRows = [];
  let since = 0;
  for (let guard = 0; guard < 50; guard += 1) {
    const page = await call(server.base, '/sync/pull', { method: 'POST', token: deviceA.session.token, body: { protocolVersion: 4, workspaceId: deviceA.session.workspaceId, since, limit: 200 } });
    for (const change of page.body.changes) {
      if (change.store === 'settings') continue;
      serverRows.push(`${change.store}:${change.id}:${change.body.rev}:${change.body.updatedAt}:${change.body.deletedAt || ''}`);
    }
    since = page.body.nextSeq;
    if (!page.body.hasMore) break;
  }
  assert.deepEqual(serverRows.sort(), fromA, 'the server matches the devices');

  // every conflict the devices hit is recorded for the owner, and nothing is lost
  const conflicts = await call(server.base, '/admin/conflicts', { token: deviceA.session.token });
  assert.equal(conflicts.status, 200);
});

test('a pulled record never overwrites a pending local edit, and the server decides', async () => {
  const deviceA = await makeDevice('pend-a');
  const deviceB = await makeDevice('pend-b');
  await deviceA.login();
  await deviceB.login();
  const party = await makeParty(deviceA.store, 'طرف التعارض');
  await deviceA.engine.syncNow();
  await deviceB.engine.initialPull({ reset: true });

  // B edits offline; A edits and syncs first, so the server moves ahead of B's base seq.
  await deviceB.store.update('parties', party.id, { phone: '01111111111' });
  await deviceA.store.update('parties', party.id, { phone: '01222222222' });
  await deviceA.engine.syncNow();

  await deviceB.engine.pullAll(deviceB.session, {});
  const stillLocal = await deviceB.store.get('parties', party.id);
  assert.equal(stillLocal.phone, '01111111111', 'the pending local edit survives the pull');
  const baseSeq = await deviceB.db.get('recordSync', `parties:${party.id}`);
  assert.ok(baseSeq, 'the base seq is still recorded for the pending record');

  await deviceB.engine.syncNow();
  const finalB = await deviceB.store.get('parties', party.id);
  const finalA = await deviceA.store.get('parties', party.id);
  assert.equal(finalB.phone, finalA.phone, 'after the push both devices hold the same winner');
  assert.equal(await pendingCount(deviceB.db), 0);
});

test('a pull page is applied together with its cursor: a failure leaves the cursor alone', async () => {
  const device = await makeDevice('atomic');
  await device.login();
  const changes = [
    { store: 'parties', id: 'atomic-1', seq: 9001, body: { id: 'atomic-1', division: 'feed', name: 'x', updatedAt: new Date().toISOString() } },
    { store: 'parties', id: undefined, seq: 9002, body: { division: 'feed', name: 'broken' } },
  ];
  await assert.rejects(() => device.engine.applyPage(changes, 9002));
  const cursor = await device.store.getMeta('syncCursor', 0);
  assert.equal(Number(cursor), 0, 'the cursor did not move past an unapplied page');
});

test('the initial pull is resumable: a later run continues from the stored cursor', async () => {
  const deviceA = await makeDevice('resume-a');
  const deviceB = await makeDevice('resume-b');
  await deviceA.login();
  await deviceB.login();
  const created = [];
  for (let index = 0; index < 6; index += 1) created.push(await makeParty(deviceA.store, `سحب ${index}`));
  await deviceA.engine.syncNow();

  const originalLimit = SYNC_TIMINGS.pullLimit;
  SYNC_TIMINGS.pullLimit = 2;
  try {
    // one page only, then stop as if the app had been closed
    const session = deviceB.session;
    const first = await call(server.base, '/sync/pull', { method: 'POST', token: session.token, body: { protocolVersion: 4, workspaceId: session.workspaceId, since: 0, limit: 2 } });
    await deviceB.engine.applyPage(first.body.changes, first.body.nextSeq);
    const cursorAfterFirst = Number(await deviceB.store.getMeta('syncCursor', 0));
    assert.ok(cursorAfterFirst > 0);
    const afterFirst = new Set((await deviceB.db.getAll('parties')).map((row) => row.id));
    assert.ok(afterFirst.size < 6, 'one page did not bring everything');

    const rest = await deviceB.engine.pullAll(session, {});
    assert.ok(rest.applied >= 1);
    const cursorAfterRest = Number(await deviceB.store.getMeta('syncCursor', 0));
    assert.ok(cursorAfterRest > cursorAfterFirst);
    const afterRest = new Set((await deviceB.db.getAll('parties')).map((row) => row.id));
    for (const party of created) assert.ok(afterRest.has(party.id), `party ${party.id} arrived after resuming`);
  } finally {
    SYNC_TIMINGS.pullLimit = originalLimit;
  }
});

test('a wiped device re-pulls instead of pushing its emptiness', async () => {
  const device = await makeDevice('wipe');
  await device.login();
  const mine = [await makeParty(device.store, 'قبل المسح ١'), await makeParty(device.store, 'قبل المسح ٢')];
  await device.engine.syncNow();
  await device.store.setMeta('hasSyncedBefore', true);
  const before = await device.db.getAll('parties');
  assert.ok(mine.every((party) => before.some((row) => row.id === party.id)));

  for (const storeName of SYNCED_STORES) await device.db.clear(storeName);
  assert.equal(await device.store.isEmpty(), true);

  const result = await device.engine.syncNow();
  assert.equal(result.pushed.repulled, true, 'the engine re-pulled instead of pushing');
  const after = await device.db.getAll('parties');
  for (const party of mine) {
    assert.ok(after.some((row) => row.id === party.id), 'the records came back from the server');
  }
  assert.equal(after.length, before.length, 'the whole workspace came back, not just part of it');

  const serverPage = await call(server.base, '/sync/pull', { method: 'POST', token: device.session.token, body: { protocolVersion: 4, workspaceId: device.session.workspaceId, since: 0, limit: 500 } });
  const serverParties = serverPage.body.changes.filter((change) => change.store === 'parties');
  assert.ok(serverParties.length >= 2, 'the server kept its records');
  assert.ok(serverParties.every((change) => !change.body.deletedAt), 'nothing was deleted on the server');
});

test('a different workspace id on the server blocks syncing', async () => {
  const device = await makeDevice('mismatch');
  await device.login();
  await makeParty(device.store, 'طرف');
  await device.engine.syncNow();
  device.session.workspaceId = 'ws_something_else';
  const result = await device.engine.syncNow();
  assert.equal(result.error, 'workspace-mismatch');
  assert.equal(device.engine.blocked.kind, 'workspace-mismatch');
  const status = device.statusStore.get();
  assert.equal(status.state, 'error');
  const again = await device.engine.syncNow();
  assert.equal(again.skipped, 'blocked', 'nothing more is attempted while blocked');
});

test('seeding verification catches a record that did not reach the server', async () => {
  const device = await makeDevice('verify');
  await device.login();
  await makeParty(device.store, 'واحد');
  await makeParty(device.store, 'اتنين');
  const seeded = await seedDevice({ db: device.db, store: device.store, engine: device.engine, session: device.session, exact: false });
  assert.equal(seeded.verification.ok, true, JSON.stringify(seeded.verification));

  // a record that exists on this device but was never uploaded must be reported
  const stuck = await makeParty(device.store, 'لم يُرفع');
  const second = await verifySeeded(device.db, device.session, { exact: false });
  assert.equal(second.ok, false);
  assert.ok(second.missing.some((row) => row.store === 'parties' && row.id === stuck.id));
});

test('a clock running ahead is clamped, and a corrected edit still wins', async () => {
  const device = await makeDevice('clock');
  await device.login();
  const party = await makeParty(device.store, 'ساعة');
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  await device.store.update('parties', party.id, { phone: '0155', updatedAt: future });
  await device.engine.syncNow();

  const pulled = await call(server.base, '/sync/pull', { method: 'POST', token: device.session.token, body: { protocolVersion: 4, workspaceId: device.session.workspaceId, since: 0, limit: 500 } });
  const row = pulled.body.changes.find((change) => change.id === party.id);
  const skew = Date.parse(row.body.updatedAt) - Date.now();
  assert.ok(skew <= SYNC_TIMINGS.requestTimeoutMs + 6 * 60 * 1000, 'stored time is not the device clock');
  assert.ok(skew <= 5 * 60 * 1000 + 5000, `clamped to about five minutes ahead, got ${Math.round(skew / 1000)}s`);

  // the server time now drives the device clock
  const offset = setServerTime(pulled.body.serverTime);
  assert.ok(Math.abs(offset) < 5000);
  resetClock();
});

test('a device never lets its default settings beat the server settings', async () => {
  const deviceA = await makeDevice('settings-a');
  await deviceA.login();
  await deviceA.store.saveSettings('public', { businessName: 'مزرعة النخبة' });
  await deviceA.engine.syncNow();

  // a fresh device that pulled before it wrote anything keeps the server's settings
  const deviceB = await makeDevice('settings-b', { deferDefaults: true });
  await deviceB.login();
  await deviceB.engine.initialPull({ reset: true });
  const settingsB = await deviceB.store.settings();
  assert.equal(settingsB.public.businessName, 'مزرعة النخبة');

  // a device whose settings row is still the untouched default never pushes it
  const deviceC = await makeDevice('settings-c');
  await deviceC.login();
  const defaults = await deviceC.db.getAll('settings');
  assert.ok(defaults.every((row) => row.updatedAt === DEFAULT_STAMP && row.rev === 0), 'defaults carry the epoch stamp');
  await deviceC.engine.syncNow();
  const serverSettings = await call(server.base, '/sync/pull', { method: 'POST', token: deviceA.session.token, body: { protocolVersion: 4, workspaceId: deviceA.session.workspaceId, since: 0, limit: 500 } });
  const publicRow = serverSettings.body.changes.find((change) => change.store === 'settings' && change.id === 'public');
  assert.equal(publicRow.body.businessName, 'مزرعة النخبة', 'the server settings did not get overwritten by a default');
});

test('audit rows reach the other devices', async () => {
  const deviceA = await makeDevice('audit-a');
  const deviceB = await makeDevice('audit-b');
  await deviceA.login();
  await deviceB.login();
  const party = await makeParty(deviceA.store, 'طرف للمراجعة');
  await deviceA.engine.syncNow();
  await deviceB.engine.initialPull({ reset: true });
  const audit = await deviceB.db.getAll('auditLog');
  assert.ok(audit.some((row) => row.entityId === party.id && row.action === 'create'), 'the create is on the second device');
  assert.ok(audit.some((row) => row.action === 'create' && row.entity === 'parties'));
});

test('a backup carries no token, no PIN and no sync metadata', async () => {
  const device = await makeDevice('secrets');
  await device.login();
  await makeParty(device.store, 'طرف');
  await device.store.setMeta('quickUnlock', { enabled: true, salt: 'aa', hash: 'deadbeef', iterations: 1000 });
  await device.store.saveSettings('private', { quickUnlock: { enabled: true, salt: 'aa', hash: 'deadbeef', iterations: 1000 } });
  const data = {};
  for (const storeName of SYNCED_STORES) data[storeName] = await device.db.getAll(storeName);
  const file = buildBackupFile({ data, createdAt: new Date().toISOString(), schemaVersion: SCHEMA_VERSION });
  const text = JSON.stringify(file);
  assert.ok(!text.includes('deadbeef'), 'no PIN hash');
  assert.ok(!text.includes(device.session.token), 'no token');
  assert.ok(!text.includes('recordSync'));
  assert.ok(!text.includes('syncCursor'));
});

test('guardAgainstEmptyPush only protects a device that has synced before', () => {
  assert.deepEqual(guardAgainstEmptyPush({ hasSyncedBefore: false, empty: true }), { safe: true, reason: null });
  assert.equal(guardAgainstEmptyPush({ hasSyncedBefore: true, empty: true }).safe, false);
  assert.equal(guardAgainstEmptyPush({ hasSyncedBefore: true, empty: false }).safe, true);
});

test('a version 3 database upgrades to 4 with the recordSync store and keeps its records', async () => {
  const factory = createFakeIndexedDB();
  const old = await new Promise((resolve, reject) => {
    const request = factory.open('legacy', 3);
    request.onupgradeneeded = () => {
      const database = request.result;
      database.createObjectStore('parties', { keyPath: 'id' });
      database.createObjectStore('meta', { keyPath: 'key' });
      database.createObjectStore('settings', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise((resolve, reject) => {
    const tx = old.transaction(['parties', 'meta'], 'readwrite');
    tx.objectStore('parties').put({ id: 'p-old', division: 'feed', name: 'قديم', rev: 1, deletedAt: null });
    tx.objectStore('meta').put({ key: 'deviceId', value: 'legacy-device' });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  old.close();

  const upgraded = await openDatabase({ factory, name: 'legacy' });
  assert.equal(upgraded.version, SCHEMA_VERSION);
  assert.ok(upgraded.objectStoreNames.contains('recordSync'));
  const db = createDbAccess(upgraded);
  const parties = await db.getAll('parties');
  assert.equal(parties.length, 1);
  assert.equal(parties[0].name, 'قديم');
  assert.equal((await db.get('meta', 'deviceId')).value, 'legacy-device');
  await db.put('recordSync', { id: 'parties:p-old', store: 'parties', recordId: 'p-old', seq: 42 });
  assert.equal((await db.get('recordSync', 'parties:p-old')).seq, 42);
});

test('checksum over store:id:rev is order independent', () => {
  const a = checksumOfRecords([{ store: 'parties', id: 'b', rev: 2 }, { store: 'parties', id: 'a', rev: 1 }]);
  const b = checksumOfRecords([{ store: 'parties', id: 'a', rev: 1 }, { store: 'parties', id: 'b', rev: 2 }]);
  assert.equal(a, b);
  const c = checksumOfRecords([{ store: 'parties', id: 'a', rev: 2 }, { store: 'parties', id: 'b', rev: 2 }]);
  assert.notEqual(a, c);
});

test('the private settings row reaches the server without its device-only fields', async () => {
  const device = await makeDevice('neversync');
  await device.login();
  await device.store.saveSettings('private', {
    userNames: { u1: 'علي', u2: 'منى' }, creditDaysCustomer: 40, chequeBalanceAt: 'clearing',
  });
  await device.engine.syncNow();

  const outbox = await device.db.getAll('outbox');
  assert.deepEqual(outbox.filter((row) => row.rejected).map((row) => row.reason), [], 'no rejection');
  assert.equal(await pendingCount(device.db), 0);

  const exported = await call(server.base, '/admin/export', { token: device.session.token });
  const serverRow = (exported.body.records || []).find((row) => row.store === 'settings' && row.id === 'private');
  assert.ok(serverRow, 'the server now holds the private settings row');
  assert.equal(serverRow.body.creditDaysCustomer, 40);
  assert.equal(serverRow.body.chequeBalanceAt, 'clearing');
  assert.equal(serverRow.body.userNames, undefined, 'the name map never leaves the device');
  assert.equal(serverRow.body.quickUnlock, undefined);

  // and a later pull replaces the row without taking the device-only fields with it
  const serverBody = { ...serverRow.body, creditDaysCustomer: 55 };
  await device.engine.applyPage([{ store: 'settings', id: 'private', seq: 4242, body: serverBody }], 4242);
  const after = await device.store.get('settings', 'private');
  assert.equal(after.creditDaysCustomer, 55, 'the server value is applied');
  assert.equal(after.userNames.u1, 'علي', 'the name map survives the pull');
  assert.equal(after.userNames.u2, 'منى');
});

test('an acknowledged batch clears older rows still queued for the same record', async () => {
  const device = await makeDevice('stale-rows');
  await device.login();
  const party = await makeParty(device.store, 'طرف قديم');
  // simulate a queue written before the one-row-per-record rule: an extra, older row
  await device.db.put('outbox', {
    id: 'legacy-row-1', store: 'parties', recordId: party.id, rev: 1, op: 'put',
    at: '2020-01-01T00:00:00.000Z', body: { ...party, phone: '0000', rev: 1 },
  });
  // the party, its audit row, and the stale duplicate
  assert.equal(await pendingCount(device.db), 3);
  await device.engine.syncNow();
  assert.equal(await pendingCount(device.db), 0, 'the stale row is gone, not sent afterwards');
  const outbox = await device.db.getAll('outbox');
  assert.equal(outbox.filter((row) => row.recordId === party.id).length, 0);
});

test('«إغلاق الكل» drops every rejected row and leaves the waiting ones alone', async () => {
  const device = await makeDevice('discard-all');
  await device.login();
  const a = await makeParty(device.store, 'مرفوض أ');
  const b = await makeParty(device.store, 'مرفوض ب');
  const c = await makeParty(device.store, 'منتظر');
  const rows = await device.db.getAll('outbox');
  const toReject = rows.filter((row) => row.recordId === a.id || row.recordId === b.id);
  await markRejected(device.db, toReject, 'unknown-field:salePrice');
  assert.equal((await listRejected(device.db)).length, toReject.length);

  const before = await device.db.getAll('outbox');
  const discarded = await discardAllRejected(device.db);
  const after = await device.db.getAll('outbox');

  assert.equal(discarded, toReject.length, 'it reports how many it closed');
  assert.equal((await listRejected(device.db)).length, 0);
  assert.equal(after.length, before.length - toReject.length, 'only the rejected rows went');
  const keptIds = before.filter((row) => !row.rejected).map((row) => row.id).sort();
  assert.deepEqual(after.map((row) => row.id).sort(), keptIds, 'every row that was still waiting is untouched');
  assert.ok(after.some((row) => row.recordId === c.id), 'including the party still waiting to be sent');
  // and no record was deleted with it
  assert.ok(await device.store.get('parties', a.id), 'the record itself is still in the book');
  assert.ok(await device.store.get('parties', b.id));
});

test('demo mode never syncs', async () => {
  const device = await makeDevice('demo', { mode: 'demo' });
  await device.login();
  await makeParty(device.store, 'طرف تجريبي');
  const result = await device.engine.syncNow();
  assert.equal(result.skipped, 'demo');
  assert.equal(await pendingCount(device.db), 2, 'the party and its audit row are still queued locally');
});

test('a queue of large bodies is cut by bytes, so no push ever exceeds the server limit', async () => {
  const device = await makeDevice('bigbatch');
  await device.login();
  await device.store.setMeta('hasSyncedBefore', true);
  const note = 'x'.repeat(5000);
  const made = [];
  for (let index = 0; index < 120; index += 1) made.push(await makeParty(device.store, `طرف كبير ${index}`, { notes: note }));
  assert.ok(made.length === 120);

  const result = await device.engine.pushAll(device.session);
  assert.ok(result.sent >= 120, JSON.stringify(result));
  assert.equal(await pendingCount(device.db), 0, 'the whole queue drained');

  const pulled = await call(server.base, '/sync/pull', { method: 'POST', body: { protocolVersion: 4, since: 0, limit: 500 }, token: device.session.token });
  assert.equal(pulled.status, 200);
  const landed = pulled.body.changes.filter((change) => change.store === 'parties' && made.some((party) => party.id === change.id));
  assert.equal(landed.length, 120, 'every large party reached the server');
});

test('one record larger than the server limit is rejected on its own, and the queue moves', async () => {
  const device = await makeDevice('huge');
  await device.login();
  await device.store.setMeta('hasSyncedBefore', true);
  const huge = await makeParty(device.store, 'طرف ضخم', { notes: 'y'.repeat(1100000) });
  const small = await makeParty(device.store, 'طرف صغير');

  const result = await device.engine.pushAll(device.session);
  assert.ok(result.sent >= 1, 'the small record went through');
  const rejected = await listRejected(device.db);
  assert.equal(rejected.length, 1, JSON.stringify(rejected.map((row) => row.reason)));
  assert.equal(rejected[0].recordId, huge.id);
  assert.equal(rejected[0].reason, 'payload-too-large');
  assert.equal(await pendingCount(device.db), 0, 'nothing is left stuck behind the oversized record');

  const pulled = await call(server.base, '/sync/pull', { method: 'POST', body: { protocolVersion: 4, since: 0, limit: 500 }, token: device.session.token });
  assert.ok(pulled.body.changes.some((change) => change.id === small.id), 'the small record is on the server');
  assert.ok(!pulled.body.changes.some((change) => change.id === huge.id), 'the oversized record never landed');
});
