// Negative-treasury confirmation: a warning, never a hard block. Paying out of an
// empty treasury is sometimes legitimate (the owner covers it later), but it must
// never happen silently — the user sees the projected balance and confirms.

import { t } from '../i18n/ar.js';
import { money } from './format.js';
import { confirmSheet } from './sheet.js';
import { projectedBalance } from '../domain/treasury.js';

/**
 * Returns true when the save may proceed: either the account stays at or above
 * zero, or the user explicitly confirmed going negative. `outflows` is a list of
 * { accountId, amount, previousAmount } so batch postings warn once per account.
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
    byAccount.set(row.accountId, entry);
  }
  for (const [accountId, entry] of byAccount) {
    const current = balances.get(accountId);
    const balance = current ? current.balance : 0;
    const projected = projectedBalance(balance, entry.amount, entry.previousAmount);
    if (projected >= 0) continue;
    // Already negative and this save does not make it worse: no repeated nagging
    // on edits that keep or improve the position.
    if (balance < 0 && projected >= balance) continue;
    const confirmed = await confirmSheet({
      title: t('accounts.negativeWarningTitle'),
      message: t('accounts.negativeWarning', {
        account: nameOf(accountId),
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
