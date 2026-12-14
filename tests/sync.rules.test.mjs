// The store rules are defined once (js/sync/rules.js) and copied into the Worker.
// This test fails the build the moment the two copies drift apart, and it checks the
// validator itself on the cases the brief lists.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as rules from '../js/sync/rules.js';
import * as worker from '../backend/worker.js';

const ROOT = resolve(import.meta.dirname, '..');

function block(file, name) {
  const source = readFileSync(resolve(ROOT, file), 'utf8');
  const start = `// ===== ${name} BEGIN =====`;
  const end = `// ===== ${name} END =====`;
  const from = source.indexOf(start);
  const to = source.indexOf(end);
  assert.ok(from !== -1 && to !== -1, `${name} markers missing in ${file}`);
  return source.slice(from + start.length, to).trim();
}

test('the worker carries a byte-identical copy of the rules', () => {
  for (const name of ['RULES-DATA', 'RULES-CODE']) {
    assert.equal(block('backend/worker.js', name), block('js/sync/rules.js', name), `${name} differs between the two files`);
  }
});

test('the parsed tables are identical', () => {
  assert.deepEqual(worker.STORE_RULES, rules.STORE_RULES);
  assert.deepEqual(worker.SYNC_LIMITS, rules.SYNC_LIMITS);
  assert.deepEqual(worker.IMMUTABLE_FIELDS, rules.IMMUTABLE_FIELDS);
});

const stamp = '2026-12-13T10:00:00.000Z';
const base = {
  createdAt: stamp,
  updatedAt: stamp,
  createdBy: 'user_1',
  updatedBy: 'user_1',
  deviceId: 'device_1',
  deletedAt: null,
  rev: 1,
};

const validParty = {
  ...base,
  id: 'party-1',
  division: 'feed',
  name: 'مزرعة النور',
  nameNormalized: 'مزرعه النور',
  phone: '0100',
  address: 'العاشر',
  notes: '',
  creditLimit: 500000,
  isCustomer: true,
  isSupplier: false,
  linkGroupId: null,
};

test('a valid record passes', () => {
  assert.deepEqual(rules.validateBody('parties', validParty), { ok: true, reason: null });
});

test('unknown stores and unknown fields are rejected', () => {
  assert.equal(rules.validateBody('nope', validParty).reason, 'unknown-store');
  const withExtra = { ...validParty, sneaky: 'x' };
  assert.equal(rules.validateBody('parties', withExtra).reason, 'unknown-field:sneaky');
});

test('money must be an integer and inside the allowed range', () => {
  assert.equal(rules.validateBody('parties', { ...validParty, creditLimit: 12.5 }).reason, 'invalid-field:creditLimit');
  assert.equal(rules.validateBody('parties', { ...validParty, creditLimit: 1e15 }).reason, 'invalid-field:creditLimit');
  assert.equal(rules.validateBody('parties', { ...validParty, creditLimit: null }).ok, true);
});

test('required fields and enums are enforced', () => {
  const noName = { ...validParty };
  delete noName.name;
  assert.equal(rules.validateBody('parties', noName).reason, 'missing-field:name');
  assert.equal(rules.validateBody('parties', { ...validParty, division: 'poultry' }).reason, 'invalid-field:division');
});

test('a document body is validated line by line', () => {
  const document = {
    ...base,
    id: 'doc-1',
    division: 'feed',
    type: 'sale',
    number: 'FD-S-A-0001',
    date: '2026-12-13',
    dueDate: '',
    partyId: 'party-1',
    lines: [{ itemId: 'item-1', index: 0, qty3: 1000, unit: 'كيلو', unitPrice: 2500, discountType: 'amount', discountValue: 0, lotNo: '', expiry: '' }],
    invoiceDiscount: { type: 'amount', value: 0 },
    paidNow: 0,
    paidAccountId: null,
    notes: '',
    sourceDocumentId: null,
    status: 'posted',
  };
  assert.equal(rules.validateBody('documents', document).ok, true);
  const badLine = { ...document, lines: [{ ...document.lines[0], unitPrice: 25.5 }] };
  assert.equal(rules.validateBody('documents', badLine).reason, 'invalid-field:lines');
  const badType = { ...document, type: 'invoice' };
  assert.equal(rules.validateBody('documents', badType).reason, 'invalid-field:type');
});

test('a local secret is never an allowed field', () => {
  const settings = {
    ...base,
    id: 'private',
    theme: 'auto',
    negativeStockAllowed: true,
    chicksDefaultTracksStock: true,
    nearExpiryThresholds: [30, 60],
    categories: {},
    divisionNames: {},
    quickUnlock: { enabled: true, salt: 'aa', hash: 'bb', iterations: 100000 },
  };
  assert.equal(rules.validateBody('settings', settings).reason, 'unknown-field:quickUnlock');
});

test('scopes: the owner sees everything, a member sees its divisions and shared rows', () => {
  const owner = { role: 'owner' };
  const member = { role: 'accountant', divisions: ['feed'] };
  const feedRow = { store: 'parties', body: { division: 'feed' } };
  const medsRow = { store: 'parties', body: { division: 'meds' } };
  const sharedRow = { store: 'transfers', body: {} };
  const sharedDivision = { store: 'accounts', body: { division: 'shared' } };
  const publicSettings = { store: 'settings', body: { id: 'public' } };
  const privateSettings = { store: 'settings', body: { id: 'private' } };
  assert.equal(rules.visibleTo(owner, medsRow), true);
  assert.equal(rules.visibleTo(member, feedRow), true);
  assert.equal(rules.visibleTo(member, medsRow), false);
  assert.equal(rules.visibleTo(member, sharedRow), true);
  assert.equal(rules.visibleTo(member, sharedDivision), true);
  assert.equal(rules.visibleTo(member, publicSettings), true);
  assert.equal(rules.visibleTo(member, privateSettings), false);
  assert.equal(rules.visibleTo(null, feedRow), false);
});

test('redact strips the never-synced fields and leaves everything else', () => {
  const row = { store: 'settings', body: { id: 'private', theme: 'dark', quickUnlock: { hash: 'x' } } };
  const clean = rules.redact({ role: 'owner' }, row);
  assert.equal(clean.body.quickUnlock, undefined);
  assert.equal(clean.body.theme, 'dark');
  assert.equal(row.body.quickUnlock.hash, 'x', 'the input row is not mutated');
});

test('the private settings row carries two device-only fields, and both are stripped', () => {
  // userNames is a local display cache (the id -> name map behind «أنشأها» and the audit
  // report); sending it got the whole settings row rejected with unknown-field:userNames,
  // so private settings never reached the server at all.
  assert.deepEqual(rules.STORE_RULES.settings.neverSync, ['quickUnlock', 'userNames']);
  const body = { id: 'private', theme: 'dark', creditDaysCustomer: 40, userNames: { u1: 'علي' }, quickUnlock: { hash: 'x' } };
  const clean = rules.redact({ role: 'owner' }, { store: 'settings', body });
  assert.deepEqual(Object.keys(clean.body).sort(), ['creditDaysCustomer', 'id', 'theme']);
  assert.equal(body.userNames.u1, 'علي', 'the local row keeps its names');
});

test('a settings body carrying the older digits field is declared, not rejected as unknown', () => {
  // digits was in the deployed Worker before the client dropped it in migration v5; the
  // field stays declared in both copies so an older device's settings row is still accepted.
  assert.equal(rules.STORE_RULES.settings.fields.digits, 'string');
  const result = rules.validateBody('settings', { id: 'public', businessName: 'نمو', digits: 'western' });
  assert.equal(result.ok, true, JSON.stringify(result));
});
