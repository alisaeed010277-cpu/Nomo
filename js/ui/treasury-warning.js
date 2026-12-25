// Negative-treasury confirmation: a warning, never a hard block. Paying out of an
// empty treasury is sometimes legitimate (the owner covers it later), but it must
// never happen silently — the user sees the projected balance and confirms.

import { t } from '../i18n/ar.js';
import { money } from './format.js';
import { confirmSheet } from './sheet.js';
import { projectedBalance, documentPaidNowFlows } from '../domain/treasury.js';
import { paymentAccountEffect } from '../domain/cheques.js';
import { computeAccountBalances } from '../domain/ledger.js';
import { normalizeLegacyBody } from '../sync/rules.js';

/**
 * Signed treasury effects of one record: [{ accountId, amount }] with a
 * positive amount for money in and negative for money out, exactly as
 * computeAccountBalances reads the record. A null record (a creation's
 * "before", a deletion's "after") has no effects.
 */
export function transferTreasuryEffects(transfer) {
  if (!transfer) return [];
  const amount = Math.trunc(transfer.amount || 0);
  return [
    { accountId: transfer.fromAccountId, amount: -amount },
    { accountId: transfer.toAccountId, amount },
  ];
}

export function paymentTreasuryEffects(payment) {
  if (!payment) return [];
  // paymentAccountEffect is the ledger's own reading: cash/bank/postal move
  // at once, a cheque only once cleared into its cleared account, pending /
  // cancelled never. A cheque bounced after clearing reads null there
  // because its arrival and reversal net to zero in the balance — editing
  // or deleting it scales/removes both, still net zero, so no drain.
  const effect = paymentAccountEffect(payment);
  return effect ? [{ accountId: effect.accountId, amount: effect.amount }] : [];
}

export function expenseTreasuryEffects(expense) {
  if (!expense) return [];
  return [{ accountId: expense.accountId, amount: -Math.trunc(expense.amount || 0) }];
}

export function documentTreasuryEffects(document) {
  if (!document || !document.paidAccountId) return [];
  // documentPaidNowFlows is the ledger's own reading of «مدفوع الآن»:
  // sale / purchase return bring money in, purchase / sale return pay it
  // out, compensation / purchase credit move no cash, and a legacy cheque
  // paidNow never landed in an account at all.
  const amount = documentPaidNowFlows(document);
  return amount ? [{ accountId: document.paidAccountId, amount }] : [];
}

/**
 * An account's own opening balance as a signed effect on itself. Kept even
 * at zero: lowering an opening to zero drains the whole old opening, and
 * treasuryChangeOutflows decides whether anything really leaves. A brand
 * new account is judged against a zero balance, so a negative opening is
 * an outflow of its absolute value and warns exactly like lowering one.
 */
export function accountTreasuryEffects(accountId, openingBalance) {
  if (!accountId) return [];
  return [{ accountId, amount: Math.trunc(openingBalance || 0) }];
}

/**
 * The signed treasury effects of any synced record, by store. Only five
 * stores move treasury money — documents («مدفوع الآن»), payments,
 * expenses, transfers and accounts (opening balance); every other store
 * (parties, items, openingBalances, templates, settings…) is inert here
 * however much money its fields name.
 */
export function recordTreasuryEffects(storeName, record, recordId) {
  if (!record) return [];
  switch (storeName) {
    case 'documents': return documentTreasuryEffects(record);
    case 'payments': return paymentTreasuryEffects(record);
    case 'expenses': return expenseTreasuryEffects(record);
    case 'transfers': return transferTreasuryEffects(record);
    case 'accounts': return accountTreasuryEffects(recordId || record.id, record.openingBalance);
    default: return [];
  }
}

/**
 * The outflows restoring a losing conflict version would cause. The
 * current live record (a tombstone or a missing row holds no effect) is
 * compared with the version being restored — read in the healed legacy
 * shape the ledger will use once it lands, because the restore clears
 * deletedAt even when the losing body carries one. Rows draining an
 * account that is not live locally (the account itself being resurrected,
 * or a movement pointing at a deleted account) carry that account's real
 * current balance from its orphan movements instead of a pretend zero,
 * and a restored account is named as the restored body names it.
 */
export async function conflictRestoreTreasuryOutflows(store, storeName, recordId, body) {
  if (!body || typeof body !== 'object') return [];
  const dataset = await store.loadDataset();
  const current = (dataset[storeName] || []).find((row) => row.id === recordId) || null;
  const restored = normalizeLegacyBody(storeName, body);
  const rows = treasuryChangeOutflows(
    current ? recordTreasuryEffects(storeName, current, recordId) : [],
    recordTreasuryEffects(storeName, restored, recordId));
  if (!rows.length) return rows;
  const liveAccountIds = new Set((dataset.accounts || []).map((row) => row.id));
  return rows.map((row) => {
    const enriched = { ...row };
    if (storeName === 'accounts' && row.accountId === recordId && restored.name) {
      enriched.accountName = restored.name;
    }
    if (!liveAccountIds.has(row.accountId)) {
      const orphan = computeAccountBalances({
        ...dataset,
        accounts: [{ id: row.accountId, openingBalance: 0 }],
      }).accounts.get(row.accountId);
      enriched.currentBalance = orphan ? orphan.balance : 0;
    }
    return enriched;
  });
}

/**
 * The outflows a change (create, edit or delete) really causes, per account:
 * wherever the new signed effect is smaller than the old one, the difference
 * leaves that account — shrinking a transfer drains its destination,
 * shrinking/deleting/flipping a receipt drains the account it landed in,
 * raising a payout drains only the increase. Accounts that only gain get
 * no row, so an improving edit never warns. Feed the rows straight to
 * confirmNegativeTreasury: projected = balance - amount.
 */
export function treasuryChangeOutflows(previousEffects, nextEffects) {
  const deltaByAccount = new Map();
  const add = (effects, sign) => {
    for (const effect of effects || []) {
      if (!effect || !effect.accountId) continue;
      const delta = (deltaByAccount.get(effect.accountId) || 0)
        + sign * Math.trunc(effect.amount || 0);
      deltaByAccount.set(effect.accountId, delta);
    }
  };
  add(previousEffects, -1);
  add(nextEffects, 1);
  const rows = [];
  for (const [accountId, delta] of deltaByAccount) {
    if (delta < 0) rows.push({ accountId, amount: -delta });
  }
  return rows;
}

/**
 * Returns true when the save may proceed: either the account stays at or above
 * zero, or the user explicitly confirmed going negative. `outflows` is a list of
 * { accountId, amount, previousAmount } so batch postings warn once per account.
 * A row may also carry accountName / currentBalance for an account the
 * dataset cannot name or balance yet — a brand new account opening below
 * zero, or one being resurrected over its orphan movements.
 */
export async function confirmNegativeTreasury(store, outflows) {
  const rows = (outflows || []).filter((row) => row && row.accountId && Math.trunc(row.amount || 0) > 0);
  if (rows.length === 0) return true;
  const derived = await store.derived();
  const balances = derived && derived.accountBalances ? derived.accountBalances.accounts : null;
  if (!balances) return true;
  const dataset = await store.loadDataset();
  const nameOf = (accountId) => {
    const account = (dataset.accounts || []).find((row) => row.id === accountId);
    return account ? account.name : t('accounts.name');
  };
  const byAccount = new Map();
  for (const row of rows) {
    const entry = byAccount.get(row.accountId) || { amount: 0, previousAmount: 0 };
    entry.amount += Math.trunc(row.amount || 0);
    entry.previousAmount += Math.trunc(row.previousAmount || 0);
    if (entry.accountName === undefined && row.accountName) entry.accountName = row.accountName;
    if (entry.currentBalance === undefined && Number.isInteger(row.currentBalance)) {
      entry.currentBalance = row.currentBalance;
    }
    byAccount.set(row.accountId, entry);
  }
  for (const [accountId, entry] of byAccount) {
    const current = balances.get(accountId);
    const balance = entry.currentBalance !== undefined
      ? entry.currentBalance : (current ? current.balance : 0);
    const projected = projectedBalance(balance, entry.amount, entry.previousAmount);
    if (projected >= 0) continue;
    // Already negative and this save does not make it worse: no repeated nagging
    // on edits that keep or improve the position.
    if (balance < 0 && projected >= balance) continue;
    const confirmed = await confirmSheet({
      title: t('accounts.negativeWarningTitle'),
      message: t('accounts.negativeWarning', {
        account: entry.accountName || nameOf(accountId),
        balance: money(balance),
        projected: money(projected),
      }),
      confirmLabel: t('accounts.negativeWarningConfirm'),
      tone: 'danger',
    });
    if (!confirmed) return false;
  }
  return true;
}
