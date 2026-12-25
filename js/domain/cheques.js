// Cheques: the state machine, the party-balance effect and the treasury effect.
// A cheque lives on the payment record as a nested object:
//   payment.cheque = { number, bankName, dueDate, status, statusDate, clearedAccountId,
//                      clearedDate, wasCleared }
// clearedDate/clearedAccountId remember where the money landed when it cleared;
// they survive a later bounce (with wasCleared) so the account statement can show
// the money arriving on clearedDate and leaving again on the bounce day, instead
// of the clearing vanishing retroactively.
// status is pending | cleared | bounced | cancelled. Nothing is ever deleted.
//
// Owner's rules (brief 3.5, open item 1):
//   a) party balance: the cheque counts from its payment date while pending or cleared;
//      it stops counting when bounced or cancelled (the debt comes back). With the
//      setting on 'التحصيل' it counts only once cleared.
//   b) treasury: a cheque touches an account only when cleared, on clearedDate, in
//      clearedAccountId. Pending and cancelled never touch any account. A cheque
//      that bounced AFTER clearing keeps both movements (in on clearedDate, back
//      out on the bounce statusDate); see computeAccountBalances in ledger.js.
//   c) status changes are normal edits (rev bump, audit row, synced).
//   d) pending -> cleared (تحصيل/صرف) | bounced | cancelled; cleared -> pending (undo) |
//      bounced (the bounce is recorded in ONE write, so the money never sits in the treasury
//      as if the cheque were still collected). A bounced cheque is final: it cannot go back
//      to pending and cannot be collected again — the same paper never bounces and then
//      clears. Undo needs a typed confirmation.

export const CHEQUE_STATUSES = ['pending', 'cleared', 'bounced', 'cancelled'];

export const CHEQUE_BALANCE_MODES = ['receipt', 'clearing'];

export const CHEQUE_ACTIONS = ['clear', 'bounce', 'cancel', 'undo'];

export function isChequePayment(payment) {
  return Boolean(payment && payment.method === 'cheque' && payment.cheque);
}

/** A legacy cheque with no status recorded reads as pending everywhere. */
export function chequeStatus(payment) {
  const status = payment && payment.cheque ? payment.cheque.status : null;
  return CHEQUE_STATUSES.includes(status) ? status : 'pending';
}

export function chequeOf(payment) {
  return (payment && payment.cheque) || null;
}

export function normaliseChequeMode(mode) {
  return CHEQUE_BALANCE_MODES.includes(mode) ? mode : 'receipt';
}

/** Does this payment still move the party's balance, given the cheque setting? */
export function chequeCountsForParty(payment, mode) {
  if (!isChequePayment(payment)) return true;
  const status = chequeStatus(payment);
  if (status === 'bounced' || status === 'cancelled') return false;
  if (normaliseChequeMode(mode) === 'clearing') return status === 'cleared';
  return status === 'pending' || status === 'cleared';
}

/**
 * The account movement a payment makes, or null when it makes none.
 * Cheques move money only at clearing; everything else moves on the payment date.
 */
export function paymentAccountEffect(payment) {
  const amount = Math.trunc(payment && payment.amount ? payment.amount : 0);
  const signed = payment && payment.direction === 'in' ? amount : -amount;
  if (!isChequePayment(payment)) {
    if (!payment || !payment.accountId) return null;
    return { accountId: payment.accountId, date: payment.date, amount: signed };
  }
  const cheque = payment.cheque;
  // A bounced-after-clearing cheque has TWO account movements (arrival +
  // reversal), which this single-effect helper cannot express; it returns null
  // and computeAccountBalances generates both. See ledger.js.
  if (cheque.status !== 'cleared' || !cheque.clearedAccountId) return null;
  return { accountId: cheque.clearedAccountId, date: cheque.clearedDate || cheque.statusDate || payment.date, amount: signed };
}

/** True when a payment is money actually received/paid in cash terms (for "today" figures). */
export function isImmediateMethod(method) {
  return method === 'cash' || method === 'transfer' || method === 'postal';
}

export const PAYMENT_METHODS = ['cash', 'transfer', 'postal', 'cheque'];

/** Which account kinds each method may use. Cheques pick their account at clearing. */
export const METHOD_ACCOUNT_KINDS = {
  cash: ['cash'],
  transfer: ['bank'],
  postal: ['postal'],
  cheque: [],
};

const ALLOWED_TRANSITIONS = {
  pending: ['cleared', 'bounced', 'cancelled'],
  cleared: ['pending', 'bounced'],
  bounced: [],
  cancelled: ['pending'],
};

/**
 * Validates and applies one cheque action.
 * Returns { ok, patch, error } where patch is the record patch to save.
 * `undo` returns the cheque to pending and clears the clearing date and account.
 */
export function applyChequeAction(payment, { action, date, accountId } = {}) {
  if (!isChequePayment(payment)) return { ok: false, error: 'cheque.missing' };
  const cheque = { ...payment.cheque };
  const current = chequeStatus(payment);
  if (action === 'clear') {
    if (current !== 'pending') return { ok: false, error: 'cheque.notPending' };
    if (!accountId) return { ok: false, error: 'validation.accountRequired' };
    if (!date) return { ok: false, error: 'validation.dateRequired' };
    return {
      ok: true,
      patch: { cheque: { ...cheque, status: 'cleared', statusDate: date, clearedDate: date, clearedAccountId: accountId, wasCleared: false } },
    };
  }
  if (action === 'bounce' || action === 'cancel') {
    if (!ALLOWED_TRANSITIONS[current] || !ALLOWED_TRANSITIONS[current].includes(action === 'bounce' ? 'bounced' : 'cancelled')) {
      return { ok: false, error: 'cheque.badTransition' };
    }
    if (action === 'bounce' && current === 'cleared') {
      // Money had actually landed: the bounce day is a real account movement,
      // so it needs its date, and the clearing (date + account) is kept, not
      // erased — the statement shows the arrival and the reversal.
      if (!date) return { ok: false, error: 'validation.dateRequired' };
      // A bounce before the clearing day would reverse money before it
      // arrived (F-24).
      const clearedDate = cheque.clearedDate || cheque.statusDate || null;
      if (clearedDate && String(date) < String(clearedDate)) {
        return { ok: false, error: 'cheque.bounceBeforeClearing' };
      }
      return {
        ok: true,
        patch: {
          cheque: {
            ...cheque,
            status: 'bounced',
            statusDate: date,
            clearedDate: cheque.clearedDate || cheque.statusDate || null,
            clearedAccountId: cheque.clearedAccountId || null,
            wasCleared: true,
          },
        },
      };
    }
    return {
      ok: true,
      patch: { cheque: { ...cheque, status: action === 'bounce' ? 'bounced' : 'cancelled', statusDate: date || null, clearedAccountId: null, clearedDate: null, wasCleared: false } },
    };
  }
  if (action === 'undo') {
    if (current === 'pending') return { ok: false, error: 'cheque.alreadyPending' };
    // a bounced cheque is final: undo would put the paper back in play and let it be collected
    // a second time, which would count the same money twice
    if (current === 'bounced') return { ok: false, error: 'cheque.bouncedFinal' };
    if (!ALLOWED_TRANSITIONS[current] || !ALLOWED_TRANSITIONS[current].includes('pending')) {
      return { ok: false, error: 'cheque.badTransition' };
    }
    return { ok: true, patch: { cheque: { ...cheque, status: 'pending', statusDate: null, clearedAccountId: null, clearedDate: null, wasCleared: false } } };
  }
  return { ok: false, error: 'cheque.unknownAction' };
}

export function chequeStatusLabelKey(status) {
  // Missing status (undefined, null or empty) is the legacy pending
  // cheque; an unknown stored code is named unknown on every screen and
  // paper — never a raw code, never a silent «pending» lie, and the
  // cheque actions still work on it (chequeStatus reads it pending for
  // the balance, and the first action writes a known status).
  if (status === undefined || status === null || status === '') return 'cheque.status.pending';
  return CHEQUE_STATUSES.includes(status) ? `cheque.status.${status}` : 'cheque.status.unknown';
}

const DAY_MS = 24 * 60 * 60 * 1000;

function dayNumber(iso) {
  const time = new Date(`${String(iso || '').slice(0, 10)}T00:00:00Z`).getTime();
  return Number.isFinite(time) ? Math.floor(time / DAY_MS) : null;
}

/**
 * Cheque alerts, split by direction (received from customers / issued to suppliers).
 * dueSoon: pending cheques whose due date is within `withinDays` (including today).
 * overdue: pending cheques whose due date has passed.
 */
export function chequeAlerts(payments, asOf, { withinDays = 7 } = {}) {
  const todayNumber = dayNumber(asOf);
  const result = { received: { dueSoon: [], overdue: [] }, issued: { dueSoon: [], overdue: [] } };
  if (todayNumber === null) return result;
  for (const payment of payments || []) {
    if (!isChequePayment(payment) || chequeStatus(payment) !== 'pending') continue;
    const due = dayNumber(payment.cheque.dueDate);
    if (due === null) continue;
    const daysLeft = due - todayNumber;
    const bucket = payment.direction === 'in' ? result.received : result.issued;
    const row = {
      paymentId: payment.id,
      partyId: payment.partyId,
      division: payment.division,
      number: payment.cheque.number || '',
      bankName: payment.cheque.bankName || '',
      dueDate: payment.cheque.dueDate,
      amount: Math.trunc(payment.amount || 0),
      daysLeft,
    };
    if (daysLeft < 0) bucket.overdue.push(row);
    else if (daysLeft <= withinDays) bucket.dueSoon.push(row);
  }
  for (const bucket of [result.received, result.issued]) {
    bucket.dueSoon.sort((a, b) => a.daysLeft - b.daysLeft);
    bucket.overdue.sort((a, b) => a.daysLeft - b.daysLeft);
  }
  return result;
}

/** Count of pending cheques that need attention today (due within 7 days or overdue). */
export function chequeUrgentCount(payments, asOf, options) {
  const alerts = chequeAlerts(payments, asOf, options);
  return alerts.received.dueSoon.length + alerts.received.overdue.length
    + alerts.issued.dueSoon.length + alerts.issued.overdue.length;
}
