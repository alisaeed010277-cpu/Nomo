// Allocation and the profit identity, for every method.

import test from 'node:test';
import assert from 'node:assert/strict';
import { splitAmount, resolvePolicy, policyForCategory, allocateSharedExpenses, isPolicyValid } from '../js/domain/allocation.js';
import { computeProfit, profitIdentityHolds, netSalesByMonth, incomeStatement } from '../js/domain/profit.js';
import { replayStock } from '../js/domain/stock.js';

const items = [
  { id: 'i1', division: 'chicks', baseUnit: 'كتكوت', tracksStock: true, defaultCost: 1000, altUnits: [] },
  { id: 'i2', division: 'feed', baseUnit: 'كيلو', tracksStock: true, defaultCost: 2000, altUnits: [] },
  { id: 'i3', division: 'meds', baseUnit: 'عبوة', tracksStock: true, defaultCost: 3000, altUnits: [] },
];

function doc(id, type, division, itemId, date, qty3, unitPrice, unit) {
  return {
    id,
    type,
    division,
    partyId: 'p1',
    date,
    createdAt: `${date}T00:00:00.000Z`,
    number: id,
    status: 'posted',
    paidNow: 0,
    invoiceDiscount: { type: 'amount', value: 0 },
    lines: [{ itemId, qty3, unitPrice, unit, discountType: 'amount', discountValue: 0 }],
  };
}

const documents = [
  doc('p1', 'purchase', 'chicks', 'i1', '2026-01-02', 1000, 1000, 'كتكوت'),
  doc('s1', 'sale', 'chicks', 'i1', '2026-01-05', 1000, 2000, 'كتكوت'),
  doc('p2', 'purchase', 'feed', 'i2', '2026-01-02', 1000, 2000, 'كيلو'),
  doc('s2', 'sale', 'feed', 'i2', '2026-01-06', 1000, 3000, 'كيلو'),
  doc('p3', 'purchase', 'meds', 'i3', '2026-01-02', 1000, 3000, 'عبوة'),
  doc('s3', 'sale', 'meds', 'i3', '2026-01-07', 1000, 5000, 'عبوة'),
];

const expenses = [
  { id: 'e1', scope: 'shared', category: 'إيجار', amount: 10000, date: '2026-01-10', accountId: 'a' },
  { id: 'e2', scope: 'shared', category: 'كهرباء', amount: 5000, date: '2026-01-12', accountId: 'a' },
  { id: 'e3', scope: 'feed', category: 'نقل', amount: 2000, date: '2026-01-15', accountId: 'a' },
];

const range = { from: '2026-01-01', to: '2026-01-31' };

function policy(scope, method, basisPoints, effectiveFrom = '2026-01-01') {
  return { id: `${scope}-${method}-${effectiveFrom}`, scope, method, basisPoints, effectiveFrom };
}

test('fixed percent shares always sum to the total', () => {
  const shares = splitAmount(10000, policy('default', 'fixedPercent', { chicks: 3334, feed: 3333, meds: 3333 }), null);
  assert.equal(shares.chicks + shares.feed + shares.meds, 10000);
  const awkward = splitAmount(7, policy('default', 'fixedPercent', { chicks: 3334, feed: 3333, meds: 3333 }), null);
  assert.equal(awkward.chicks + awkward.feed + awkward.meds, 7);
});

test('method none leaves the amount unallocated', () => {
  assert.equal(splitAmount(5000, policy('default', 'none', null), null), null);
  assert.equal(splitAmount(5000, null, null), null);
});

test('policies are versioned by effectiveFrom', () => {
  const policies = [
    policy('default', 'equal', null, '2026-01-01'),
    policy('default', 'salesShare', null, '2026-04-01'),
  ];
  assert.equal(resolvePolicy(policies, 'default', '2026-03').method, 'equal');
  assert.equal(resolvePolicy(policies, 'default', '2026-04').method, 'salesShare');
  assert.equal(resolvePolicy(policies, 'default', '2025-12'), null);
});

test('a category override wins over the default policy', () => {
  const policies = [
    policy('default', 'equal', null),
    policy('إيجار', 'fixedPercent', { chicks: 10000, feed: 0, meds: 0 }),
  ];
  assert.equal(policyForCategory(policies, 'إيجار', '2026-01').scope, 'إيجار');
  assert.equal(policyForCategory(policies, 'كهرباء', '2026-01').scope, 'default');
});

test('fixedPercent policy validity requires 10000 basis points', () => {
  assert.equal(isPolicyValid(policy('default', 'fixedPercent', { chicks: 5000, feed: 3000, meds: 2000 })), true);
  assert.equal(isPolicyValid(policy('default', 'fixedPercent', { chicks: 5000, feed: 3000, meds: 1000 })), false);
  assert.equal(isPolicyValid(policy('default', 'equal', null)), true);
});

test('shared expenses are allocated per month and category, exactly', () => {
  const allocation = allocateSharedExpenses({
    expenses,
    policies: [policy('default', 'fixedPercent', { chicks: 5000, feed: 3000, meds: 2000 })],
    salesByDivisionByMonth: { '2026-01': { chicks: 1000, feed: 2000, meds: 3000 } },
  });
  assert.equal(allocation.sharedTotal, 15000);
  assert.equal(allocation.allocatedTotal, 15000);
  assert.equal(allocation.unallocated, 0);
  assert.equal(allocation.byDivision.chicks + allocation.byDivision.feed + allocation.byDivision.meds, 15000);
  assert.equal(allocation.byDivision.chicks, 7500);
});

test('salesShare uses net sales of the same month', () => {
  const allocation = allocateSharedExpenses({
    expenses,
    policies: [policy('default', 'salesShare', null)],
    salesByDivisionByMonth: netSalesByMonth(documents, range),
  });
  assert.equal(allocation.allocatedTotal, 15000);
  assert.ok(allocation.byDivision.chicks > 0); // chicks net sales = 2000
  assert.ok(allocation.byDivision.meds > allocation.byDivision.chicks);
  assert.equal(allocation.byDivision.chicks + allocation.byDivision.feed + allocation.byDivision.meds, 15000);
});

test('profit identity holds for fixedPercent, salesShare and equal', () => {
  for (const method of ['fixedPercent', 'salesShare', 'equal']) {
    const policies = [policy('default', method, { chicks: 3334, feed: 3333, meds: 3333 })];
    const stock = replayStock({ documents, items });
    const profit = computeProfit({ documents, docCosts: stock.docCosts, expenses, policies, range });
    assert.equal(profit.unallocatedShared, 0, `${method} must allocate everything`);
    assert.equal(profitIdentityHolds(profit), true, `${method} must satisfy the identity`);
    const sum = ['chicks', 'feed', 'meds'].reduce((acc, division) => acc + profit.divisions[division].netProfit, 0);
    assert.equal(sum, profit.companyNetProfit);
  }
});

test('company net profit does not depend on the allocation method', () => {
  const results = ['fixedPercent', 'salesShare', 'equal', 'none'].map((method) => {
    const stock = replayStock({ documents, items });
    const policies = [policy('default', method, { chicks: 5000, feed: 3000, meds: 2000 })];
    return computeProfit({ documents, docCosts: stock.docCosts, expenses, policies, range }).companyNetProfit;
  });
  assert.equal(new Set(results).size, 1);
});

test('without a policy the identity reports unallocated shared expenses', () => {
  const stock = replayStock({ documents, items });
  const profit = computeProfit({ documents, docCosts: stock.docCosts, expenses, policies: [], range });
  assert.equal(profit.policyConfigured, false);
  assert.equal(profit.unallocatedShared, 15000);
  assert.equal(profitIdentityHolds(profit), false);
  assert.equal(profit.companyNetProfit, profit.contributionTotal - profit.sharedExpenses);
});

test('contribution margin excludes shared expenses and includes direct ones', () => {
  const stock = replayStock({ documents, items });
  const profit = computeProfit({ documents, docCosts: stock.docCosts, expenses, policies: [policy('default', 'equal', null)], range });
  const feed = profit.divisions.feed;
  assert.equal(feed.directExpenses, 2000);
  assert.equal(feed.contributionMargin, feed.grossProfit - 2000);
  assert.equal(profit.divisions.chicks.directExpenses, 0);
});

test('income statement rows reconcile to the division net profit', () => {
  const stock = replayStock({ documents, items });
  const statement = incomeStatement({
    division: 'feed',
    documents,
    docCosts: stock.docCosts,
    expenses,
    policies: [policy('default', 'equal', null)],
    range,
  });
  assert.equal(statement.netProfit, statement.rows.find((row) => row.key === 'contributionMargin').amount - statement.allocatedShared);
});
