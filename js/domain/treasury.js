// Treasury helpers: today's collections and payments, account totals, and the
// "where the money went" reading of the accounts.
//
// Brief 3.5:
//   'تحصيل اليوم'  = receipts dated today by cash/bank/postal (including 'مدفوع الآن'
//                    on sales) + cheques cleared today.
//   'سداد اليوم'   = supplier payments dated today by cash/bank/postal (including
//                    'مدفوع الآن' on purchases) + cheques cleared today (issued).
//   'شيكات مستلمة/مصروفة اليوم' count cheques handed over today whatever their
//   status now is (a cheque received and cleared the same day was still received
//   today); only a cancelled cheque never happened. Cleared-today is separate.
// Cheques never count as cash on the day they are handed over; they count at clearing.

import { isChequePayment, isImmediateMethod } from './cheques.js';

/** Money that entered or left the accounts through an invoice's 'مدفوع الآن'. */
export function documentPaidNowFlows(document) {
  const amount = Math.trunc(document.paidNow || 0);
  if (!amount) return 0;
  const method = document.paidMethod || 'cash';
  if (!isImmediateMethod(method)) return 0;
  if (document.type === 'sale') return amount;
  if (document.type === 'purchase') return -amount;
  if (document.type === 'saleReturn') return -amount;
  if (document.type === 'purchaseReturn') return amount;
  return 0;
}

/**
 * The day's cash figures.
 * Returns { collected, paid, chequesReceivedToday, chequesIssuedToday,
 *           chequesClearedIn, chequesClearedOut, net }.
 */
export function todayFigures({ documents, payments, asOf }) {
  let collected = 0;
  let paid = 0;
  let chequesReceivedToday = 0;
  let chequesIssuedToday = 0;
  let chequesClearedIn = 0;
  let chequesClearedOut = 0;

  for (const payment of payments || []) {
    const amount = Math.trunc(payment.amount || 0);
    if (isChequePayment(payment)) {
      const cheque = payment.cheque;
      if (payment.date === asOf && cheque.status !== 'cancelled') {
        if (payment.direction === 'in') chequesReceivedToday += amount;
        else chequesIssuedToday += amount;
      }
      if (cheque.status === 'cleared' && cheque.statusDate === asOf) {
        if (payment.direction === 'in') chequesClearedIn += amount;
        else chequesClearedOut += amount;
      }
      if (cheque.status === 'bounced' && cheque.wasCleared && cheque.statusDate === asOf) {
        // Money that had landed leaves again on the bounce day.
        if (payment.direction === 'in') chequesClearedIn -= amount;
        else chequesClearedOut -= amount;
      }
      continue;
    }
    if (payment.date !== asOf) continue;
    if (!isImmediateMethod(payment.method)) continue;
    // A settlement discount settles debt; it is not cash in or out of the treasury.
    if (payment.direction === 'in') collected += amount;
    else paid += amount;
  }

  for (const document of documents || []) {
    if (document.date !== asOf) continue;
    const flow = documentPaidNowFlows(document);
    if (flow > 0) collected += flow;
    else if (flow < 0) paid += -flow;
  }

  return {
    collected: collected + chequesClearedIn,
    paid: paid + chequesClearedOut,
    cashCollected: collected,
    cashPaid: paid,
    chequesReceivedToday,
    chequesIssuedToday,
    chequesClearedIn,
    chequesClearedOut,
    net: (collected + chequesClearedIn) - (paid + chequesClearedOut),
  };
}

/** Account rows with their balances and the treasury total, cash basis. */
export function accountTotals(accountBalances, accounts) {
  const rows = [];
  let total = 0;
  for (const account of accounts || []) {
    const entry = accountBalances.accounts.get(account.id);
    // A disabled account that still holds money is still treasury money.
    if (account.active === false && !(entry && entry.balance)) continue;
    const balance = entry ? entry.balance : Math.trunc(account.openingBalance || 0);
    rows.push({ accountId: account.id, name: account.name, kind: account.kind, division: account.division, balance });
    total += balance;
  }
  rows.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, 'ar') : String(a.kind).localeCompare(String(b.kind))));
  return { rows, total };
}

/** Cash on hand only (the cash-kind accounts), for the deposit/withdraw sheet. */
export function cashTotal(accountBalances, accounts) {
  let total = 0;
  for (const account of accounts || []) {
    if (account.kind !== 'cash' || account.active === false) continue;
    const entry = accountBalances.accounts.get(account.id);
    total += entry ? entry.balance : Math.trunc(account.openingBalance || 0);
  }
  return total;
}

/** Balance after replacing a previous outflow (an edit) with a new one. */
export function projectedBalance(balance, outflow, previousOutflow = 0) {
  return Math.trunc(balance || 0) + Math.trunc(previousOutflow || 0) - Math.trunc(outflow || 0);
}
