// 3.3.15 sync/server group — audit items 2.2–2.7 (pre-linking):
// 2.2 refuseOversoldSales reads only affected items/documents,
// 2.3 push_batches inside the same DB.batch + concurrent duplicate number,
// 2.4 outbox rev-first ordering, 2.5 markSent/markRejected by key only,
// 2.6 pairing button with a configured apiBase, 2.7 light housekeeping.
// Worker tests run the real backend/worker.js on the real schema over HTTP,
// like tests/backend.worker.test.mjs.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { listPending, markSent, markRejected } from '../js/sync/outbox.js';
import { startDevServer, call } from './fixtures/dev-server.mjs';

/* ---------------------------------------------------------- 2.4 + 2.5 outbox */

function fakeOutboxDb(rows) {
  const map = new Map(rows.map((row) => [row.id, { ...row }]));
  const counts = { getAll: 0, get: 0 };
  const db = {
    map,
    counts,
    async getAll() {
      counts.getAll += 1;
      return [...map.values()];
    },
    async tx(_stores, _mode, fn) {
      const tx = {
        async get(_store, key) {
          counts.get += 1;
          return map.get(key);
        },
        async put(_store, row) {
          map.set(row.id, row);
        },
        async remove(_store, key) {
          map.delete(key);
        },
        async getAll() {
          counts.getAll += 1;
          return [...map.values()];
        },
      };
      return fn(tx);
    },
  };
  return db;
}

const queueRow = (recordId, rev, at, extra = {}) => ({
  id: `parties\u0000${recordId}`,
  store: 'parties',
  recordId,
  rev,
  op: 'put',
  at,
  body: { id: recordId, rev },
  ...extra,
});

test('2.4 listPending picks the higher rev first, at only as tiebreak', async () => {
  const sameMs = '2026-12-22T00:00:00.000Z';
  // Two edits in the same millisecond, older listed last: rev 2 must win.
  const db1 = fakeOutboxDb([
    { ...queueRow('p1', 2, sameMs), id: 'legacy-2' },
    { ...queueRow('p1', 1, sameMs), id: 'legacy-1' },
  ]);
  const pending1 = await listPending(db1);
  assert.equal(pending1.length, 1);
  assert.equal(pending1[0].rev, 2);

  // A higher rev with an earlier stamp still beats a lower rev stamped later.
  const db2 = fakeOutboxDb([
    { ...queueRow('p1', 1, '2026-12-22T00:00:09.000Z'), id: 'legacy-1' },
    { ...queueRow('p1', 3, '2026-12-22T00:00:01.000Z'), id: 'legacy-3' },
  ]);
  const pending2 = await listPending(db2);
  assert.equal(pending2.length, 1);
  assert.equal(pending2[0].rev, 3);
});

test('2.5 markSent reads only the sent rows by key, rev comparison kept', async () => {
  const rows = [];
  for (let index = 0; index < 500; index += 1) {
    rows.push(queueRow(`bulk-${index}`, 1, '2026-12-22T00:00:00.000Z'));
  }
  rows.push(queueRow('sent-ok', 2, '2026-12-22T00:00:00.000Z'));
  rows.push(queueRow('edited-in-flight', 5, '2026-12-22T00:00:00.000Z'));
  rows.push(queueRow('rejected-row', 1, '2026-12-22T00:00:00.000Z', { rejected: true, reason: 'x' }));
  const db = fakeOutboxDb(rows);

  await markSent(db, [
    queueRow('sent-ok', 2, '2026-12-22T00:00:00.000Z'),
    queueRow('edited-in-flight', 3, '2026-12-22T00:00:00.000Z'), // rev 5 landed during flight
    queueRow('rejected-row', 1, '2026-12-22T00:00:00.000Z'),
  ]);

  assert.equal(db.counts.getAll, 0, 'markSent must not read the whole queue');
  assert.equal(db.counts.get, 3, 'one keyed read per sent row');
  assert.equal(db.map.has('parties\u0000sent-ok'), false);
  assert.equal(db.map.has('parties\u0000edited-in-flight'), true, 'newer rev stays queued');
  assert.equal(db.map.has('parties\u0000rejected-row'), true, 'rejected rows are not acknowledged away');
  assert.equal(db.map.size, 502, 'unrelated queue rows untouched');
});

test('2.5 markSent also clears a legacy duplicate row for the same record, by key', async () => {
  const db = fakeOutboxDb([
    { ...queueRow('p1', 1, '2020-01-01T00:00:00.000Z'), id: 'legacy-row-1' },
    queueRow('p1', 2, '2026-12-22T00:00:00.000Z'),
    queueRow('other', 1, '2026-12-22T00:00:00.000Z'),
  ]);
  const pending = await listPending(db);
  const sent = pending.find((row) => row.recordId === 'p1');
  assert.equal(sent.rev, 2);
  assert.deepEqual(sent.supersededIds, ['legacy-row-1']);
  db.counts.getAll = 0;
  db.counts.get = 0;
  await markSent(db, [sent]);
  assert.equal(db.counts.getAll, 0, 'no whole-queue read to find the duplicate');
  assert.equal(db.map.has('legacy-row-1'), false, 'the stale row is gone, not sent afterwards');
  assert.equal(db.map.has('parties\u0000p1'), false);
  assert.equal(db.map.has('parties\u0000other'), true);
});

test('2.5 markRejected reads only the rejected rows by key, rev comparison kept', async () => {
  const db = fakeOutboxDb([
    queueRow('a', 2, '2026-12-22T00:00:00.000Z'),
    queueRow('b', 7, '2026-12-22T00:00:00.000Z'),
    queueRow('c', 1, '2026-12-22T00:00:00.000Z'),
  ]);
  await markRejected(db, [queueRow('a', 2, ''), queueRow('b', 3, '')], 'insufficient-stock');
  assert.equal(db.counts.getAll, 0, 'markRejected must not read the whole queue');
  assert.equal(db.map.get('parties\u0000a').rejected, true);
  assert.equal(db.map.get('parties\u0000a').reason, 'insufficient-stock');
  assert.equal(db.map.get('parties\u0000b').rejected, undefined, 'newer rev is not trapped as rejected');
  assert.equal(db.map.get('parties\u0000c').rejected, undefined);
});

/* ---------------------------------------------------------- 2.6 pairing button */

test('2.6 sync screen shows the pairing button for any configured apiBase', () => {
  const source = readFileSync(new URL('../js/ui/views/sync.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /pairingBase/, 'the button must not be tied to the default pairing address');
  assert.match(source, /session\.role === 'owner' && isSignedIn\(\) && apiBase\(\)/);
});

/* ---------------------------------------------------------- worker (2.2/2.3/2.7) */

let server;
let owner = null;
const CREATED_AT = new Date().toISOString();
const stamp = () => new Date().toISOString();

before(async () => {
  server = await startDevServer({ iterations: 10000 });
  const setup = await call(server.base, '/setup', {
    method: 'POST',
    body: {
      setupKey: server.setupKey, username: 'ali', displayName: 'علي', pin: '123456',
      deviceId: 'device-a', deviceLabel: 'الموبايل',
    },
  });
  assert.equal(setup.status, 200);
  owner = { token: setup.body.token, workspaceId: setup.body.workspaceId };
});

after(async () => {
  if (server) await server.stop();
});

function sqlite() {
  return new DatabaseSync(server.dbPath);
}

async function push(changes, batchId = `b315-${Math.random().toString(16).slice(2)}`) {
  return call(server.base, '/sync/push', {
    method: 'POST',
    token: owner.token,
    body: { protocolVersion: 4, batchId, workspaceId: owner.workspaceId, changes },
  });
}

function partyBody(id, overrides = {}) {
  return {
    id, division: 'feed', name: 'مزرعة النور', nameNormalized: 'مزرعه النور',
    phone: '01000000000', address: '', notes: '', creditLimit: null,
    isCustomer: true, isSupplier: false, linkGroupId: null,
    createdAt: CREATED_AT, updatedAt: stamp(), createdBy: 'user_owner',
    updatedBy: 'user_owner', deviceId: 'device-a', deletedAt: null, rev: 1,
    ...overrides,
  };
}

function itemBody(id, overrides = {}) {
  return {
    id, division: 'feed', name: `صنف ${id}`, nameNormalized: `صنف ${id}`, baseUnit: 'شيكارة',
    altUnits: [], defaultSalePrice: 1050, defaultCost: 975, minStock: 0,
    tracksStock: true, active: true, attrs: {},
    createdAt: CREATED_AT, updatedAt: stamp(), createdBy: 'user_owner',
    updatedBy: 'user_owner', deviceId: 'device-a', deletedAt: null, rev: 1,
    ...overrides,
  };
}

const line = (itemId, qty3) => [{
  itemId, index: 0, qty3, unit: 'شيكارة', unitPrice: 1050,
  discountType: 'amount', discountValue: 0, lotNo: '', expiry: '',
}];

function documentBody(id, number, overrides = {}) {
  return {
    id, division: 'feed', type: 'sale', number, date: '2026-12-12', dueDate: '',
    partyId: 'party-x', lines: line('item-a', 1000),
    invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0, paidAccountId: null,
    notes: '', sourceDocumentId: null, status: 'posted',
    createdAt: CREATED_AT, updatedAt: stamp(), createdBy: 'user_owner',
    updatedBy: 'user_owner', deviceId: 'device-a', deletedAt: null, rev: 1,
    ...overrides,
  };
}

const docChange = (body, extra = {}) => ({ store: 'documents', id: body.id, baseSeq: 0, deleted: false, body, ...extra });
const itemChange = (body) => ({ store: 'items', id: body.id, baseSeq: 0, deleted: false, body });
const partyChange = (body, extra = {}) => ({ store: 'parties', id: body.id, baseSeq: 0, deleted: false, body, ...extra });

// Must stay the first push of the file: housekeeping runs at most once an
// hour per isolate, so this is the push that carries it.
test('2.7 housekeeping drops push_batches older than 30 days and stale login_attempts', async () => {
  const day = 24 * 60 * 60 * 1000;
  const old = new Date(Date.now() - 31 * day).toISOString();
  const recent = new Date(Date.now() - 1 * day).toISOString();
  const future = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const handle = sqlite();
  const insertBatch = handle.prepare(
    'INSERT INTO push_batches (id, workspace_id, device_id, created_at, result) VALUES (?, ?, ?, ?, ?)',
  );
  insertBatch.run('batch-old', owner.workspaceId, 'device-a', old, '[]');
  insertBatch.run('batch-recent', owner.workspaceId, 'device-a', recent, '[]');
  const insertAttempt = handle.prepare(
    'INSERT INTO login_attempts (key, scope, failures, locked_until, last_at) VALUES (?, ?, ?, ?, ?)',
  );
  insertAttempt.run('user:stale', 'user', 9, old, old); // stale and no longer locking
  insertAttempt.run('user:recent', 'user', 9, recent, recent); // lock expired but failures still count
  insertAttempt.run('user:locked', 'user', 9, future, old); // still locking: never swept
  handle.close();

  const response = await push([partyChange(partyBody('party-cleanup'))]);
  assert.equal(response.status, 200);
  assert.equal(response.body.results[0].status, 'applied');

  const check = sqlite();
  const batches = check.prepare('SELECT id FROM push_batches ORDER BY id').all().map((row) => row.id);
  assert.ok(!batches.includes('batch-old'), 'push_batches older than 30 days are swept');
  assert.ok(batches.includes('batch-recent'), 'recent push_batches stay for replay');
  const attempts = check.prepare('SELECT key FROM login_attempts ORDER BY key').all().map((row) => row.key);
  assert.deepEqual(attempts, ['user:locked', 'user:recent']);
  check.close();
});

test('2.3 push_batches lands with the writes and replays the exact seqs', async () => {
  const changes = [partyChange(partyBody('party-replay-1')), partyChange(partyBody('party-replay-2'))];
  const first = await push(changes, 'batch-replay-315');
  assert.equal(first.status, 200);
  assert.equal(first.body.replay, false);
  assert.deepEqual(first.body.results.map((row) => row.status), ['applied', 'applied']);
  const seqs = first.body.results.map((row) => row.seq);
  assert.ok(seqs.every((seq) => Number.isInteger(seq) && seq > 0));
  assert.equal(seqs[1], seqs[0] + 1);

  // The replay row is already there, in the same commit as the records.
  const handle = sqlite();
  const stored = handle.prepare('SELECT result FROM push_batches WHERE id = ?').get('batch-replay-315');
  assert.ok(stored, 'push_batches row written with the batch');
  const parsed = JSON.parse(stored.result);
  assert.equal(parsed.v, 2);
  assert.equal(parsed.counter, seqs[1]);
  const recordCount = handle.prepare("SELECT COUNT(*) AS n FROM records WHERE store = 'parties' AND id LIKE 'party-replay-%'").get();
  handle.close();
  assert.equal(Number(recordCount.n), 2);

  const replay = await push(changes, 'batch-replay-315');
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replay, true);
  assert.deepEqual(replay.body.results.map((row) => row.seq), seqs, 'replay returns the originally assigned seqs');

  // An all-rejected batch is recorded and replayable too.
  const rejected = await push([{ store: 'nope', id: 'x', baseSeq: 0, deleted: false, body: { id: 'x' } }], 'batch-rejected-315');
  assert.equal(rejected.body.results[0].status, 'rejected');
  const rejectedReplay = await push([{ store: 'nope', id: 'x', baseSeq: 0, deleted: false, body: { id: 'x' } }], 'batch-rejected-315');
  assert.equal(rejectedReplay.body.replay, true);
  assert.equal(rejectedReplay.body.results[0].status, 'rejected');
  assert.equal(rejectedReplay.body.results[0].reason, rejected.body.results[0].reason);
});

test('2.3 replay keeps a conflict-lost row seq', async () => {
  const created = await push([partyChange(partyBody('party-conflict'))]);
  const seq = created.body.results[0].seq;
  const stale = partyBody('party-conflict', {
    phone: '0999', rev: 2, updatedAt: new Date(Date.now() - 60000).toISOString(),
  });
  const lost = await push([partyChange(stale)], 'batch-conflict-315');
  assert.equal(lost.body.results[0].status, 'conflict-lost');
  assert.equal(lost.body.results[0].seq, seq);
  const replay = await push([partyChange(stale)], 'batch-conflict-315');
  assert.equal(replay.body.replay, true);
  assert.equal(replay.body.results[0].status, 'conflict-lost');
  assert.equal(replay.body.results[0].seq, seq, 'conflict-lost seq survives storage and replay');
});

test('2.3 concurrent pushes with the same document number: one applied, one duplicate rejection, never 500', async () => {
  const seed = await push([
    itemChange(itemBody('item-race')),
    docChange(documentBody('buy-race', 'FD-P-A-3150', { type: 'purchase', date: '2026-12-10', lines: line('item-race', 100000) })),
  ]);
  assert.deepEqual(seed.body.results.map((row) => row.status), ['applied', 'applied']);

  for (let round = 0; round < 5; round += 1) {
    const number = `FD-S-A-315${round}`;
    const makeSale = (id) => [docChange(documentBody(id, number, { lines: line('item-race', 1000) }))];
    const [left, right] = await Promise.all([
      push(makeSale(`sell-race-${round}-a`)),
      push(makeSale(`sell-race-${round}-b`)),
    ]);
    assert.equal(left.status, 200, `round ${round} left`);
    assert.equal(right.status, 200, `round ${round} right`);
    const outcomes = [left.body.results[0], right.body.results[0]];
    assert.deepEqual(outcomes.map((row) => row.status).sort(), ['applied', 'rejected'], `round ${round}`);
    const rejected = outcomes.find((row) => row.status === 'rejected');
    assert.equal(rejected.reason, 'duplicate-document-number', `round ${round}`);
    assert.equal(rejected.seq, null);
    const handle = sqlite();
    const stored = handle.prepare(
      "SELECT COUNT(*) AS n FROM records WHERE store = 'documents' AND doc_number = ?",
    ).get(number);
    handle.close();
    assert.equal(Number(stored.n), 1, `round ${round}: exactly one document carries the number`);
  }
});

test('2.2 oversell check reads only affected documents; timeline and deleted rules unchanged', async (t) => {
  const seed = await push([
    itemChange(itemBody('item-a')),
    itemChange(itemBody('item-b')),
    itemChange(itemBody('item-c')),
    docChange(documentBody('buy-a', 'FD-P-A-3201', { type: 'purchase', date: '2026-12-10', lines: line('item-a', 10000) })),
    docChange(documentBody('buy-c', 'FD-P-A-3202', { type: 'purchase', date: '2026-12-10', lines: line('item-c', 10000) })),
    docChange(documentBody('sell-c', 'FD-S-A-3202', { lines: line('item-c', 10000) })),
  ]);
  assert.deepEqual(seed.body.results.map((row) => row.status), Array(6).fill('applied'));
  const buyCSeq = seed.body.results[4].seq;

  // Editing buy-c onto item-b would starve sell-c: the stored version's
  // item (item-c) must be part of the affected set even though the new
  // lines never mention it.
  const movedBuy = documentBody('buy-c', 'FD-P-A-3202', {
    type: 'purchase', date: '2026-12-10', lines: line('item-b', 10000), rev: 2,
    updatedAt: new Date(Date.now() + 5000).toISOString(),
  });
  const moved = await push([{ ...docChange(movedBuy), baseSeq: buyCSeq }]);
  assert.equal(moved.body.results[0].status, 'rejected');
  assert.equal(moved.body.results[0].reason, 'insufficient-stock');

  // A book full of documents for another item: 300 purchases of item-b.
  for (let batch = 0; batch < 2; batch += 1) {
    const changes = [];
    for (let index = 0; index < 150; index += 1) {
      const n = batch * 150 + index;
      changes.push(docChange(documentBody(`buy-b-${n}`, `FD-P-B-${4000 + n}`, {
        type: 'purchase', date: '2026-12-10', lines: line('item-b', 1000),
      })));
    }
    const seeded = await push(changes);
    assert.equal(seeded.status, 200);
    assert.ok(seeded.body.results.every((row) => row.status === 'applied'));
  }

  // Deleted documents are excluded in SQL: sell 5 of item-a, delete it,
  // and the full 10 must be sellable again — but never 11.
  const sell5 = await push([docChange(documentBody('sell-a-5', 'FD-S-A-3205', { date: '2026-12-11', lines: line('item-a', 5000) }))]);
  assert.equal(sell5.body.results[0].status, 'applied');
  const deletedAt = new Date(Date.now() + 1000).toISOString();
  const tombstone = documentBody('sell-a-5', 'FD-S-A-3205', {
    date: '2026-12-11', lines: line('item-a', 5000), rev: 2, deletedAt, updatedAt: deletedAt,
  });
  const deleted = await push([{ ...docChange(tombstone), baseSeq: sell5.body.results[0].seq, deleted: true }]);
  assert.equal(deleted.body.results[0].status, 'applied');

  // Measured read reduction for a push touching only item-a: documents the
  // old query returned (all of them) vs the filtered query's rows.
  const handle = sqlite();
  const total = handle.prepare(
    "SELECT COUNT(*) AS n FROM records WHERE workspace_id = ? AND store IN ('items', 'documents')",
  ).get(owner.workspaceId);
  const filtered = handle.prepare(
    "SELECT COUNT(*) AS n FROM records WHERE workspace_id = ? AND store = 'documents' "
      + 'AND deleted_at IS NULL AND instr(body, ?) > 0',
  ).get(owner.workspaceId, '"itemId":"item-a"');
  handle.close();
  t.diagnostic(`2.2 rows returned to Worker: old=${total.n} filtered=${filtered.n}`);
  assert.ok(Number(filtered.n) <= 5, `filtered read stays tiny, got ${filtered.n}`);
  assert.ok(Number(total.n) > 300, `book is large enough to matter, got ${total.n}`);

  const over = await push([docChange(documentBody('sell-a-11', 'FD-S-A-3211', { lines: line('item-a', 11000) }))]);
  assert.equal(over.body.results[0].status, 'rejected');
  assert.equal(over.body.results[0].reason, 'insufficient-stock');

  const exact = await push([docChange(documentBody('sell-a-10', 'FD-S-A-3210', { lines: line('item-a', 10000) }))]);
  assert.equal(exact.body.results[0].status, 'applied', 'deleted sale does not eat stock');

  const oneMore = await push([docChange(documentBody('sell-a-1', 'FD-S-A-3201', { lines: line('item-a', 1000) }))]);
  assert.equal(oneMore.body.results[0].reason, 'insufficient-stock');

  const unknown = await push([docChange(documentBody('sell-ghost', 'FD-S-A-3299', { lines: line('item-ghost', 1000) }))]);
  assert.equal(unknown.body.results[0].status, 'rejected');
  assert.equal(unknown.body.results[0].reason, 'unknown-item');

  // The full-book scan is gone from the source, not just bypassed.
  const workerSource = readFileSync(new URL('../backend/worker.js', import.meta.url), 'utf8');
  assert.doesNotMatch(workerSource, /store IN \('items', 'documents'\)/);
  assert.match(workerSource, /deleted_at IS NULL AND \(/);
  assert.match(workerSource, /instr\(body, \?\) > 0/);
});
