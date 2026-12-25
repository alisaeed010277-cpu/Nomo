// Applying a bulk allocation plan, atomically.
//
// The plan is computed once for the preview and then written. Two things can go wrong
// between the preview and the write:
//   * the book moved (a payment was recorded, an invoice deleted) — the previewed plan is
//     then stale and must not be written;
//   * the write itself fails — a bulk save must not leave half its allocations behind.
//
// The store can do all of it in ONE IndexedDB transaction (payments + outbox + audit), so
// `commit` is expected to be atomic: it either applies every row or throws having written
// nothing. There are no compensating writes here on purpose — a second write to undo the
// first can itself fail, and it races the sync engine, which may already have queued the
// rows it saw.
//
// Nothing here talks to a store. The caller passes `commit`, so this is testable against a
// fake that fails on purpose.

/**
 * A comparable summary of a plan: what the user was shown, down to which voucher pays which
 * invoice. Two plans with the same fingerprint are the same allocation, so the commit can
 * recompute the plan inside its transaction and refuse if the answer moved.
 */
export function planFingerprint(plan) {
  if (!plan) return '';
  const canonical = (list) => (list || [])
    .map((allocation) => `${allocation.documentId}=${allocation.amount}`)
    .sort()
    .join(',');
  const rows = (plan.rows || []).map((row) => [
    row.paymentId,
    row.rev || 0,                    // the revision the preview read
    row.applied,
    canonical(row.existing),         // what the voucher already pointed at
    canonical(row.allocations),      // what the plan would add
  ].join('~')).sort();
  return [
    plan.paymentCount || 0,
    plan.invoiceCount || 0,
    plan.totalToApply || 0,
    plan.openBefore || 0,
    plan.unallocatedBefore || 0,
    rows.join('|'),
  ].join(':');
}

/**
 * What the card should say.
 * 'ready'  — there is money to spread and the user may move it.
 * 'none'   — everything is already pointed at invoices.
 * 'denied' — there is money to spread, but this user may not collect or pay for any of it.
 */
export function bulkCardState({ permitted, paymentCount, emptyBook = false }) {
  // An empty book has no parties, so permitted reads false; naming that
  // «no permission» on a fresh book is wrong. Empty wins over denied.
  if (emptyBook) return 'empty';
  if (!permitted) return 'denied';
  return paymentCount ? 'ready' : 'none';
}

/**
 * Writes the whole plan in one atomic commit.
 * commit(plan) must apply the whole plan or throw having applied none of it.
 */
export async function applyBulkAllocations({ plan, commit }) {
  const rows = (plan && plan.rows) || [];
  if (rows.length === 0) return { ok: true, applied: 0, written: 0 };
  try {
    const applied = await commit(plan);
    return { ok: true, applied, written: rows.length };
  } catch (error) {
    return { ok: false, applied: 0, written: 0, error: error && error.message ? error.message : String(error) };
  }
}
