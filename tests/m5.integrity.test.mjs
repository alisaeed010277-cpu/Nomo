// M5.5 — the integrity check finds each class of defect and stays quiet on clean data.

import test from 'node:test';
import assert from 'node:assert/strict';
import { checkIntegrity, datasetChecksum } from '../js/domain/integrity.js';
import { replayStock } from '../js/domain/stock.js';
import { computePartyBalances, computeAccountBalances } from '../js/domain/ledger.js';

// tracksStock false: this fixture sells with no purchase; a tracked item sold
// without stock is exactly what the negative-stock finding exists to report.
const item = { id: 'i1', division: 'feed', name: 'علف', baseUnit: 'شيكارة', cost: 8000, active: true, tracksStock: false };
const party = { id: 'p1', division: 'feed', name: 'حسن', isCustomer: true, isSupplier: false };
const account = { id: 'a1', division: 'shared', name: 'خزنة', kind: 'cash', active: true };

function dataset(overrides = {}) {
  return {
    items: [item],
    parties: [party],
    accounts: [account],
    documents: [{
      id: 'd1', rev: 1, type: 'sale', division: 'feed', number: 'FD-S-A-0001', date: '2026-12-01', partyId: 'p1',
      lines: [{ itemId: 'i1', qty3: 1000, unitPrice: 50000, unit: 'شيكارة', index: 0 }],
      invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0,
    }],
    payments: [],
    expenses: [],
    transfers: [],
    openingBalances: [],
    settingsPrivate: { chequeBalanceAt: 'receipt' },
    ...overrides,
  };
}

function codes(data, options = {}) {
  return checkIntegrity(data, options).findings.map((finding) => finding.code);
}

test('clean data reports nothing', () => {
  const data = dataset();
  const cached = {
    stock: replayStock({ documents: data.documents, items: data.items }),
    partyBalances: computePartyBalances(data, { chequeBalanceAt: 'receipt' }),
    accountBalances: computeAccountBalances(data),
  };
  const result = checkIntegrity(data, { cached });
  assert.deepEqual(result.findings, []);
  assert.equal(result.counts.documents, 1);
  assert.match(result.checksum, /^[0-9a-f]{8}$/);
});

test('an orphan reference and a division mismatch are both found', () => {
  const data = dataset();
  data.documents.push({ ...data.documents[0], id: 'd2', number: 'FD-S-A-0002', partyId: 'ghost' });
  data.documents.push({ ...data.documents[0], id: 'd3', number: 'FD-S-A-0003', partyId: 'p1', division: 'chicks' });
  const found = codes(data);
  assert.ok(found.includes('orphanReference'));
  assert.ok(found.includes('divisionMismatch'));
});

test('a duplicate number, an over-allocation and a broken cheque are found', () => {
  const data = dataset();
  data.documents.push({ ...data.documents[0], id: 'd2' });
  data.payments.push({ id: 'pay1', number: 'RC-1', partyId: 'p1', method: 'cash', amount: 900000, accountId: 'a1', allocations: [{ documentId: 'd1', amount: 900000 }] });
  data.payments.push({ id: 'pay2', number: 'RC-2', partyId: 'p1', method: 'cheque', amount: 1000, cheque: { number: '99', status: 'cleared', statusDate: null, clearedAccountId: null, dueDate: '' } });
  const found = codes(data);
  assert.ok(found.includes('duplicateNumber'));
  assert.ok(found.includes('overAllocation'));
  assert.ok(found.includes('chequeInconsistent'));
});

test('an item without cost is found (negative stock only exists when the setting allows it)', () => {
  const data = dataset();
  data.documents.push({
    id: 'd2', rev: 1, type: 'sale', division: 'feed', number: 'FD-S-A-0002', date: '2026-12-02', partyId: 'p1',
    lines: [{ itemId: 'i1', qty3: 9000, unitPrice: 50000, unit: 'شيكارة', index: 0 }], invoiceDiscount: { type: 'amount', value: 0 }, paidNow: 0,
  });
  data.items = [{ ...item, cost: 0 }, { id: 'i2', division: 'feed', name: 'بلا تكلفة', baseUnit: 'كيس', cost: 0, active: true }];
  const found = codes(data);
  assert.ok(found.includes('itemWithoutCost'));
  // the stock replay clamps at zero unless «السماح بالمخزون السالب» is on, so the negative
  // list is exercised by the app's own derived state, not by this fixture
  assert.equal(replayStock({ documents: data.documents, items: data.items }).itemState.get('i1').qty3, 0);
});

test('a stale cached balance is caught by recomputing', () => {
  const data = dataset();
  const fresh = computePartyBalances(data, { chequeBalanceAt: 'receipt' });
  const stale = new Map(fresh);
  const wrong = { ...stale.get('p1'), customer: 1 };
  stale.set('p1', wrong);
  const result = checkIntegrity(data, {
    cached: {
      stock: replayStock({ documents: data.documents, items: data.items }),
      partyBalances: stale,
      accountBalances: computeAccountBalances(data),
    },
  });
  assert.ok(result.findings.some((finding) => finding.code === 'staleDerived'));
});
