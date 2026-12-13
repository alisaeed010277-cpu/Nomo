// DORMANT MODULE TESTS — js/domain/allocation.js is no longer imported by any screen.
// M3 removed the allocation idea (shared expenses are never split across divisions), but
// the module and its tests stay on disk so existing records and the sync rules remain
// valid. Nothing here runs inside the app.

import test from 'node:test';
import assert from 'node:assert/strict';
import { splitAmount, resolvePolicy, policyForCategory, allocateSharedExpenses, isPolicyValid } from '../js/domain/allocation.js';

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

test('sales share weights by the month net sales and falls back to equal', () => {
  const sales = { chicks: 600000, feed: 300000, meds: 100000 };
  const shares = splitAmount(10000, policy('default', 'salesShare', null), sales);
  assert.equal(shares.chicks, 6000);
  assert.equal(shares.feed, 3000);
  assert.equal(shares.meds, 1000);
  const zero = splitAmount(3, policy('default', 'salesShare', null), { chicks: 0, feed: 0, meds: 0 });
  assert.equal(zero.chicks + zero.feed + zero.meds, 3);
});

test('a fixed percent policy is valid only when it sums to 100%', () => {
  assert.equal(isPolicyValid(policy('default', 'fixedPercent', { chicks: 5000, feed: 3000, meds: 2000 })), true);
  assert.equal(isPolicyValid(policy('default', 'fixedPercent', { chicks: 5000, feed: 3000, meds: 1000 })), false);
  assert.equal(isPolicyValid(policy('default', 'equal', null)), true);
});

test('allocateSharedExpenses still works for old records', () => {
  const expenses = [
    { id: 'e1', scope: 'shared', category: 'إيجار', amount: 10000, date: '2026-01-10' },
    { id: 'e2', scope: 'feed', category: 'نقل', amount: 2000, date: '2026-01-12' },
  ];
  const result = allocateSharedExpenses({ expenses, policies: [policy('default', 'equal', null)], salesByDivisionByMonth: {} });
  assert.equal(result.sharedTotal, 10000);
  assert.equal(result.allocatedTotal, 10000);
  assert.equal(result.unallocated, 0);
  assert.equal(result.byDivision.chicks + result.byDivision.feed + result.byDivision.meds, 10000);
});
