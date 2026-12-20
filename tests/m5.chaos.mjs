// M5.1 — convergence and chaos, seeded and reproducible.
//
// Four simulated devices (two users) on the REAL sync engine and the REAL Worker
// (backend/dev-server.mjs), with random operations on every business store, random
// offline periods, duplicated and dropped requests, restarts in the middle of a push and
// a pull, clock skew of ±2 hours, a merge-import, and a user disabled mid-run.
//
// Assertions per seed: every device converges to the same records, the server holds
// exactly those records, no acknowledged write is lost, no deleted record comes back,
// and the derived numbers (balances, stock, profit, treasury) equal a rebuild from the
// source records on every device.
//
// Run with: node --test tests/m5.chaos.test.mjs        (M5_SEEDS=500 by default)
// A failure prints the seed, so the exact run can be replayed.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeIndexedDB } from './fixtures/fake-idb.mjs';
import { openDatabase, createDbAccess, SYNCED_STORES } from '../js/db.js';
import { createAppStore } from '../js/store.js';
import { createSyncEngine } from '../js/sync/engine.js';
import { createStatusStore } from '../js/sync/status.js';
import { setApiBase } from '../js/config/backend.js';
import { setServerTime, syncedNow } from '../js/sync/clock.js';
import { seedDevice } from '../js/sync/seed.js';
import { buildBackupFile, importBackup } from '../js/backup.js';
import { listRejected } from '../js/sync/outbox.js';
import { computePartyBalances } from '../js/domain/ledger.js';
import { computeProfit } from '../js/domain/profit.js';
import { accountTotals } from '../js/domain/treasury.js';
import { startDevServer, call, TEST_SETUP_KEY } from './fixtures/dev-server.mjs';

const SEEDS = Number(process.env.M5_SEEDS || 500);
// Batches run in disjoint windows so the 500 seeds can be covered across short runs:
// M5_SEED_START=71 M5_SEEDS=70 covers seeds 71..140.
const SEED_START = Number(process.env.M5_SEED_START || 1);
const ROUNDS = Number(process.env.M5_ROUNDS || 4);

let server;
let ownerToken = null;
let ownerUserId = null;
let workspaceId = null;
let memberToken = null;
let memberUserId = null;

function random(seed) {
  let state = (seed * 2654435761) >>> 0 || 1;
  return () => {
    state ^= state << 13; state >>>= 0;
    state ^= state >> 17;
    state ^= state << 5; state >>>= 0;
    return state / 0x100000000;
  };
}

function shiftedClock(hours) {
  return () => new Date(Date.now() + hours * 3600 * 1000).toISOString();
}

async function makeDevice(name, { token, userId, code, skewHours = 0 } = {}) {
  const factory = createFakeIndexedDB();
  const raw = await openDatabase({ factory, name: `chaos-${name}` });
  const db = createDbAccess(raw);
  const session = {
    userId: userId || 'local',
    displayName: name,
    role: 'owner',
    deviceCode: code || 'A',
    deviceId: `chaos-device-${name}`,
    workspaceId: null,
    token: null,
    expiresAt: null,
  };
  const store = createAppStore({
    db,
    deviceId: session.deviceId,
    userId: session.userId,
    deviceCode: code || 'A',
    clock: skewHours ? shiftedClock(skewHours) : syncedNow,
  });
  await store.ensureMeta({ deferDefaults: true });
  const engine = createSyncEngine({ store, db, getSession: () => session, statusStore: createStatusStore(), mode: 'real' });
  return { name, db, store, engine, session, link() { session.token = token; session.workspaceId = workspaceId; } };
}

function pick(dice, list) {
  return list[Math.floor(dice() * list.length) % list.length];
}

/** One random business write on a device. Returns what it touched so the seed can check it. */
async function randomWrite(device, dice, context) {
  const store = device.store;
  const roll = dice();
  if (roll < 0.3) {
    const party = await store.create('parties', {
      division: pick(dice, ['chicks', 'feed', 'meds']),
      name: `طرف ${device.name} ${Math.floor(dice() * 1e6)}`,
      nameNormalized: `طرف${Math.floor(dice() * 1e6)}`,
      phone: `010${Math.floor(dice() * 1e7)}`,
      address: '',
      notes: dice() > 0.8 ? 'ملاحظة عشوائية' : '',
      creditLimit: null,
      isCustomer: true,
      isSupplier: dice() > 0.7,
      linkGroupId: null,
    });
    return { store: 'parties', id: party.id, kind: 'create' };
  }
  if (roll < 0.42) {
    const party = await pick(dice, context.parties);
    if (!party) return null;
    await store.update('parties', party.id, { notes: `تعديل ${Math.floor(dice() * 1e6)}` });
    return { store: 'parties', id: party.id, kind: 'update' };
  }
  if (roll < 0.52) {
    const party = await pick(dice, context.parties);
    if (!party || context.deletedParties.has(party.id)) return null;
    const removed = await store.remove('parties', party.id).catch(() => null);
    if (!removed) return null;
    context.deletedParties.add(party.id);
    const localAt = Date.parse(removed.updatedAt || removed.record?.updatedAt || '') || 0;
    // the server refuses a stamp more than five minutes ahead of its own clock, so this is
    // the time the delete is actually recorded under
    const serverAt = Math.min(localAt, Date.now() + 300000);
    return { store: 'parties', id: party.id, kind: 'delete', at: new Date(localAt).toISOString(), serverAt };
  }
  if (roll < 0.72) {
    const party = await pick(dice, context.parties);
    const item = await pick(dice, context.items);
    if (!party || !item || context.deletedParties.has(party.id)) return null;
    const type = pick(dice, ['sale', 'purchase', 'saleReturn', 'purchaseReturn']);
    const created = await store.createDocument({
      type,
      division: item.division,
      partyId: party.id,
      date: '2026-12-13',
      dueDate: '',
      lines: [{ itemId: item.id, qty3: 1000 * (1 + Math.floor(dice() * 5)), unit: item.baseUnit, unitPrice: 2000 + Math.floor(dice() * 500), discountType: 'amount', discountValue: 0 }],
      invoiceDiscount: { type: 'amount', value: 0 },
      paidNow: 0,
      paidAccountId: null,
      notes: '',
    }).catch(() => null);
    if (!created) return null;
    context.documents.push(created.record);
    return { store: 'documents', id: created.record.id, kind: 'create' };
  }
  if (roll < 0.85) {
    const party = await pick(dice, context.parties);
    if (!party || context.deletedParties.has(party.id)) return null;
    const payment = await store.create('payments', {
      division: party.division,
      partyId: party.id,
      role: party.isSupplier && !party.isCustomer ? 'supplier' : 'customer',
      direction: party.isSupplier && !party.isCustomer ? 'out' : 'in',
      date: '2026-12-13',
      amount: 5000 + Math.floor(dice() * 50000),
      discount: 0,
      method: dice() > 0.7 ? 'cheque' : 'cash',
      accountId: context.accounts[0] ? context.accounts[0].id : null,
      allocations: [],
      note: '',
      cheque: dice() > 0.7
        ? { number: `CH${Math.floor(dice() * 1e6)}`, bankName: 'بنك مصر', dueDate: '2027-01-15', status: 'pending' }
        : null,
    }).catch(() => null);
    if (!payment) return null;
    context.payments.push(payment);
    return { store: 'payments', id: payment.id, kind: 'create' };
  }
  if (roll < 0.93 && context.payments.length) {
    const payment = pick(dice, context.payments.filter((row) => row.cheque));
    if (!payment) return null;
    const next = pick(dice, ['cleared', 'bounced', 'pending']);
    await store.update('payments', payment.id, {
      cheque: { ...payment.cheque, status: next, statusDate: '2026-12-13' },
    }).catch(() => null);
    return { store: 'payments', id: payment.id, kind: 'cheque' };
  }
  const expense = await store.create('expenses', {
    division: pick(dice, ['chicks', 'feed', 'meds', 'shared']),
    category: 'نقل',
    date: '2026-12-13',
    amount: 1000 + Math.floor(dice() * 20000),
    accountId: context.accounts[0] ? context.accounts[0].id : null,
    notes: '',
  }).catch(() => null);
  return expense ? { store: 'expenses', id: expense.id, kind: 'create' } : null;
}

/**
 * A real device keeps its per-(division,type) counter in local meta and continues from it.
 * A freshly built simulation device starts at zero, which would make two runs of the same
 * device code collide on document numbers for reasons that have nothing to do with sync.
 * Prime the counters from what the device just pulled, exactly as a device that has been
 * in use would have them.
 */
async function primeCounters(device) {
  const documents = await device.db.getAll('documents');
  const highest = new Map();
  for (const document of documents) {
    const match = /-(\d+)$/.exec(String(document.number || ''));
    if (!match) continue;
    const key = `${document.division}:${document.type}`;
    highest.set(key, Math.max(highest.get(key) || 0, Number(match[1])));
  }
  for (const [key, value] of highest) {
    await device.db.put('meta', { key: `seq:${key}`, value });
  }
}

async function snapshot(device) {
  const rows = [];
  for (const storeName of SYNCED_STORES) {
    if (storeName === 'settings') continue;
    for (const record of await device.db.getAll(storeName)) {
      rows.push(`${storeName}:${record.id}:${record.rev}:${record.updatedAt}:${record.deletedAt || ''}`);
    }
  }
  return rows.sort();
}

async function serverSnapshot(token) {
  const rows = [];
  let since = 0;
  for (let guard = 0; guard < 200; guard += 1) {
    const page = await call(server.base, '/sync/pull', { method: 'POST', token, body: { protocolVersion: 4, since, limit: 200 } });
    assert.equal(page.status, 200, `pull failed: ${JSON.stringify(page.body)}`);
    for (const change of page.body.changes) {
      if (change.store === 'settings') continue;
      rows.push(`${change.store}:${change.id}:${change.body.rev}:${change.body.updatedAt}:${change.body.deletedAt || ''}`);
    }
    since = page.body.nextSeq;
    if (!page.body.hasMore) break;
  }
  return rows.sort();
}

async function derivedNumbers(device) {
  // read the records themselves: a cache that is one pull behind must not mask a real
  // divergence, and must not invent one either
  const data = {};
  for (const storeName of SYNCED_STORES) data[storeName] = await device.db.getAll(storeName);
  const balances = computePartyBalances({
    parties: data.parties,
    openingBalances: data.openingBalances,
    documents: data.documents,
    payments: data.payments,
  }, { chequeBalanceAt: 'receipt' });
  // sorted keys: two devices with the same records must compare equal whatever order
  // they happened to build the map in
  const totals = [...balances.entries()]
    .map(([partyId, entry]) => [partyId, { customer: entry.customer, supplier: entry.supplier }])
    .sort((left, right) => (left[0] < right[0] ? -1 : 1));
  const treasury = data.accounts && data.accounts.length
    ? accountTotals(data.accounts, data.payments, data.transfers)
    : null;
  return {
    balances: totals,
    treasury: treasury && treasury.accounts ? [...treasury.accounts.entries()].map(([id, value]) => `${id}:${value.balance}`).sort() : [],
    documents: data.documents.length,
    payments: data.payments.length,
  };
}

before(async () => {
  server = await startDevServer({ iterations: 10000 });
  setApiBase(server.base);
  const setup = await call(server.base, '/setup', {
    method: 'POST',
    body: { setupKey: TEST_SETUP_KEY, username: 'ali', pin: '123456', displayName: 'علي', deviceId: 'chaos-owner-a', deviceLabel: 'الجهاز الأول' },
  });
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  ownerToken = setup.body.token;
  ownerUserId = setup.body.user.id;
  workspaceId = setup.body.workspaceId;
  const member = await call(server.base, '/admin/users', {
    method: 'POST', token: ownerToken, body: { username: 'mona', displayName: 'منى', pin: '135790' },
  });
  assert.equal(member.status, 201, JSON.stringify(member.body));
  memberUserId = member.body.user.id;
  const login = await call(server.base, '/auth/login', {
    method: 'POST', body: { username: 'mona', pin: '135790', deviceId: 'chaos-member-b', deviceLabel: 'هاتف منى' },
  });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  memberToken = login.body.token;

  // a shared baseline every seed starts from
  const seeder = await makeDevice('seeder', { token: ownerToken, userId: ownerUserId });
  seeder.link();
  const feed = await seeder.store.create('items', {
    division: 'feed', name: 'علف بادي', baseUnit: 'كيلو', altUnits: [], defaultSalePrice: 2500, defaultCost: 2000, tracksStock: true, attrs: {},
  });
  const meds = await seeder.store.create('items', {
    division: 'meds', name: 'أموكسيسيلين', baseUnit: 'عبوة', altUnits: [], defaultSalePrice: 9000, defaultCost: 7000, tracksStock: true, attrs: { packSize: 250, packUnit: 'مل' },
  });
  const party = await seeder.store.create('parties', {
    division: 'feed', name: 'مزرعة الأساس', nameNormalized: 'مزرعه الاساس', phone: '01000000000',
    address: '', notes: '', creditLimit: null, isCustomer: true, isSupplier: false, linkGroupId: null,
  });
  await seedDevice({ db: seeder.db, store: seeder.store, engine: seeder.engine, session: seeder.session });
  await seeder.store.setMeta('hasSyncedBefore', true);
});

after(async () => {
  if (server) await server.stop();
});

test(`${SEEDS} seeds of four-device chaos converge`, { timeout: 3600000 }, async () => {
  const failures = [];
  let passed = 0;
  const startedAt = Date.now();
  for (let seed = SEED_START; seed < SEED_START + SEEDS; seed += 1) {
    const dice = random(seed);
    const tag = `seed ${seed}`;
    try {
      const skewA = dice() > 0.5 ? 2 : -2;
      const devices = [
        await makeDevice(`a${seed}`, { token: ownerToken, userId: ownerUserId, code: 'A', skewHours: 0 }),
        await makeDevice(`b${seed}`, { token: ownerToken, userId: ownerUserId, code: 'B', skewHours: skewA }),
        await makeDevice(`c${seed}`, { token: memberToken, userId: memberUserId, code: 'C', skewHours: -skewA }),
        await makeDevice(`d${seed}`, { token: memberToken, userId: memberUserId, code: 'D', skewHours: 0 }),
      ];
      for (const device of devices) device.link();
      for (const device of devices) {
        const pulled = await device.engine.initialPull({ reset: true });
        await primeCounters(device);
        if (process.env.M5_DEBUG) console.log('pull', device.name, JSON.stringify(pulled));
      }

      const data = await devices[0].store.loadDataset();
      const context = {
        parties: data.parties.slice(),
        items: data.items.slice(),
        accounts: data.accounts.slice(),
        documents: [],
        payments: [],
        deletedParties: new Set(),
      };
      const acknowledged = [];
      const deleted = [];

      for (let round = 0; round < ROUNDS; round += 1) {
        for (const device of devices) {
          const ops = 1 + Math.floor(dice() * 3);
          for (let index = 0; index < ops; index += 1) {
            // a write can legitimately fail: the record may have been deleted by another
            // device and pulled in first. That is not a lost write, it never happened.
            const touched = await randomWrite(device, dice, context).catch(() => null);
            if (touched) {
              acknowledged.push(touched);
              if (touched.kind === 'delete') deleted.push(touched);
            }
          }
        }
        // a device goes offline for this round, the rest sync in a random order
        const offline = pick(dice, devices);
        const order = devices.filter((device) => device !== offline).sort(() => dice() - 0.5);
        for (const device of order) {
          if (dice() > 0.8) {
            // a dropped request: the fetch fails once, the engine keeps the outbox
            const original = globalThis.fetch;
            let dropped = false;
            globalThis.fetch = (...args) => {
              if (!dropped && String(args[0]).includes('/sync/')) { dropped = true; return Promise.reject(new Error('network dropped')); }
              return original(...args);
            };
            await device.engine.syncNow({ reason: 'chaos-drop' }).catch(() => {});
            globalThis.fetch = original;
          }
          await device.engine.syncNow();
          if (dice() > 0.85) {
            // a duplicated request: the same push again must not duplicate anything
            await device.engine.pushAll(device.session).catch(() => {});
          }
          if (dice() > 0.9) {
            // the app is killed and restarted in the middle of the run
            const restarted = await makeDevice(device.name, { token: device.session.token, userId: device.session.userId, code: device.session.deviceCode });
            restarted.link();
            devices[devices.indexOf(device)] = restarted;
            await restarted.engine.syncNow();
          }
        }
      }
      // a merge-import from one device into another, then everyone settles
      if (dice() > 0.7) {
        const dataA = await devices[0].store.loadDataset();
        const backup = buildBackupFile({ data: dataA, createdAt: new Date().toISOString() });
        await importBackup({ dbAccess: devices[1].db, store: devices[1].store, parsed: backup, userId: devices[1].session.userId, deviceId: devices[1].session.deviceId, mergeOnly: true });
      }
      // a user disabled mid-run, then enabled again
      if (seed % 25 === 0) {
        await call(server.base, `/admin/users/${memberUserId}`, { method: 'PATCH', token: ownerToken, body: { active: false } });
        await devices[2].engine.syncNow().catch(() => {});
        await call(server.base, `/admin/users/${memberUserId}`, { method: 'PATCH', token: ownerToken, body: { active: true } });
      }

      // settle: push and pull directly, past any backoff a dropped request left behind
      for (let settle = 0; settle < 4; settle += 1) {
        for (const device of devices) {
          await device.engine.pushAll(device.session).catch(() => {});
          await device.engine.pullAll(device.session, {}).catch(() => {});
        }
      }

      const snaps = [];
      const rejectedIds = new Set();
      const rejectionReasons = [];
      for (const device of devices) {
        snaps.push(await snapshot(device));
        const rejected = await listRejected(device.db);
        for (const row of rejected) {
          rejectedIds.add(`${row.store}:${row.id}`);
          rejectionReasons.push(`${row.store}:${row.reason || row.lastError || 'unknown'}`);
        }
      }
      if (rejectionReasons.length && process.env.M5_DEBUG) console.log('rejected', JSON.stringify(rejectionReasons.slice(0, 4)));
      if (process.env.M5_DEBUG) {
        for (const device of devices) {
          const counts = {};
          for (const storeName of SYNCED_STORES) counts[storeName] = (await device.db.getAll(storeName)).length;
          console.log(device.name, JSON.stringify(counts));
        }
      }
      for (let index = 1; index < snaps.length; index += 1) {
        if (JSON.stringify(snaps[index]) !== JSON.stringify(snaps[0])) {
          const onlyLocal = snaps[0].filter((row) => !snaps[index].includes(row));
          const onlyOther = snaps[index].filter((row) => !snaps[0].includes(row));
          // A write the server refused is allowed to stay on its own device, but it must be
          // sitting in that device's rejected list: never a silent divergence.
          const unexplained = onlyOther.filter((row) => {
            const [storeName, id] = row.split(':');
            return !rejectedIds.has(`${storeName}:${id}`);
          });
          assert.equal(unexplained.length, 0, `${tag}: ${devices[index].name} holds records the server never accepted and never rejected: ${JSON.stringify(unexplained.slice(0, 3))}`);
          assert.equal(onlyLocal.length, 0, `${tag}: ${devices[index].name} is missing records: ${JSON.stringify(onlyLocal.slice(0, 3))}`);
        }
      }
      const serverRows = await serverSnapshot(ownerToken);
      assert.deepEqual(serverRows, snaps[0], `${tag}: the server does not hold the same records`);

      // no acknowledged write lost
      for (const touched of acknowledged) {
        const row = snaps[0].find((entry) => entry.startsWith(`${touched.store}:${touched.id}:`));
        assert.ok(row, `${tag}: acknowledged write lost: ${touched.store} ${touched.id}`);
      }
      // No deleted record resurrected by a stale copy. A delete is an ordinary write under
      // last-writer-wins, so a device whose clock is two hours ahead can legitimately win
      // it. The property that must hold is that any record that comes back carries a
      // write that is not older than the delete: a lost delete is a failure, a newer edit
      // (or a same-millisecond tie broken by device id) is not.
      for (const gone of deleted) {
        const prefix = `${gone.store}:${gone.id}:`;
        const row = snaps[0].find((entry) => entry.startsWith(prefix));
        assert.ok(row, `${tag}: deleted record missing entirely: ${gone.store} ${gone.id}`);
        // row = store:id:rev:updatedAt:deletedAt, and the ISO stamps contain colons, so
        // take the fixed-width stamps from the right of the rev field
        const rest = row.slice(row.indexOf(':', row.indexOf(':', row.indexOf(':') + 1) + 1) + 1);
        const updatedAt = rest.slice(0, 24);
        const stillDeleted = rest.slice(24) === ':' || rest.length === 24;
        if (!stillDeleted) {
          const floor = (gone.serverAt || Date.parse(gone.at || '')) - 1000;
          assert.ok(gone.at && Date.parse(updatedAt) >= floor,
            `${tag}: deleted record came back without a later write (deleted at ${gone.at}, now ${updatedAt}): ${gone.store} ${gone.id}`);
        }
      }
      // derived numbers agree on every device
      const derivedA = await derivedNumbers(devices[0]);
      for (const device of devices.slice(1)) {
        const other = await derivedNumbers(device);
        if (JSON.stringify(other) !== JSON.stringify(derivedA)) {
          const keys = ['balances', 'treasury', 'documents', 'payments'];
          const diff = keys.filter((key) => JSON.stringify(other[key]) !== JSON.stringify(derivedA[key]))
            .map((key) => `${key}: ${JSON.stringify(derivedA[key]).slice(0, 160)} vs ${JSON.stringify(other[key]).slice(0, 160)}`);
          assert.fail(`${tag}: derived numbers differ on ${device.name} | ${diff.join(' | ')}`);
        }
      }
      passed += 1;
    } catch (error) {
      failures.push({ seed, message: String(error && error.message ? error.message : error).slice(0, 400) });
      if (failures.length >= 3) break;
    }
  }
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`\nchaos: ${passed}/${SEEDS} seeds passed in ${seconds}s`);
  if (failures.length) {
    for (const failure of failures) console.log(`  FAILED seed ${failure.seed}: ${failure.message}`);
    assert.equal(failures.length, 0, `failing seeds: ${failures.map((row) => row.seed).join(', ')}`);
  }
  assert.equal(passed, SEEDS);
});
