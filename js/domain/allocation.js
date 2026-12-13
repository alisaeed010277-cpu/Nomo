// Allocation of shared expenses to the three divisions.
// Policies are versioned by effectiveFrom (a month): a change affects that month onward.
// Every split uses the largest-remainder method so shares sum to the total to the piaster.

import { distributeProportionally } from './money.js';
import { DIVISION_IDS } from '../config/divisions.js';

export const ALLOCATION_METHODS = ['fixedPercent', 'salesShare', 'equal', 'none'];

export function monthOf(date) {
  return String(date || '').slice(0, 7);
}

export function zeroShares() {
  return { chicks: 0, feed: 0, meds: 0 };
}

/** Latest policy for a scope that is effective in the given month. */
export function resolvePolicy(policies, scope, month) {
  const usable = (policies || [])
    .filter((policy) => policy.scope === scope && monthOf(policy.effectiveFrom) <= month)
    .slice()
    .sort((a, b) => (monthOf(a.effectiveFrom) < monthOf(b.effectiveFrom) ? 1 : -1));
  return usable[0] || null;
}

/** The policy that governs one shared expense category in one month. */
export function policyForCategory(policies, category, month) {
  return resolvePolicy(policies, category, month) || resolvePolicy(policies, 'default', month);
}

/** Splits an amount. Returns null when the policy does not allocate (method 'none' or missing). */
export function splitAmount(total, policy, salesByDivision) {
  const amount = Math.trunc(total || 0);
  if (amount === 0) return zeroShares();
  if (!policy || policy.method === 'none') return null;
  let weights;
  if (policy.method === 'fixedPercent') {
    const basis = policy.basisPoints || {};
    weights = {};
    for (const division of DIVISION_IDS) weights[division] = Math.max(0, Math.trunc(basis[division] || 0));
  } else if (policy.method === 'salesShare') {
    weights = {};
    for (const division of DIVISION_IDS) {
      const value = salesByDivision && salesByDivision[division] ? salesByDivision[division] : 0;
      weights[division] = Math.max(0, Math.trunc(value));
    }
    const sum = DIVISION_IDS.reduce((acc, division) => acc + weights[division], 0);
    if (sum === 0) {
      // No sales anywhere this month: fall back to an equal split so nothing stays unallocated.
      for (const division of DIVISION_IDS) weights[division] = 1;
    }
  } else {
    weights = {};
    for (const division of DIVISION_IDS) weights[division] = 1;
  }
  return distributeProportionally(amount, weights);
}

export function isPolicyValid(policy) {
  if (!policy) return false;
  if (policy.method !== 'fixedPercent') return true;
  const basis = policy.basisPoints || {};
  const sum = DIVISION_IDS.reduce((acc, division) => acc + Math.trunc(basis[division] || 0), 0);
  return sum === 10000 && DIVISION_IDS.every((division) => Math.trunc(basis[division] || 0) >= 0);
}

/**
 * Allocates every shared expense in the period.
 * salesByDivisionByMonth: { '2026-12': {chicks, feed, meds} } used by the salesShare method.
 */
export function allocateSharedExpenses({ expenses, policies, salesByDivisionByMonth }) {
  const byDivision = zeroShares();
  const byMonth = {};
  const byCategory = [];
  let unallocated = 0;
  let sharedTotal = 0;
  let allocatedTotal = 0;
  let policyConfigured = false;

  for (const expense of expenses || []) {
    if (expense.scope !== 'shared') continue;
    const amount = Math.trunc(expense.amount || 0);
    if (amount === 0) continue;
    sharedTotal += amount;
    const month = monthOf(expense.date);
    const policy = policyForCategory(policies, expense.category, month);
    if (policy) policyConfigured = true;
    const sales = (salesByDivisionByMonth && salesByDivisionByMonth[month]) || null;
    const shares = splitAmount(amount, policy, sales);
    if (!byMonth[month]) byMonth[month] = { byDivision: zeroShares(), unallocated: 0, total: 0 };
    byMonth[month].total += amount;
    if (!shares) {
      unallocated += amount;
      byMonth[month].unallocated += amount;
      byCategory.push({
        month,
        category: expense.category,
        total: amount,
        method: policy ? policy.method : null,
        allocated: false,
        shares: null,
        expenseIds: [expense.id],
      });
      continue;
    }
    allocatedTotal += amount;
    for (const division of DIVISION_IDS) {
      byDivision[division] += shares[division];
      byMonth[month].byDivision[division] += shares[division];
    }
    const existing = byCategory.find((row) => row.month === month && row.category === expense.category);
    if (existing && existing.allocated) {
      existing.total += amount;
      existing.expenseIds.push(expense.id);
      for (const division of DIVISION_IDS) existing.shares[division] += shares[division];
    } else if (existing && !existing.allocated) {
      existing.allocated = true;
      existing.method = policy.method;
      existing.total += amount;
      existing.shares = { ...shares };
      existing.expenseIds.push(expense.id);
    } else {
      byCategory.push({
        month,
        category: expense.category,
        total: amount,
        method: policy.method,
        allocated: true,
        shares: { ...shares },
        expenseIds: [expense.id],
      });
    }
  }

  byCategory.sort((a, b) => (a.month === b.month ? String(a.category).localeCompare(String(b.category), 'ar') : a.month < b.month ? 1 : -1));
  return {
    byDivision,
    byMonth,
    byCategory,
    sharedTotal,
    allocatedTotal,
    unallocated,
    policyConfigured,
    fullyAllocated: sharedTotal === allocatedTotal,
  };
}

