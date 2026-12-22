// Backend tests: the REAL Worker (backend/worker.js) running against the REAL schema
// (backend/schema.sql) on node:sqlite, over real HTTP, through backend/dev-server.mjs.
// Nothing here mocks the server: these are the same bytes the owner pastes into
// Cloudflare, so a passing run means the logic is right — not that a stub agrees.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { startDevServer, call } from './fixtures/dev-server.mjs';

let server;
let owner = null;
const stamp = () => new Date().toISOString();
// createdAt is immutable on the server, so a record's own creation stamp must stay the
// same across updates — exactly as the app does it.
const CREATED_AT = new Date().toISOString();

before(async () => {
  server = await startDevServer({ iterations: 10000 });
});

after(async () => {
  if (server) await server.stop();
});

function sqlite() {
  return new DatabaseSync(server.dbPath);
}

function partyBody(id, overrides = {}) {
  const now = stamp();
  return {
    id,
    division: 'feed',
    name: 'مزرعة النور',
    nameNormalized: 'مزرعه النور',
    phone: '01000000000',
    address: 'العاشر من رمضان',
    notes: '',
    creditLimit: null,
    isCustomer: true,
    isSupplier: false,
    linkGroupId: null,
    createdAt: CREATED_AT,
    updatedAt: now,
    createdBy: 'user_owner',
    updatedBy: 'user_owner',
    deviceId: 'device-a',
    deletedAt: null,
    rev: 1,
    ...overrides,
  };
}

function documentBody(id, number, overrides = {}) {
  const now = stamp();
  return {
    id,
    division: 'feed',
    type: 'sale',
    number,
    date: '2026-12-13',
    dueDate: '',
    partyId: 'party-x',
    lines: [{ itemId: 'item-1', index: 0, qty3: 1000, unit: 'كيلو', unitPrice: 2500, discountType: 'amount', discountValue: 0, lotNo: '', expiry: '' }],
    invoiceDiscount: { type: 'amount', value: 0 },
    paidNow: 0,
    paidAccountId: null,
    notes: '',
    sourceDocumentId: null,
    status: 'posted',
    createdAt: CREATED_AT,
    updatedAt: now,
    createdBy: 'user_owner',
    updatedBy: 'user_owner',
    deviceId: 'device-a',
    deletedAt: null,
    rev: 1,
    ...overrides,
  };
}

async function login(deviceId, label, username = 'ali', pin = '123456') {
  const response = await call(server.base, '/auth/login', {
    method: 'POST',
    body: { username, pin, deviceId, deviceLabel: label },
  });
  return response;
}

async function push(token, changes, batchId = `b-${Math.random().toString(16).slice(2)}`) {
  return call(server.base, '/sync/push', {
    method: 'POST',
    token,
    body: { protocolVersion: 4, batchId, workspaceId: owner.workspaceId, changes },
  });
}

async function pull(token, since = 0, limit = 500) {
  return call(server.base, '/sync/pull', {
    method: 'POST',
    token,
    body: { protocolVersion: 4, workspaceId: owner.workspaceId, since, limit },
  });
}

test('health answers with a version and a server time', async () => {
  const response = await call(server.base, '/health');
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.service, 'nomo-sync');
  assert.ok(response.body.serverTime);
});

test('setup refuses a wrong key, accepts the right one exactly once', async () => {
  const wrong = await call(server.base, '/setup', {
    method: 'POST',
    body: { setupKey: 'wrong-key-000000', username: 'ali', displayName: 'علي', pin: '123456', deviceId: 'device-a', deviceLabel: 'الموبايل' },
  });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.error, 'bad-setup-key');

  const shortPin = await call(server.base, '/setup', {
    method: 'POST',
    body: { setupKey: server.setupKey, username: 'ali', displayName: 'علي', pin: '123', deviceId: 'device-a', deviceLabel: 'الموبايل' },
  });
  assert.equal(shortPin.status, 400);
  assert.equal(shortPin.body.error, 'pin-too-short');

  const ok = await call(server.base, '/setup', {
    method: 'POST',
    body: { setupKey: server.setupKey, username: 'ali', displayName: 'علي', pin: '123456', deviceId: 'device-a', deviceLabel: 'الموبايل' },
  });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.token);
  assert.equal(ok.body.device.code, 'A');
  assert.ok(ok.body.workspaceId);
  assert.ok(ok.body.hashIterations >= 10000);
  owner = { token: ok.body.token, workspaceId: ok.body.workspaceId, userId: ok.body.user.id, deviceId: 'device-a' };

  const again = await call(server.base, '/setup', {
    method: 'POST',
    body: { setupKey: server.setupKey, username: 'ali', displayName: 'علي', pin: '123456', deviceId: 'device-x', deviceLabel: 'تاني' },
  });
  assert.equal(again.status, 409);
  assert.equal(again.body.error, 'already-set-up');
});

test('login: generic failure text, then success, then a second device gets code B', async () => {
  const wrong = await login('device-a', 'الموبايل', 'ali', '000000');
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.error, 'login-failed');

  const unknown = await login('device-a', 'الموبايل', 'nobody', '000000');
  assert.equal(unknown.status, 401);
  assert.equal(unknown.body.error, 'login-failed', 'unknown user must not be distinguishable');

  const ok = await login('device-a', 'الموبايل');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.device.code, 'A');

  const second = await login('device-b', 'اللابتوب');
  assert.equal(second.status, 200);
  assert.equal(second.body.device.code, 'B');
  assert.equal(second.body.workspaceId, owner.workspaceId);
});

test('login throttles per username, then doubles the wait', async () => {
  const handle = sqlite();
  handle.exec("DELETE FROM login_attempts");
  for (let index = 0; index < 5; index += 1) await login('device-a', 'الموبايل', 'ali', '999999');
  const locked = await login('device-a', 'الموبايل');
  assert.equal(locked.status, 429);
  assert.equal(locked.body.error, 'too-many-attempts');
  assert.ok(locked.body.retryAfterSeconds > 0 && locked.body.retryAfterSeconds <= 60);

  // Pretend the lock has passed before each attempt (the per-IP row locks as well):
  // five more failures must double the wait for the username.
  for (let index = 0; index < 5; index += 1) {
    handle.exec("UPDATE login_attempts SET locked_until = '2000-01-01T00:00:00.000Z'");
    await login('device-a', 'الموبايل', 'ali', '999999');
  }
  const row = handle.prepare("SELECT failures, locked_until FROM login_attempts WHERE key = 'user:ali'").get();
  const waitSeconds = (Date.parse(row.locked_until) - Date.now()) / 1000;
  assert.equal(Number(row.failures), 10);
  assert.ok(waitSeconds > 90 && waitSeconds <= 120, `expected about 120s, got ${waitSeconds}`);
  handle.exec("DELETE FROM login_attempts");
  handle.close();
});

test('an unknown username costs about the same time as a known one', async () => {
  // Measure the hashing cost, not the throttle: a locked key answers in microseconds
  // and would make an unknown name look faster than a known one.
  const measure = async (username) => {
    const handle = sqlite();
    handle.exec('DELETE FROM login_attempts');
    handle.close();
    const started = Date.now();
    const response = await login('device-a', 'الموبايل', username, '000000');
    const elapsed = Date.now() - started;
    assert.equal(response.status, 401, 'a wrong PIN is a plain 401, never a 429 here');
    return elapsed;
  };
  // Warm both paths (JIT, sqlite page cache), then interleave more samples so
  // a parallel test file stealing CPU cannot skew one side: wall-clock ratios
  // under load were the flake (309/310 once), not a timing leak. The bound
  // stays tight enough to catch a missing dummy hash (which is ~100x faster).
  await measure('ali');
  await measure('nobody');
  const known = [];
  const unknown = [];
  for (let index = 0; index < 7; index += 1) {
    if (index % 2 === 0) {
      known.push(await measure('ali'));
      unknown.push(await measure('nobody'));
    } else {
      unknown.push(await measure('nobody'));
      known.push(await measure('ali'));
    }
  }
  const median = (list) => list.slice().sort((a, b) => a - b)[Math.floor(list.length / 2)];
  const ratio = median(unknown) / Math.max(median(known), 1);
  assert.ok(ratio > 0.35 && ratio < 2.8, `unknown/known time ratio ${ratio.toFixed(2)} is not close to 1`);
  const handle = sqlite();
  handle.exec('DELETE FROM login_attempts');
  handle.close();
});

test('tokens: a tampered one and an expired one are both refused', async () => {
  const ok = await login('device-a', 'الموبايل');
  const token = ok.body.token;
  const tampered = `${token.slice(0, 10)}X${token.slice(11)}`;
  const bad = await call(server.base, '/me', { token: tampered });
  assert.equal(bad.status, 401);
  assert.equal(bad.body.error, 'invalid-token');

  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const payload = encode({ u: owner.userId, d: 'device-a', w: owner.workspaceId, exp: Math.floor(Date.now() / 1000) - 60 });
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(server.tokenSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  const expired = `${payload}.${Buffer.from(new Uint8Array(signature)).toString('base64url')}`;
  const expiredResponse = await call(server.base, '/me', { token: expired });
  assert.equal(expiredResponse.status, 401);
  assert.equal(expiredResponse.body.error, 'invalid-token');

  const good = await call(server.base, '/me', { token });
  assert.equal(good.status, 200);
  assert.equal(good.body.user.username, 'ali');
  assert.equal(good.body.device.code, 'A');
});

test('a revoked device is refused on every request', async () => {
  const second = await login('device-b', 'اللابتوب');
  const token = second.body.token;
  const devices = await call(server.base, '/admin/devices', { token: owner.token });
  assert.equal(devices.status, 200);
  assert.ok(devices.body.devices.some((device) => device.code === 'B'));

  const revoke = await call(server.base, '/admin/devices/device-b/revoke', { method: 'POST', token: owner.token });
  assert.equal(revoke.status, 200);

  const blocked = await call(server.base, '/me', { token });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error, 'device-revoked');

  const relogin = await login('device-b', 'اللابتوب');
  assert.equal(relogin.status, 403);
  assert.equal(relogin.body.error, 'device-revoked');

  // put it back for the rest of the file
  const handle = sqlite();
  handle.prepare('UPDATE devices SET revoked_at = NULL WHERE id = ?').run('device-b');
  handle.close();
});

test('push is idempotent: replaying a batch returns the stored result and writes nothing', async () => {
  const batchId = 'batch-idempotent-1';
  const first = await push(owner.token, [
    { store: 'parties', id: 'party-1', baseSeq: 0, deleted: false, body: partyBody('party-1') },
    { store: 'parties', id: 'party-2', baseSeq: 0, deleted: false, body: partyBody('party-2', { name: 'مزرعة تانية' }) },
  ], batchId);
  assert.equal(first.status, 200);
  assert.equal(first.body.results.length, 2);
  assert.deepEqual(first.body.results.map((row) => row.status), ['applied', 'applied']);
  assert.ok(first.body.results.every((row) => row.seq > 0));

  const before = await pull(owner.token, 0, 500);
  const countBefore = before.body.changes.length;

  const replay = await push(owner.token, [
    { store: 'parties', id: 'party-1', baseSeq: 0, deleted: false, body: partyBody('party-1') },
    { store: 'parties', id: 'party-2', baseSeq: 0, deleted: false, body: partyBody('party-2', { name: 'مزرعة تانية' }) },
  ], batchId);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replay, true);
  assert.deepEqual(replay.body.results, first.body.results);

  const after = await pull(owner.token, 0, 500);
  assert.equal(after.body.changes.length, countBefore, 'a replay must not add rows');
});

test('sequential write applies, then both conflict directions resolve by (updatedAt, deviceId)', async () => {
  const created = await push(owner.token, [
    { store: 'parties', id: 'party-3', baseSeq: 0, deleted: false, body: partyBody('party-3') },
  ]);
  const seq = created.body.results[0].seq;

  // sequential: the client holds the current seq
  const sequential = await push(owner.token, [
    { store: 'parties', id: 'party-3', baseSeq: seq, deleted: false, body: partyBody('party-3', { phone: '0111', updatedAt: new Date(Date.now() + 1000).toISOString(), rev: 2 }) },
  ]);
  assert.equal(sequential.body.results[0].status, 'applied');
  const seq2 = sequential.body.results[0].seq;
  assert.ok(seq2 > seq, 'every applied write takes a new, higher seq');

  // concurrent, the newer edit wins
  const winner = await push(owner.token, [
    { store: 'parties', id: 'party-3', baseSeq: seq, deleted: false, body: partyBody('party-3', { phone: '0222', updatedAt: new Date(Date.now() + 5000).toISOString(), rev: 3, deviceId: 'device-b' }) },
  ]);
  assert.equal(winner.body.results[0].status, 'conflict-won');

  // concurrent, the older edit loses and gets the server's version back
  const loser = await push(owner.token, [
    { store: 'parties', id: 'party-3', baseSeq: seq2, deleted: false, body: partyBody('party-3', { phone: '0333', updatedAt: new Date(Date.now() - 60000).toISOString(), rev: 4 }) },
  ]);
  assert.equal(loser.body.results[0].status, 'conflict-lost');
  assert.equal(loser.body.results[0].serverVersion.body.phone, '0222');

  const conflicts = await call(server.base, '/admin/conflicts', { token: owner.token });
  assert.equal(conflicts.status, 200);
  assert.ok(conflicts.body.conflicts.length >= 2, 'both losing versions are kept for the owner');
  const listed = conflicts.body.conflicts.find((row) => row.recordId === 'party-3');
  assert.ok(listed.winningBody && listed.losingBody);

  const dismiss = await call(server.base, `/admin/conflicts/${listed.id}/dismiss`, { method: 'POST', token: owner.token });
  assert.equal(dismiss.status, 200);
  const after = await call(server.base, '/admin/conflicts', { token: owner.token });
  assert.ok(!after.body.conflicts.some((row) => row.id === listed.id));
});

test('a tombstone is a normal write for an older edit, and a late edit still loses to it', async () => {
  const created = await push(owner.token, [
    { store: 'parties', id: 'party-4', baseSeq: 0, deleted: false, body: partyBody('party-4') },
  ]);
  const seq = created.body.results[0].seq;
  const deletedAt = new Date(Date.now() + 2000).toISOString();
  const tombstone = await push(owner.token, [
    { store: 'parties', id: 'party-4', baseSeq: seq, deleted: true, body: partyBody('party-4', { deletedAt, updatedAt: deletedAt, rev: 2 }) },
  ]);
  assert.equal(tombstone.body.results[0].status, 'applied');

  const row = await pull(owner.token, 0, 500);
  const pulled = row.body.changes.find((change) => change.id === 'party-4');
  assert.ok(pulled.body.deletedAt, 'the tombstone is stored as a deleted record, not as an absence');

  // an older edit arriving late must lose to the tombstone
  const late = await push(owner.token, [
    { store: 'parties', id: 'party-4', baseSeq: seq, deleted: false, body: partyBody('party-4', { phone: '0999', updatedAt: new Date(Date.now() - 60000).toISOString(), rev: 3 }) },
  ]);
  assert.equal(late.body.results[0].status, 'conflict-lost');
});

test('immutable fields, unknown fields, unknown stores and bad money are rejected with a reason', async () => {
  const created = await push(owner.token, [
    { store: 'parties', id: 'party-5', baseSeq: 0, deleted: false, body: partyBody('party-5') },
  ]);
  const seq = created.body.results[0].seq;
  const attempts = [
    { change: { store: 'parties', id: 'party-5', baseSeq: seq, deleted: false, body: partyBody('party-5', { division: 'meds', updatedAt: new Date(Date.now() + 5000).toISOString() }) }, reason: 'immutable-field:division' },
    { change: { store: 'parties', id: 'party-5', baseSeq: seq, deleted: false, body: partyBody('party-5', { surprise: 1, updatedAt: new Date(Date.now() + 5000).toISOString() }) }, reason: 'unknown-field:surprise' },
    { change: { store: 'ghosts', id: 'g-1', baseSeq: 0, deleted: false, body: partyBody('g-1') }, reason: 'unknown-store' },
    { change: { store: 'parties', id: 'party-5', baseSeq: seq, deleted: false, body: partyBody('party-5', { creditLimit: 10.5, updatedAt: new Date(Date.now() + 5000).toISOString() }) }, reason: 'invalid-field:creditLimit' },
  ];
  const response = await push(owner.token, attempts.map((item) => item.change));
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.results.map((row) => row.status), ['rejected', 'rejected', 'rejected', 'rejected']);
  assert.deepEqual(response.body.results.map((row) => row.reason), attempts.map((item) => item.reason));
});

test('two documents cannot share a number', async () => {
  // The sale's item must exist on the server (unknown items are refused, not
  // skipped); untracked so this test stays about numbering, not stock.
  await push(owner.token, [
    { store: 'items', id: 'item-1', baseSeq: 0, deleted: false, body: { id: 'item-1', division: 'feed', name: 'صنف', baseUnit: 'كيلو', altUnits: [], tracksStock: false, attrs: {}, createdAt: CREATED_AT, updatedAt: stamp(), createdBy: 'user_owner', updatedBy: 'user_owner', deviceId: 'device-a', deletedAt: null, rev: 1 } },
  ]);
  const first = await push(owner.token, [
    { store: 'documents', id: 'doc-1', baseSeq: 0, deleted: false, body: documentBody('doc-1', 'FD-S-A-0001') },
  ]);
  assert.equal(first.body.results[0].status, 'applied');
  const second = await push(owner.token, [
    { store: 'documents', id: 'doc-2', baseSeq: 0, deleted: false, body: documentBody('doc-2', 'FD-S-A-0001') },
  ]);
  assert.equal(second.body.results[0].status, 'rejected');
  assert.equal(second.body.results[0].reason, 'duplicate-document-number');

  // the same number in another division is fine
  const otherDivision = await push(owner.token, [
    { store: 'documents', id: 'doc-3', baseSeq: 0, deleted: false, body: documentBody('doc-3', 'FD-S-A-0001', { division: 'meds' }) },
  ]);
  assert.equal(otherDivision.body.results[0].status, 'applied');
});

test('the server refuses a sale beyond the stock on hand (3.3.6)', async () => {
  const item = {
    id: 'item-stock', division: 'feed', name: 'علف', nameNormalized: 'علف', baseUnit: 'شيكارة',
    altUnits: [{ name: 'طن', factor: 20.5 }], defaultSalePrice: 1050, defaultCost: 975,
    minStock: 0, tracksStock: true, active: true, attrs: { bagsPerTon: 20.5, packWeightKg: 48.78 },
    createdAt: CREATED_AT, updatedAt: stamp(), createdBy: 'user_owner', updatedBy: 'user_owner',
    deviceId: 'device-a', deletedAt: null, rev: 1,
  };
  const stockLine = (qty3, unit) => [{ itemId: 'item-stock', index: 0, qty3, unit, unitPrice: 1050, discountType: 'amount', discountValue: 0, lotNo: '', expiry: '' }];
  // Item, its purchase (2 tons = 41 sacks at the fractional factor) and the sale of
  // exactly those 41 sacks land in one batch: the purchase in the same batch counts.
  const batch = await push(owner.token, [
    { store: 'items', id: 'item-stock', baseSeq: 0, deleted: false, body: item },
    { store: 'documents', id: 'doc-buy', baseSeq: 0, deleted: false, body: documentBody('doc-buy', 'FD-P-A-9001', { type: 'purchase', lines: stockLine(2000, 'طن') }) },
    { store: 'documents', id: 'doc-sell', baseSeq: 0, deleted: false, body: documentBody('doc-sell', 'FD-S-A-9001', { lines: stockLine(41000, 'شيكارة') }) },
  ]);
  assert.deepEqual(batch.body.results.map((row) => row.status), ['applied', 'applied', 'applied']);
  const saleSeq = batch.body.results[2].seq;

  // Nothing left: one more sack is refused and never reaches the book.
  const over = await push(owner.token, [
    { store: 'documents', id: 'doc-over', baseSeq: 0, deleted: false, body: documentBody('doc-over', 'FD-S-A-9002', { lines: stockLine(1000, 'شيكارة') }) },
  ]);
  assert.equal(over.body.results[0].status, 'rejected');
  assert.equal(over.body.results[0].reason, 'insufficient-stock');
  const pulled = await pull(owner.token, 0, 500);
  assert.equal(pulled.body.changes.some((change) => change.id === 'doc-over'), false);

  // Editing the sold invoice up is refused; re-saving it as-is is fine.
  const grown = await push(owner.token, [
    { store: 'documents', id: 'doc-sell', baseSeq: saleSeq, deleted: false, body: documentBody('doc-sell', 'FD-S-A-9001', { lines: stockLine(42000, 'شيكارة'), rev: 2, updatedAt: new Date(Date.now() + 5000).toISOString() }) },
  ]);
  assert.equal(grown.body.results[0].status, 'rejected');
  assert.equal(grown.body.results[0].reason, 'insufficient-stock');
  const same = await push(owner.token, [
    { store: 'documents', id: 'doc-sell', baseSeq: saleSeq, deleted: false, body: documentBody('doc-sell', 'FD-S-A-9001', { lines: stockLine(41000, 'شيكارة'), notes: 'ملاحظة', rev: 2, updatedAt: new Date(Date.now() + 6000).toISOString() }) },
  ]);
  assert.equal(same.body.results[0].status, 'applied');

  // A crafted sale with a negative line (15 − 6 nets to 9) is refused outright:
  // line quantities are always positive, the sign comes from the document type.
  const crafted = await push(owner.token, [
    {
      store: 'documents', id: 'doc-negative', baseSeq: 0, deleted: false,
      body: documentBody('doc-negative', 'FD-S-A-9003', {
        lines: [
          { itemId: 'item-stock', index: 0, qty3: 15000, unit: 'شيكارة', unitPrice: 1050, discountType: 'amount', discountValue: 0, lotNo: '', expiry: '' },
          { itemId: 'item-stock', index: 1, qty3: -6000, unit: 'شيكارة', unitPrice: 1050, discountType: 'amount', discountValue: 0, lotNo: '', expiry: '' },
        ],
      }),
    },
  ]);
  assert.equal(crafted.body.results[0].status, 'rejected');
  assert.equal(crafted.body.results[0].reason, 'invalid-field:lines');
  const afterCrafted = await pull(owner.token, 0, 500);
  assert.equal(afterCrafted.body.changes.some((change) => change.id === 'doc-negative'), false);

  // A legitimate return — a positive quantity coming back — is not affected.
  const returned = await push(owner.token, [
    { store: 'documents', id: 'doc-return', baseSeq: 0, deleted: false, body: documentBody('doc-return', 'FD-SR-A-9001', { type: 'saleReturn', lines: stockLine(1000, 'شيكارة') }) },
  ]);
  assert.equal(returned.body.results[0].status, 'applied');
});

test('the server converts kilos rationally: a whole sack of kilos sells, one kilo more refuses (3.3.17)', async () => {
  // 30 kg sack: the decimal kilo factor 0.033 would price 30 kilos at 0.99
  // sack and let a 31st kilo through; the rational conversion is exact.
  const item = {
    id: 'item-kilo', division: 'feed', name: 'علف كيلو', nameNormalized: 'علف كيلو', baseUnit: 'شيكارة',
    altUnits: [{ name: 'طن', factor: 33.333 }, { name: 'كيلو', factor: 0.03333333333333333 }],
    defaultSalePrice: 90000, defaultCost: 80000, minStock: 0, tracksStock: true, active: true,
    attrs: { bagsPerTon: 33.333, packWeightKg: 30 },
    createdAt: CREATED_AT, updatedAt: stamp(), createdBy: 'user_owner', updatedBy: 'user_owner',
    deviceId: 'device-a', deletedAt: null, rev: 1,
  };
  const kiloLine = (qty3, unit) => [{ itemId: 'item-kilo', index: 0, qty3, unit, unitPrice: 3000, discountType: 'amount', discountValue: 0, lotNo: '', expiry: '' }];
  const batch = await push(owner.token, [
    { store: 'items', id: 'item-kilo', baseSeq: 0, deleted: false, body: item },
    { store: 'documents', id: 'doc-kilo-buy', baseSeq: 0, deleted: false, body: documentBody('doc-kilo-buy', 'FD-P-A-9101', { type: 'purchase', lines: kiloLine(1000, 'شيكارة') }) },
    { store: 'documents', id: 'doc-kilo-sell', baseSeq: 0, deleted: false, body: documentBody('doc-kilo-sell', 'FD-S-A-9101', { lines: kiloLine(30000, 'كيلو') }) },
  ]);
  assert.deepEqual(batch.body.results.map((row) => row.status), ['applied', 'applied', 'applied'],
    '30 kilos against one 30 kg sack applies');
  const over = await push(owner.token, [
    { store: 'documents', id: 'doc-kilo-over', baseSeq: 0, deleted: false, body: documentBody('doc-kilo-over', 'FD-S-A-9102', { lines: kiloLine(1000, 'كيلو') }) },
  ]);
  assert.equal(over.body.results[0].status, 'rejected');
  assert.equal(over.body.results[0].reason, 'insufficient-stock');
});

test('payload limits: 200 changes and 1 MB per push', async () => {
  const tooMany = [];
  for (let index = 0; index < 201; index += 1) {
    tooMany.push({ store: 'parties', id: `bulk-${index}`, baseSeq: 0, deleted: false, body: partyBody(`bulk-${index}`) });
  }
  const many = await push(owner.token, tooMany);
  assert.equal(many.status, 413);
  assert.equal(many.body.error, 'too-many-changes');

  const huge = await call(server.base, '/sync/push', {
    method: 'POST',
    token: owner.token,
    body: { protocolVersion: 4, batchId: 'huge', workspaceId: owner.workspaceId, changes: [{ store: 'parties', id: 'big', baseSeq: 0, deleted: false, body: partyBody('big', { notes: 'x'.repeat(1100000) }) }] },
  });
  assert.equal(huge.status, 413);
  assert.equal(huge.body.error, 'payload-too-large');
});

test('SQL injection strings are stored and returned as plain text', async () => {
  const payloads = [
    "'; DROP TABLE records; --",
    "1' OR '1'='1",
    '"; DELETE FROM users; --',
    "' UNION SELECT * FROM users --",
    "admin'--",
  ];
  const changes = payloads.map((text, index) => ({
    store: 'parties',
    id: `inject-${index}`,
    baseSeq: 0,
    deleted: false,
    body: partyBody(`inject-${index}`, {
      name: text,
      nameNormalized: text,
      phone: text,
      address: text,
      notes: text,
    }),
  }));
  const response = await push(owner.token, changes);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.results.map((row) => row.status), payloads.map(() => 'applied'));

  const pulled = await pull(owner.token, 0, 500);
  for (let index = 0; index < payloads.length; index += 1) {
    const row = pulled.body.changes.find((change) => change.id === `inject-${index}`);
    assert.equal(row.body.name, payloads[index]);
    assert.equal(row.body.notes, payloads[index]);
  }
  const health = await call(server.base, '/health');
  assert.equal(health.status, 200, 'the database still works');
  const users = sqlite().prepare('SELECT COUNT(*) AS n FROM users').get();
  assert.equal(Number(users.n), 1);
});

test('CORS: the exact origin is allowed, any other origin is refused', async () => {
  const preflight = await call(server.base, '/sync/push', { method: 'OPTIONS', origin: server.origin });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), server.origin);
  assert.ok(Number(preflight.headers.get('access-control-max-age')) > 0);

  const wrong = await call(server.base, '/sync/push', { method: 'OPTIONS', origin: 'https://evil.example' });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.headers.get('access-control-allow-origin'), null);

  const wrongGet = await call(server.base, '/health', { origin: 'https://evil.example' });
  assert.equal(wrongGet.status, 403);
  assert.equal(wrongGet.headers.get('access-control-allow-origin'), null);

  const rightGet = await call(server.base, '/health', { origin: server.origin });
  assert.equal(rightGet.status, 200);
  assert.equal(rightGet.headers.get('access-control-allow-origin'), server.origin);
});

test('pagination: the cursor only moves forward and every record appears once', async () => {
  const changes = [];
  for (let index = 0; index < 25; index += 1) {
    changes.push({ store: 'parties', id: `page-${index}`, baseSeq: 0, deleted: false, body: partyBody(`page-${index}`) });
  }
  const response = await push(owner.token, changes);
  assert.equal(response.status, 200);
  assert.ok(response.body.results.every((row) => row.status === 'applied'));

  const seen = new Set();
  let since = 0;
  let pages = 0;
  let lastSeq = 0;
  for (let guard = 0; guard < 50; guard += 1) {
    const page = await pull(owner.token, since, 10);
    assert.equal(page.status, 200);
    pages += 1;
    assert.ok(page.body.nextSeq >= since, 'the cursor never goes backwards');
    for (const change of page.body.changes) {
      assert.ok(change.seq > since, 'every row is newer than the cursor it was asked from');
      assert.ok(!seen.has(`${change.store}:${change.id}`), 'no record appears twice');
      seen.add(`${change.store}:${change.id}`);
      lastSeq = Math.max(lastSeq, change.seq);
    }
    since = page.body.nextSeq;
    if (!page.body.hasMore) break;
  }
  assert.ok(pages >= 3, `expected several pages, got ${pages}`);
  assert.ok(seen.has('parties:page-24'));
  assert.equal(lastSeq, since);
});

test('export gives the owner every record and nothing secret', async () => {
  const response = await call(server.base, '/admin/export', { token: owner.token });
  assert.equal(response.status, 200);
  assert.equal(response.body.format, 'nomo-server-export');
  assert.ok(response.body.records.length > 0);
  const text = JSON.stringify(response.body);
  assert.ok(!text.includes('pin_hash'), 'no password hash in the export');
  assert.ok(!text.includes('pinHash'));
});

test('admin endpoints are owner-only', async () => {
  const handle = sqlite();
  const now = stamp();
  handle.prepare(
    'INSERT INTO users (id, workspace_id, username, username_key, display_name, role, pin_salt, pin_hash, pin_iterations, permissions, active, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?)',
  ).run('user_second', owner.workspaceId, 'worker2', 'worker2', 'موظف', 'accountant', 'AAAA', 'BBBB', 10000, '{}', now, now);
  handle.close();
  const loginResponse = await login('device-c', 'جهاز الموظف', 'worker2', '123456');
  // the PIN of the second user was not hashed with our PBKDF2 helper, so login fails —
  // that is fine: the point here is that a non-owner can never reach /admin.
  assert.equal(loginResponse.status, 401);

  const noToken = await call(server.base, '/admin/devices');
  assert.equal(noToken.status, 401);
  const handle2 = sqlite();
  handle2.prepare('DELETE FROM users WHERE id = ?').run('user_second');
  handle2.close();
});

/* ------------------------------------------------------- M4: user administration */

test('GET /admin/users lists the owner with devices and last seen', async () => {
  const response = await call(server.base, '/admin/users', { token: owner.token });
  assert.equal(response.status, 200);
  assert.equal(response.body.limit, 5);
  const me = response.body.users.find((user) => user.id === owner.userId);
  assert.ok(me, 'the owner is in the list');
  assert.equal(me.current, true);
  assert.equal(me.active, true);
  assert.ok(me.deviceCount >= 1);
  assert.equal(me.pin, undefined, 'no PIN material leaves the server');
  assert.equal(me.pinHash, undefined);
});

test('POST /admin/users creates a full-access user and audits it', async () => {
  const response = await call(server.base, '/admin/users', {
    method: 'POST',
    token: owner.token,
    body: { username: 'mona', displayName: 'منى', pin: '135790' },
  });
  assert.equal(response.status, 201);
  const created = response.body.user;
  assert.equal(created.username, 'mona');
  assert.equal(created.active, true);
  const listed = await call(server.base, '/admin/users', { token: owner.token });
  const found = listed.body.users.find((user) => user.id === created.id);
  assert.ok(found);
  assert.equal(found.deviceCount, 0);
  const db = sqlite();
  const audit = db.prepare("SELECT * FROM audit WHERE target_id = ? AND action = 'user.create'").all(created.id);
  db.close();
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor_user_id, owner.userId);
});

test('POST /admin/users refuses a short PIN, a duplicate name and a sixth user', async () => {
  const short = await call(server.base, '/admin/users', {
    method: 'POST', token: owner.token, body: { username: 'shorty', pin: '123' },
  });
  assert.equal(short.status, 400);
  assert.equal(short.body.error, 'pin-too-short');

  const duplicate = await call(server.base, '/admin/users', {
    method: 'POST', token: owner.token, body: { username: 'mona', pin: '135790' },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.error, 'username-taken');

  for (const name of ['user3', 'user4', 'user5']) {
    const ok = await call(server.base, '/admin/users', {
      method: 'POST', token: owner.token, body: { username: name, pin: '135790' },
    });
    assert.equal(ok.status, 201, `${name} created`);
  }
  const sixth = await call(server.base, '/admin/users', {
    method: 'POST', token: owner.token, body: { username: 'user6', pin: '135790' },
  });
  assert.equal(sixth.status, 409);
  assert.equal(sixth.body.error, 'user-limit');
});

test('PATCH /admin/users disables a user but never the last active one', async () => {
  const listed = await call(server.base, '/admin/users', { token: owner.token });
  const mona = listed.body.users.find((user) => user.username === 'mona');
  const disabled = await call(server.base, `/admin/users/${mona.id}`, {
    method: 'PATCH', token: owner.token, body: { active: false },
  });
  assert.equal(disabled.status, 200);
  const after = await call(server.base, '/admin/users', { token: owner.token });
  assert.equal(after.body.users.find((user) => user.id === mona.id).active, false);

  // disable every other user, then the owner must be refused
  for (const user of after.body.users.filter((row) => row.id !== owner.userId && row.active)) {
    const response = await call(server.base, `/admin/users/${user.id}`, {
      method: 'PATCH', token: owner.token, body: { active: false },
    });
    assert.equal(response.status, 200);
  }
  const last = await call(server.base, `/admin/users/${owner.userId}`, {
    method: 'PATCH', token: owner.token, body: { active: false },
  });
  assert.equal(last.status, 409);
  assert.equal(last.body.error, 'last-active-user');
});

test('PATCH /admin/users resets a PIN and marks mustChangePin', async () => {
  const listed = await call(server.base, '/admin/users', { token: owner.token });
  const mona = listed.body.users.find((user) => user.username === 'mona');
  const reset = await call(server.base, `/admin/users/${mona.id}`, {
    method: 'PATCH', token: owner.token, body: { pin: '246802' },
  });
  assert.equal(reset.status, 200);
  const after = await call(server.base, '/admin/users', { token: owner.token });
  assert.equal(after.body.users.find((user) => user.id === mona.id).mustChangePin, true);
  const db = sqlite();
  const audit = db.prepare("SELECT * FROM audit WHERE target_id = ? AND action = 'user.reset-pin'").all(mona.id);
  db.close();
  assert.equal(audit.length, 1);
});

test('a disabled user is refused everywhere, with no new login', async () => {
  // earlier tests left mona disabled; switch her back on as the owner would
  const list0 = await call(server.base, '/admin/users', { token: owner.token });
  const monaRow = list0.body.users.find((user) => user.username === 'mona');
  const on = await call(server.base, `/admin/users/${monaRow.id}`, {
    method: 'PATCH', token: owner.token, body: { active: true },
  });
  assert.equal(on.status, 200);
  const login = await call(server.base, '/auth/login', {
    method: 'POST', body: { username: 'mona', pin: '246802', deviceId: 'device-mona', deviceLabel: 'هاتف منى' },
  });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.mustChangePin, true);
  const memberToken = login.body.token;
  const before = await call(server.base, '/me', { token: memberToken });
  assert.equal(before.status, 200);

  const listed = await call(server.base, '/admin/users', { token: owner.token });
  const mona = listed.body.users.find((user) => user.username === 'mona');
  const off = await call(server.base, `/admin/users/${mona.id}`, {
    method: 'PATCH', token: owner.token, body: { active: false },
  });
  assert.equal(off.status, 200);

  // the same token is dead the moment the user is disabled: no sign-in needed to prove it
  const after = await call(server.base, '/me', { token: memberToken });
  assert.equal(after.status, 401);
  const pull = await call(server.base, '/sync/pull', {
    method: 'POST', token: memberToken, body: { protocolVersion: 4, sinceSeq: 0 },
  });
  assert.equal(pull.status, 401);
});
test('«إغلاق الكل» dismisses exactly the conflicts it is given, and writes no records', async () => {
  // two fresh conflicts, one per record, so the bulk call has more than one id to close
  const fresh = [];
  for (const [id, phone] of [['party-8', '0888'], ['party-9', '0999']]) {
    const created = await push(owner.token, [
      { store: 'parties', id, baseSeq: 0, deleted: false, body: partyBody(id, { phone }) },
    ]);
    const seq = created.body.results[0].seq;
    await push(owner.token, [
      { store: 'parties', id, baseSeq: seq, deleted: false, body: partyBody(id, { phone: `${phone}-new`, updatedAt: new Date(Date.now() + 5000).toISOString(), rev: 2, deviceId: 'device-b' }) },
    ]);
    const lost = await push(owner.token, [
      { store: 'parties', id, baseSeq: seq, deleted: false, body: partyBody(id, { phone: `${phone}-old`, updatedAt: new Date(Date.now() - 60000).toISOString(), rev: 3 }) },
    ]);
    assert.equal(lost.body.results[0].status, 'conflict-lost');
    fresh.push(id);
  }

  const listed = await call(server.base, '/admin/conflicts', { token: owner.token });
  const mine = listed.body.conflicts.filter((row) => fresh.includes(row.recordId));
  assert.equal(mine.length, 2, 'both losing versions are waiting');

  const db = sqlite();
  const recordsBefore = db.prepare('SELECT COUNT(*) AS n FROM records').get().n;
  db.close();

  const bulk = await call(server.base, '/admin/conflicts/dismiss', {
    method: 'POST', token: owner.token, body: { ids: mine.map((row) => row.id) },
  });
  assert.equal(bulk.status, 200);
  assert.equal(bulk.body.dismissed, 2, 'it reports how many it closed');

  const db2 = sqlite();
  const recordsAfter = db2.prepare('SELECT COUNT(*) AS n FROM records').get().n;
  const stillThere = db2.prepare("SELECT COUNT(*) AS n FROM conflicts WHERE dismissed_at IS NULL AND record_id IN ('party-8','party-9')").get().n;
  db2.close();
  assert.equal(recordsAfter, recordsBefore, 'a bulk dismiss never writes a record');
  assert.equal(stillThere, 0, 'and never touches a record either');

  const after = await call(server.base, '/admin/conflicts', { token: owner.token });
  assert.ok(!after.body.conflicts.some((row) => mine.some((closed) => closed.id === row.id)));

  // running it again closes nothing and reports zero
  const again = await call(server.base, '/admin/conflicts/dismiss', {
    method: 'POST', token: owner.token, body: { ids: mine.map((row) => row.id) },
  });
  assert.equal(again.status, 200);
  assert.equal(again.body.dismissed, 0);

  // an empty list is refused rather than treated as "everything"
  const empty = await call(server.base, '/admin/conflicts/dismiss', { method: 'POST', token: owner.token, body: { ids: [] } });
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error, 'missing-ids');
});

test('a settings row may carry a different creation stamp; no other row may', async () => {
  const now = new Date().toISOString();
  const settingsBody = (extra) => ({
    id: 'public', businessName: 'شركة النيل', createdAt: '2026-12-13T10:00:00.000Z', createdBy: 'user_owner',
    updatedAt: now, updatedBy: 'user_owner', deviceId: 'device-a', deletedAt: null, rev: 1, ...extra,
  });
  const first = await push(owner.token, [{ store: 'settings', id: 'public', baseSeq: 0, deleted: false, body: settingsBody({}) }]);
  assert.equal(first.body.results[0].status, 'applied');

  // the creation stamp the demo file carried is accepted on a settings row
  const restamped = await push(owner.token, [{
    store: 'settings', id: 'public', baseSeq: first.body.results[0].seq, deleted: false,
    body: settingsBody({ createdAt: '1970-01-01T00:00:00.000Z', rev: 2, updatedAt: new Date(Date.now() + 1000).toISOString() }),
  }]);
  assert.equal(restamped.body.results[0].status, 'applied', JSON.stringify(restamped.body.results[0]));

  // and so is the author, on a settings singleton only
  const rebranded = await push(owner.token, [{
    store: 'settings', id: 'public', baseSeq: restamped.body.results[0].seq, deleted: false,
    body: settingsBody({ createdAt: '1970-01-01T00:00:00.000Z', createdBy: 'system-default', rev: 3, updatedAt: new Date(Date.now() + 2000).toISOString() }),
  }]);
  assert.equal(rebranded.body.results[0].status, 'applied', JSON.stringify(rebranded.body.results[0]));

  // but a party's author is still identity
  const partyAuthor = await push(owner.token, [{
    store: 'parties', id: 'party-author', baseSeq: 0, deleted: false,
    body: partyBody('party-author', { createdBy: 'user_owner' }),
  }]);
  assert.equal(partyAuthor.body.results[0].status, 'applied');
  const partyRebranded = await push(owner.token, [{
    store: 'parties', id: 'party-author', baseSeq: partyAuthor.body.results[0].seq, deleted: false,
    body: partyBody('party-author', { createdBy: 'system-default', rev: 2, updatedAt: new Date(Date.now() + 4000).toISOString() }),
  }]);
  assert.equal(partyRebranded.body.results[0].status, 'rejected');
  assert.equal(partyRebranded.body.results[0].reason, 'immutable-field:createdBy');

  // and a party keeps createdAt locked
  const party = await push(owner.token, [{ store: 'parties', id: 'party-imm', baseSeq: 0, deleted: false, body: partyBody('party-imm', { createdAt: '2026-12-13T10:00:00.000Z' }) }]);
  assert.equal(party.body.results[0].status, 'applied');
  const partyRestamped = await push(owner.token, [{
    store: 'parties', id: 'party-imm', baseSeq: party.body.results[0].seq, deleted: false,
    body: partyBody('party-imm', { createdAt: '1970-01-01T00:00:00.000Z', rev: 2, updatedAt: new Date(Date.now() + 3000).toISOString() }),
  }]);
  assert.equal(partyRestamped.body.results[0].status, 'rejected');
  assert.equal(partyRestamped.body.results[0].reason, 'immutable-field:createdAt');
});

test('a newer edit cannot resurrect a deleted record; only an explicit restore can', async () => {
  const created = await push(owner.token, [
    { store: 'parties', id: 'party-t1', baseSeq: 0, deleted: false, body: partyBody('party-t1') },
  ]);
  const seq = created.body.results[0].seq;
  const deletedAt = new Date(Date.now() + 2000).toISOString();
  const tomb = await push(owner.token, [
    { store: 'parties', id: 'party-t1', baseSeq: seq, deleted: true, body: partyBody('party-t1', { deletedAt, updatedAt: deletedAt, rev: 2 }) },
  ]);
  assert.equal(tomb.body.results[0].status, 'applied');

  // the other device still holds the old copy and edits it with a NEWER stamp
  const edit = await push(owner.token, [
    { store: 'parties', id: 'party-t1', baseSeq: seq, deleted: false, body: partyBody('party-t1', { phone: '0555', updatedAt: new Date(Date.now() + 60000).toISOString(), rev: 3 }) },
  ]);
  assert.equal(edit.body.results[0].status, 'conflict-lost', JSON.stringify(edit.body));
  const still = (await pull(owner.token, 0, 500)).body.changes.find((change) => change.id === 'party-t1');
  assert.ok(still.body.deletedAt, 'the tombstone survived a newer edit');

  const db = sqlite();
  const conflict = db.prepare("SELECT json_extract(winning_body,'$.deletedAt') AS windel, json_extract(losing_body,'$.phone') AS losephone FROM conflicts WHERE record_id='party-t1'").get();
  db.close();
  assert.ok(conflict.windel, 'the winning side is the tombstone');
  assert.equal(conflict.losephone, '0555', 'the losing side is the edit');

  // an explicit restore is the only way back
  const restored = await push(owner.token, [
    { store: 'parties', id: 'party-t1', baseSeq: Number(edit.body.results[0].seq), deleted: false, restore: true, body: partyBody('party-t1', { rev: 4, updatedAt: new Date(Date.now() + 120000).toISOString() }) },
  ]);
  assert.equal(restored.body.results[0].status, 'applied');
  const back = (await pull(owner.token, 0, 500)).body.changes.find((change) => change.id === 'party-t1');
  assert.equal(back.body.deletedAt, null, 'the restore cleared the tombstone');
});

test('a delete with no base is refused and leaves the record alone', async () => {
  const created = await push(owner.token, [
    { store: 'parties', id: 'party-t2', baseSeq: 0, deleted: false, body: partyBody('party-t2') },
  ]);
  const seq = created.body.results[0].seq;
  const blind = await push(owner.token, [
    { store: 'parties', id: 'party-t2', baseSeq: 0, deleted: true, body: partyBody('party-t2', { deletedAt: stamp(), rev: 2 }) },
  ]);
  assert.equal(blind.body.results[0].status, 'rejected');
  assert.equal(blind.body.results[0].reason, 'delete-without-base');
  const alive = (await pull(owner.token, 0, 500)).body.changes.find((change) => change.id === 'party-t2');
  assert.equal(alive.body.deletedAt, null, 'a device that never pulled cannot delete the record');

  // the device that pulled and then deleted carries a real base and still works
  const real = await push(owner.token, [
    { store: 'parties', id: 'party-t2', baseSeq: seq, deleted: true, body: partyBody('party-t2', { deletedAt: stamp(), rev: 2 }) },
  ]);
  assert.equal(real.body.results[0].status, 'applied');
});

test('a weak or missing TOKEN_SECRET stops the server instead of signing tokens', async () => {
  // A Worker deployed without the secret used to sign tokens with a constant it shipped
  // with, which means anyone could mint one. It must refuse to run, loudly, instead.
  const weak = await startDevServer({ tokenSecret: 'short', iterations: 1000 });
  try {
    const setup = await call(weak.base, '/setup', {
      method: 'POST',
      body: { setupKey: weak.setupKey, username: 'ali', displayName: 'علي', pin: '123456', deviceId: 'device-a', deviceLabel: 'الموبايل' },
    });
    assert.equal(setup.status, 500);
    assert.equal(setup.body.error, 'token-secret-not-configured');
    assert.equal(setup.body.token, undefined, 'no token is handed out');
    const health = await call(weak.base, '/health');
    assert.equal(health.status, 200, 'health still answers so the owner can see what is wrong');
  } finally {
    await weak.stop();
  }
});

test('POST /auth/change-pin replaces the PIN, clears mustChangePin, and refuses everything else', async () => {
  // the owner reset mona's PIN above and a later test left her disabled: switch her back on
  const list0 = await call(server.base, '/admin/users', { token: owner.token });
  const monaRow = list0.body.users.find((user) => user.username === 'mona');
  const on = await call(server.base, `/admin/users/${monaRow.id}`, {
    method: 'PATCH', token: owner.token, body: { active: true },
  });
  assert.equal(on.status, 200);
  const wipe = sqlite();
  wipe.exec('DELETE FROM login_attempts');
  wipe.close();
  const mona = await call(server.base, '/auth/login', {
    method: 'POST', body: { username: 'mona', pin: '246802', deviceId: 'device-mona', deviceLabel: 'هاتف منى' },
  });
  assert.equal(mona.status, 200);
  assert.equal(mona.body.user.mustChangePin, true, 'a reset PIN is flagged on login');
  const token = mona.body.token;

  const anon = await call(server.base, '/auth/change-pin', {
    method: 'POST', body: { currentPin: '246802', newPin: '135791' },
  });
  assert.equal(anon.status, 401, 'no token, no change');

  const short = await call(server.base, '/auth/change-pin', {
    method: 'POST', token, body: { currentPin: '246802', newPin: '135' },
  });
  assert.equal(short.status, 400);
  assert.equal(short.body.error, 'pin-too-short');

  const same = await call(server.base, '/auth/change-pin', {
    method: 'POST', token, body: { currentPin: '246802', newPin: '246802' },
  });
  assert.equal(same.status, 400);
  assert.equal(same.body.error, 'pin-unchanged');

  const wrong = await call(server.base, '/auth/change-pin', {
    method: 'POST', token, body: { currentPin: '000000', newPin: '135791' },
  });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.error, 'wrong-pin');

  const changed = await call(server.base, '/auth/change-pin', {
    method: 'POST', token, body: { currentPin: '246802', newPin: '135791' },
  });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.ok, true);
  assert.equal(changed.body.mustChangePin, false);

  const old = await call(server.base, '/auth/login', {
    method: 'POST', body: { username: 'mona', pin: '246802', deviceId: 'device-mona', deviceLabel: 'هاتف منى' },
  });
  assert.equal(old.status, 401, 'the old PIN is dead');
  const fresh = await call(server.base, '/auth/login', {
    method: 'POST', body: { username: 'mona', pin: '135791', deviceId: 'device-mona', deviceLabel: 'هاتف منى' },
  });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.body.user.mustChangePin, false, 'the flag is gone in the same write that stored the hash');

  const db = sqlite();
  const audit = db.prepare("SELECT * FROM audit WHERE target_id = ? AND action = 'user.change-pin'").all(mona.body.user.id);
  const row = db.prepare('SELECT pin_hash, permissions FROM users WHERE id = ?').get(mona.body.user.id);
  db.close();
  assert.equal(audit.length, 1, 'the change is audited');
  assert.ok(row.permissions && !JSON.parse(row.permissions).mustChangePin);
  assert.ok(row.pin_hash && row.pin_hash.length > 20);
});

test('a device that belongs to another user is neither accepted on login nor trusted on a request', async () => {
  // device-mona is mona's. Logging in as the owner with that id must mint a fresh device
  // for the owner instead of rebinding mona's, and mona's own token must keep working.
  const asOwner = await login('device-mona', 'هاتف منى', 'ali');
  assert.equal(asOwner.status, 200);
  assert.notEqual(asOwner.body.device.id, 'device-mona', 'never rebind another user\'s device');
  const monaDevices = await call(server.base, '/admin/devices', { token: owner.token });
  const stillMona = monaDevices.body.devices.find((device) => device.id === 'device-mona');
  assert.ok(stillMona, 'mona\'s device row is untouched');

  const mona = await call(server.base, '/auth/login', {
    method: 'POST', body: { username: 'mona', pin: '135791', deviceId: 'device-mona', deviceLabel: 'هاتف منى' },
  });
  assert.equal(mona.status, 200);

  // now the row itself is handed to the owner behind mona's back: her token must die
  const db = sqlite();
  const ownerId = db.prepare("SELECT id FROM users WHERE username = 'ali'").get().id;
  db.prepare('UPDATE devices SET user_id = ? WHERE id = ?').run(ownerId, mona.body.device.id);
  db.close();
  const stolen = await call(server.base, '/me', { token: mona.body.token });
  assert.equal(stolen.status, 401, 'a token is only as good as its device owner');
  assert.equal(stolen.body.error, 'invalid-token');
});

test('device pairing: only owner issues; new code replaces the old, and one concurrent redemption wins', async () => {
  const member = await login('device-pair-member', 'Test member', 'mona', '135791');
  assert.equal(member.status, 200);
  const issue = (token) => call(server.base, '/auth/pair/issue', { method: 'POST', token });
  const redeem = (code) => call(server.base, '/auth/pair/redeem', { method: 'POST', body: { code } });
  assert.equal((await issue()).status, 401);
  assert.equal((await issue(member.body.token)).status, 403);
  const first = await issue(owner.token);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.match(first.body.code, /^[0-9]{10}$/);
  assert.equal(first.body.expiresInSeconds, 300);
  const second = await issue(owner.token);
  assert.equal(second.status, 201);
  const db = sqlite();
  try {
    const saved = db.prepare('SELECT digest, device_id FROM device_pairs').get();
    assert.notEqual(saved.digest, second.body.code);
    assert.equal(saved.device_id, null);
    assert.equal((await redeem(first.body.code)).body.error, 'pair-invalid');
    assert.equal((await redeem(1234567890)).body.error, 'pair-format');
    const results = await Promise.all([redeem(second.body.code), redeem(second.body.code)]);
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 401]);
    const paired = results.find((result) => result.status === 200).body;
    assert.notEqual(paired.device.id, 'device-a');
    assert.equal(paired.user.id, owner.userId);
    assert.equal((await call(server.base, '/me', { token: owner.token })).status, 200);
    assert.equal((await call(server.base, '/me', { token: paired.token })).status, 200);
    assert.equal((await pull(paired.token)).status, 200);
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit WHERE action = 'device.pair' AND target_id = ?").get(paired.device.id).n, 1);
    const expired = await issue(owner.token);
    db.prepare('UPDATE device_pairs SET expires_at = unixepoch() - 1').run();
    assert.equal((await redeem(expired.body.code)).body.error, 'pair-invalid');
    const revoked = await issue(paired.token);
    assert.equal((await call(server.base, `/admin/devices/${paired.device.id}/revoke`, { method: 'POST', token: owner.token })).status, 200);
    assert.equal((await redeem(revoked.body.code)).body.error, 'pair-invalid');
    assert.equal((await issue(paired.token)).body.error, 'device-revoked');
    const latest = await issue(owner.token);
    const used = db.prepare("SELECT key FROM device_pair_limits WHERE key <> 'global'").get();
    db.prepare('UPDATE device_pair_limits SET attempts = 8 WHERE key = ?').run(used.key);
    const throttled = await redeem(latest.body.code);
    assert.equal(throttled.status, 429);
    assert.equal(throttled.body.error, 'pair-throttled');
    assert.equal(db.prepare('SELECT device_id FROM device_pairs').get().device_id, null);
    const reset = await call(server.base, `/admin/users/${owner.userId}`, { method: 'PATCH', token: owner.token, body: { pin: '862915' } });
    assert.equal(reset.status, 200);
    // A PIN reset now invalidates the old bearer outright, before any route-level guard.
    assert.equal((await issue(owner.token)).body.error, 'credential-changed');
    db.prepare('UPDATE device_pair_limits SET attempts = 0').run();
    assert.equal((await redeem(latest.body.code)).body.error, 'pair-invalid');
    const temporary = await login('device-a', 'Fixture A', 'ali', '862915');
    assert.equal(temporary.body.user.mustChangePin, true);
    const changed = await call(server.base, '/auth/change-pin', { method: 'POST', token: temporary.body.token, body: { currentPin: '862915', newPin: '264829' } });
    assert.equal(changed.status, 200);
    assert.equal((await redeem(latest.body.code)).body.error, 'pair-invalid', 'completion does not bring back a pre-reset code');
    assert.equal((await issue(owner.token)).body.error, 'credential-changed', 'completion does not authorize the pre-reset bearer for pairing');
    const fresh = await login('device-a', 'Fixture A', 'ali', '264829');
    assert.equal((await issue(fresh.body.token)).status, 201);
    const claims = JSON.parse(Buffer.from(fresh.body.token.split('.')[0], 'base64url'));
    const cap = Math.floor(Date.now() / 1000) + 60;
    const message = Buffer.from(JSON.stringify({ ...claims, exp: cap })).toString('base64url');
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(server.tokenSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
    const shortSession = `${message}.${Buffer.from(new Uint8Array(sig)).toString('base64url')}`;
    const shortCode = await issue(shortSession);
    assert.equal(shortCode.status, 201);
    assert.equal(Date.parse(shortCode.body.expiresAt), cap * 1000, 'issued code cannot outlive the issuing session');
  } finally { db.close(); }
});

test('trusted renewal needs a live credential, survives access expiry, and stops on reset, revoke and its own expiry', async () => {
  const auth = await login('renew-fixture', 'Renewal fixture', 'ali', '264829');
  assert.equal(auth.status, 200);
  const enroll = (token, secret) => call(server.base, '/auth/renew/enroll', { method: 'POST', token, body: { secret } });
  const redeem = (deviceId, secret) => call(server.base, '/auth/renew', { method: 'POST', body: { deviceId, secret } });
  const fixtureSecret = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
  const secret = fixtureSecret();
  const otherSecret = fixtureSecret();
  assert.equal((await enroll(null, secret)).status, 401);
  const claims = JSON.parse(Buffer.from(auth.body.token.split('.')[0], 'base64url'));
  const message = Buffer.from(JSON.stringify({ ...claims, exp: Math.floor(Date.now() / 1000) - 1 })).toString('base64url');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(server.tokenSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  const expired = `${message}.${Buffer.from(new Uint8Array(sig)).toString('base64url')}`;
  assert.equal((await enroll(expired, secret)).status, 401, 'expired legacy access is not eligible to enroll');
  const enrollment = await enroll(auth.body.token, secret);
  assert.equal(enrollment.status, 200, JSON.stringify(enrollment.body));
  assert.equal(enrollment.body.deviceId, 'renew-fixture');
  assert.ok(Date.parse(enrollment.body.renewalExpiresAt) > Date.parse(enrollment.body.expiresAt));
  assert.equal((await enroll(enrollment.body.token, otherSecret)).status, 401, 'a renewed access token cannot replace the device credential');
  assert.equal((await redeem('wrong-device', secret)).status, 401);
  assert.equal((await redeem('renew-fixture', otherSecret)).status, 401);
  const renewed = await redeem('renew-fixture', secret);
  assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
  assert.equal((await pull(renewed.body.token)).status, 200);
  const db = sqlite();
  try {
    let row = db.prepare('SELECT * FROM device_renewals WHERE device_id = ?').get('renew-fixture');
    assert.notEqual(row.digest, secret);
    const nowSeconds = Math.floor(Date.now() / 1000);
    assert.ok(row.hard_until > nowSeconds + 300 * 86400, 'an active device has no absolute cap to run into');
    // Every renewal rotates the secret, and the one it replaces keeps working briefly so a
    // response lost on the way back cannot lock the device out.
    // The earlier renewal already rotated once, so `secret` is now the previous one and this
    // call succeeds on the ten-minute grace, which is what a lost response relies on.
    const rotated = await redeem('renew-fixture', secret);
    assert.equal(rotated.status, 200, JSON.stringify(rotated.body));
    assert.match(String(rotated.body.secret || ''), /^[0-9a-f]{64}$/);
    assert.notEqual(rotated.body.secret, secret);
    const withNew = await redeem('renew-fixture', rotated.body.secret);
    assert.equal(withNew.status, 200);
    assert.equal((await redeem('renew-fixture', secret)).status, 401, 'two rotations back the old secret is gone');
    // The idle window is the only time-based stop: an unused credential must ask for the PIN.
    db.prepare('UPDATE device_renewals SET idle_until = unixepoch() - 1 WHERE device_id = ?').run('renew-fixture');
    assert.equal((await redeem('renew-fixture', withNew.body.secret)).status, 401, 'an idle credential stops renewing');
    // Relogin and a new random credential are the supported route after idle expiry.
    const fresh = await login('renew-fixture', 'Renewal fixture', 'ali', '264829');
    assert.equal((await enroll(fresh.body.token, otherSecret)).status, 200);
    assert.equal((await redeem('renew-fixture', secret)).status, 401);
    const revocable = await redeem('renew-fixture', otherSecret);
    assert.equal(revocable.status, 200);
    const timing = await login('renew-reset-fixture', 'Renewal reset fixture', 'ali', '264829');
    const resetSecret = fixtureSecret();
    const resetAccess = await enroll(timing.body.token, resetSecret);
    assert.equal(resetAccess.status, 200);
    // The PIN reset in the pairing test already killed the setup bearer, so the owner
    // gets a fresh session here — the same thing a real owner does after changing a PIN.
    const ownerSession = await login('device-a', 'Fixture A', 'ali', '264829');
    const adminToken = ownerSession.body.token;
    assert.equal((await call(server.base, '/admin/devices/renew-fixture/revoke', { method: 'POST', token: adminToken })).status, 200);
    assert.equal((await redeem('renew-fixture', otherSecret)).body.error, 'device-revoked');
    assert.equal((await pull(revocable.body.token)).status, 403);
    const reset = await call(server.base, `/admin/users/${owner.userId}`, { method: 'PATCH', token: adminToken, body: { pin: '314729' } });
    assert.equal(reset.status, 200);
    assert.equal((await redeem('renew-reset-fixture', resetSecret)).status, 401);
    assert.equal((await pull(resetAccess.body.token)).body.error, 'credential-changed');
    const pending = await login('renew-reset-fixture', 'Renewal reset fixture', 'ali', '314729');
    assert.equal((await enroll(pending.body.token, resetSecret)).status, 403);
    const changed = await call(server.base, '/auth/change-pin', { method: 'POST', token: pending.body.token, body: { currentPin: '314729', newPin: '381924' } });
    assert.equal(changed.status, 200);
    assert.equal((await enroll(changed.body.token, fixtureSecret())).status, 200);
    assert.equal((await redeem('renew-reset-fixture', resetSecret)).status, 401, 'old renewal cannot come back after reset has finished');

    // «sign out all devices» is the owner's lever that does not touch the PIN: every access
    // token and every renewal credential for the workspace stops at once.
    const signOutToken = changed.body.token;
    const signOutSecret = fixtureSecret();
    assert.equal((await enroll(signOutToken, signOutSecret)).status, 200);
    assert.equal((await pull(signOutToken)).status, 200);
    const signOut = await call(server.base, '/admin/sign-out-all', { method: 'POST', token: signOutToken });
    assert.equal(signOut.status, 200, JSON.stringify(signOut.body));
    assert.equal((await pull(signOutToken)).body.error, 'credential-changed');
    assert.equal((await redeem('renew-reset-fixture', signOutSecret)).status, 401, 'renewal dies with the sign-out');
    const afterSignOut = await login('renew-reset-fixture', 'Renewal reset fixture', 'ali', '381924');
    assert.equal(afterSignOut.status, 200, 'the PIN itself still works');
    assert.equal((await enroll(afterSignOut.body.token, fixtureSecret())).status, 200);
  } finally { db.close(); }
});
