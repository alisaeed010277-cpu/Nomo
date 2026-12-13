// Migration: a version 1 database upgrades to the current version without data loss.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeIndexedDB } from './fixtures/fake-idb.mjs';
import { openDatabase, createDbAccess, migrateSnapshot, migrateRecord, SCHEMA_VERSION, SYNCED_STORES } from '../js/db.js';

const v1Fixture = {
  parties: [
    { id: 'p1', division: 'feed', name: 'أحمد', deletedAt: null, rev: 1 },
    { id: 'p2', division: 'meds', name: 'شركة', deletedAt: null, rev: 3 },
  ],
  openingBalances: [
    { id: 'o1', partyId: 'p1', role: 'customer', amount: 5000 },
    { id: 'o2', partyId: 'p2', role: 'supplier', amount: 7000 },
    { id: 'o3', partyId: 'missing', role: 'customer', amount: 100 },
  ],
  accounts: [
    { id: 'a1', name: 'خزنة', kind: 'cash', scope: 'shared', openingBalance: 1000 },
    { id: 'a2', name: 'بنك', kind: 'bank', scope: 'feed', openingBalance: 2000 },
  ],
};

test('migrateSnapshot backfills division on openingBalances and accounts', () => {
  const migrated = migrateSnapshot(v1Fixture, 1);
  assert.equal(migrated.openingBalances[0].division, 'feed');
  assert.equal(migrated.openingBalances[1].division, 'meds');
  assert.equal(migrated.openingBalances[2].division, 'shared');
  assert.equal(migrated.accounts[0].division, 'shared');
  assert.equal(migrated.accounts[1].division, 'feed');
  assert.equal(migrated.parties.length, 2);
  assert.equal(migrated.openingBalances[0].amount, 5000);
});

test('migration is idempotent', () => {
  const once = migrateSnapshot(v1Fixture, 1);
  const twice = migrateSnapshot(once, 1);
  assert.deepEqual(twice, once);
  const record = { id: 'x', partyId: 'p1', role: 'customer', amount: 1, division: 'feed' };
  assert.deepEqual(migrateRecord('openingBalances', record, 2, { partyDivision: () => 'meds' }), record);
});

test('a real version 1 database upgrades in place and keeps every record', async () => {
  const factory = createFakeIndexedDB();
  // Build a version 1 database by hand: parties, openingBalances and accounts only.
  const old = await new Promise((resolve, reject) => {
    const request = factory.open('mig-test', 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('parties', { keyPath: 'id' });
      db.createObjectStore('openingBalances', { keyPath: 'id' });
      db.createObjectStore('accounts', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise((resolve, reject) => {
    const tx = old.transaction(['parties', 'openingBalances', 'accounts'], 'readwrite');
    for (const record of v1Fixture.parties) tx.objectStore('parties').put(record);
    for (const record of v1Fixture.openingBalances) tx.objectStore('openingBalances').put(record);
    for (const record of v1Fixture.accounts) tx.objectStore('accounts').put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  old.close();

  const upgraded = await openDatabase({ factory, name: 'mig-test' });
  assert.equal(upgraded.version, SCHEMA_VERSION);
  const access = createDbAccess(upgraded);
  const openingBalances = await access.getAll('openingBalances');
  const accounts = await access.getAll('accounts');
  const parties = await access.getAll('parties');
  assert.equal(parties.length, 2);
  assert.equal(openingBalances.length, 3);
  assert.equal(accounts.length, 2);
  assert.equal(openingBalances.find((row) => row.id === 'o1').division, 'feed');
  assert.equal(openingBalances.find((row) => row.id === 'o1').amount, 5000);
  assert.equal(accounts.find((row) => row.id === 'a1').division, 'shared');
  for (const store of SYNCED_STORES) {
    assert.ok(upgraded.objectStoreNames.contains(store), `store ${store} must exist`);
  }
  access.close();
});
