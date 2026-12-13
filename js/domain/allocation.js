// Shared-expense allocation. All money integer piasters.
// Largest-remainder split so shares sum EXACTLY to total.
export const DIVISIONS = ['chicks', 'feed', 'meds'];

export function splitLargestRemainder(total, weights) {
  // weights: {chicks, feed, meds} non-negative numbers (basis points or sales)
  const wsum = DIVISIONS.reduce((a, d) => a + Math.max(0, weights[d] || 0), 0);
  const out = { chicks: 0, feed: 0, meds: 0 };
  if (total === 0) return out;
  if (wsum === 0) {
    // equal fallback only when caller asks equal; here distribute equally to keep sum exact
    return splitLargestRemainder(total, { chicks: 1, feed: 1, meds: 1 });
  }
  const sign = total < 0 ? -1 : 1;
  const absTotal = Math.abs(total);
  let assigned = 0;
  const remainders = [];
  for (const d of DIVISIONS) {
    const exact = (absTotal * Math.max(0, weights[d] || 0)) / wsum;
    const base = Math.floor(exact);
    out[d] = base;
    assigned += base;
    remainders.push({ d, rem: exact - base });
  }
  remainders.sort((a, b) => b.rem - a.rem || DIVISIONS.indexOf(a.d) - DIVISIONS.indexOf(b.d));
  let left = absTotal - assigned;
  for (let i = 0; left > 0; i = (i + 1) % remainders.length) {
    out[remainders[i].d] += 1;
    left -= 1;
  }
  for (const d of DIVISIONS) out[d] *= sign;
  return out;
}

// Pick policy for (month 'YYYY-MM', category): category override wins over default;
// among matching, latest effectiveFrom <= month wins. Returns null if none.
export function policyFor(policies, month, category) {
  const live = policies.filter((p) => !p.deletedAt && p.effectiveFrom <= month);
  const byScope = (scope) => live
    .filter((p) => p.scope === scope)
    .sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? 1 : -1))[0] || null;
  return byScope(category) || byScope('default');
}

// Allocate shared expenses for a month.
// sharedExpenses: [{category, amount}] already filtered to month & scope shared & not deleted.
// netSalesByDivision: {chicks, feed, meds} piasters for same month (for salesShare).
// Returns { shares:{div:piasters}, byCategory:{cat:{div:piasters}}, hasPolicy, unallocated }
export function allocateMonth(policies, month, sharedExpenses, netSalesByDivision) {
  const byCat = {};
  for (const e of sharedExpenses) byCat[e.category] = (byCat[e.category] || 0) + e.amount;
  const shares = { chicks: 0, feed: 0, meds: 0 };
  const byCategory = {};
  let hasPolicy = false;
  let unallocated = 0;
  for (const [cat, total] of Object.entries(byCat)) {
    const pol = policyFor(policies, month, cat);
    if (!pol || pol.method === 'none') {
      byCategory[cat] = { chicks: 0, feed: 0, meds: 0 };
      unallocated += total;
      continue;
    }
    hasPolicy = true;
    let weights;
    if (pol.method === 'fixedPercent') weights = pol.basisPoints || {};
    else if (pol.method === 'equal') weights = { chicks: 1, feed: 1, meds: 1 };
    else if (pol.method === 'salesShare') {
      weights = {
        chicks: Math.max(0, netSalesByDivision.chicks || 0),
        feed: Math.max(0, netSalesByDivision.feed || 0),
        meds: Math.max(0, netSalesByDivision.meds || 0),
      };
      if (weights.chicks + weights.feed + weights.meds === 0) weights = { chicks: 1, feed: 1, meds: 1 };
    } else weights = { chicks: 1, feed: 1, meds: 1 };
    const split = splitLargestRemainder(total, weights);
    byCategory[cat] = split;
    for (const d of DIVISIONS) shares[d] += split[d];
  }
  // hasPolicy means a usable policy exists for the month at all (even with no expenses)
  if (!hasPolicy) hasPolicy = !!policyFor(policies, month, '__none__');
  return { shares, byCategory, hasPolicy, unallocated };
}
