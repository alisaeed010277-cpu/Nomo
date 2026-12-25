// Treasury (المجمّع only): accounts with their balances, movements per account,
// transfers between accounts and the total. A division sheet still records which
// account the money went to, but balances are shown here only.

import { computeAccountBalances } from '../../domain/ledger.js';
import { accountTotals, todayFigures } from '../../domain/treasury.js';
import { t } from '../../i18n/ar.js';
import { money, date as fmtDate, today } from '../format.js';
import {
  el, frag, clear, pageHeader, card, button, field, textInput, numberInput,
  searchSelect, emptyState, dataTable, segmented, kpiCard, dateInput, afterSave, consumeNewRoute, chip,
} from '../components.js';
import { openSheet, confirmSheet, requirePasswordSheet, EDIT_DELETE_PASSWORD } from '../sheet.js';
import { toast } from '../toast.js';
import {
  confirmNegativeTreasury, treasuryChangeOutflows, transferTreasuryEffects,
  accountTreasuryEffects,
} from '../treasury-warning.js';
import { StoreError } from '../../store.js';

const KIND_LABEL = { cash: 'accounts.cash', bank: 'accounts.bank', postal: 'accounts.postal' };

// Refusal before confirmation, in the invoice editor's order: a
// licence-locked device and a record changed (or deleted) elsewhere
// since this screen read it are refused BEFORE the negative-treasury
// warning — never warn, take the confirmation and password, and only
// then refuse the write. A creation passes no record and is judged on
// the licence lock alone. The store re-checks both at commit
// (assertWritable / expectedRev), so this only moves the refusal
// earlier; it never lets a stale or locked write through.
async function assertWritableAndFresh(store, storeName, record) {
  await store.assertWritable();
  if (!record) return;
  const current = await store.get(storeName, record.id);
  if (!current || Number(current.rev || 0) !== Number(record.rev || 0)) {
    throw new StoreError('validation.recordChangedElsewhere',
      { store: storeName, id: record.id });
  }
}

export async function render(ctx) {
  const { store, route, container } = ctx;
  const division = route.division;
  const dataset = await store.loadDataset();
  const derived = await store.derived();
  const allAccounts = dataset.accounts
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name, 'ar'));
  const accounts = allAccounts.filter((account) => account.active !== false);
  // A disabled account that still holds money is still treasury money (treasury.js):
  // it stays in the total and stays visible with a badge, so the figure here can be
  // traced to the account holding it instead of silently vanishing.
  const balanceOf = (account) => {
    const entry = derived.accountBalances.accounts.get(account.id);
    return entry ? entry.balance : Math.trunc(account.openingBalance || 0);
  };
  const disabledWithBalance = allAccounts
    .filter((account) => account.active === false && balanceOf(account) !== 0);
  // A disabled account with no balance stays listed too (F-19): hiding it
  // made disabling a one-way door — it could never be re-enabled.
  const disabledZero = allAccounts
    .filter((account) => account.active === false && balanceOf(account) === 0);
  const shownAccounts = [...accounts, ...disabledWithBalance, ...disabledZero];

  if (division !== 'consolidated') {
    container.appendChild(pageHeader({ title: t('treasury.title'), subtitle: t('treasury.onlyConsolidated') }));
    container.appendChild(emptyState({
      title: t('treasury.onlyConsolidated'),
      hint: t('treasury.movementsHint'),
    }));
    return;
  }

  const totals = accountTotals(derived.accountBalances, dataset.accounts);
  const figures = todayFigures({ documents: dataset.documents, payments: dataset.payments, asOf: today() });

  container.appendChild(pageHeader({
    title: t('treasury.title'),
    subtitle: t('treasury.cashBasis'),
    actions: frag(
      button({ label: t('treasury.transfer'), tone: 'ghost', onClick: () => openTransferSheet(ctx, { accounts }) }),
      button({ label: t('accounts.new'), onClick: () => openAccountSheet(ctx) })),
  }));

  container.appendChild(el('div', { class: 'kpi-grid' },
    kpiCard({ label: t('treasury.total'), value: money(totals.total), hint: t('treasury.totalHint'), tone: totals.total < 0 ? 'negative' : 'positive' }),
    kpiCard({ label: t('treasury.todayCollected'), value: money(figures.collected), hint: t('treasury.cashBasis') }),
    kpiCard({ label: t('treasury.todayPaid'), value: money(figures.paid) }),
    kpiCard({ label: t('treasury.chequesReceivedToday'), value: money(figures.chequesReceivedToday), hint: t('treasury.movementsHint') }),
    kpiCard({ label: t('treasury.chequesIssuedToday'), value: money(figures.chequesIssuedToday) })));

  if (shownAccounts.length === 0) {
    container.appendChild(emptyState({
      title: t('accounts.emptyTitle'),
      hint: t('accounts.emptyHint'),
      actionLabel: t('accounts.new'),
      onAction: () => openAccountSheet(ctx),
    }));
    // No return: orphan transfers (their accounts deleted) must stay
    // visible and deletable below instead of vanishing with the accounts.
  }

  for (const account of shownAccounts) {
    const entry = derived.accountBalances.accounts.get(account.id) || { balance: 0, movements: [], opening: 0, inflows: 0, outflows: 0 };
    const recent = entry.movements.slice().reverse().slice(0, 30);
    container.appendChild(card({
      title: account.name,
      subtitle: t(KIND_LABEL[account.kind] || 'accounts.cash'),
      actions: frag(
        account.active === false ? chip(t(balanceOf(account) !== 0 ? 'accounts.disabledBadge' : 'accounts.disabled'), 'warning') : null,
        button({
          label: t('common.edit'),
          size: 'sm',
          tone: 'ghost',
          onClick: () => openAccountSheet(ctx, { account }),
        }),
        button({
          label: t(account.active === false ? 'accounts.enable' : 'accounts.disable'),
          size: 'sm',
          tone: 'ghost',
          onClick: () => toggleAccountActive(ctx, account),
        }),
        el('strong', { class: `card__amount${entry.balance < 0 ? ' text-negative' : ''}` }, money(entry.balance))),
      children: frag(
        el('div', { class: 'account-summary' },
          el('span', {}, `${t('accounts.opening')}: ${money(entry.opening)}`),
          el('span', { class: 'text-positive' }, `${t('accounts.inflows')}: ${money(entry.inflows)}`),
          el('span', { class: 'text-negative' }, `${t('accounts.outflows')}: ${money(-entry.outflows)}`)),
        recent.length
          ? dataTable({
            columns: [
              { key: 'date', label: t('common.date') },
              { key: 'kind', label: t('reports.columns.type') },
              { key: 'amount', label: t('common.total'), align: 'end' },
              { key: 'balanceAfter', label: t('reports.columns.balance'), align: 'end' },
            ],
            rows: recent,
            compact: true,
            renderCell: (movement, column) => {
              if (column.key === 'date') return fmtDate(movement.date);
              if (column.key === 'kind') return t(`accounts.kinds.${movement.kind}`);
              if (column.key === 'amount') return el('span', { class: movement.amount < 0 ? 'text-negative' : 'text-positive' }, money(movement.amount));
              return money(movement.balanceAfter);
            },
          })
          : el('p', { class: 'muted' }, t('common.noData'))),
    }));
  }

  // Transfers list (F-19): a wrong transfer used to be unfixable — it only
  // showed as two movements with no way to edit or delete the record.
  const accountName = (id) => {
    const found = allAccounts.find((account) => account.id === id);
    return found ? found.name : t('common.unknown');
  };
  const transfers = (dataset.transfers || []).slice()
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))
      || String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      || String(b.id || '').localeCompare(String(a.id || '')));
  container.appendChild(card({
    title: t('accounts.transfersTitle'),
    children: transfers.length
      ? dataTable({
        columns: [
          { key: 'date', label: t('common.date') },
          { key: 'from', label: t('accounts.from') },
          { key: 'to', label: t('accounts.to') },
          { key: 'amount', label: t('common.total'), align: 'end' },
          { key: 'note', label: t('common.notes') },
          { key: 'actions', label: '' },
        ],
        rows: transfers,
        compact: true,
        renderCell: (transfer, column) => {
          if (column.key === 'date') return fmtDate(transfer.date);
          if (column.key === 'from') return accountName(transfer.fromAccountId);
          if (column.key === 'to') return accountName(transfer.toAccountId);
          if (column.key === 'amount') return money(transfer.amount);
          if (column.key === 'note') return transfer.note || '—';
          if (column.key === 'actions') {
            return frag(
              button({
                label: t('common.edit'),
                size: 'sm',
                tone: 'ghost',
                onClick: () => openTransferSheet(ctx, { accounts, allAccounts, transfer }),
              }),
              button({
                label: t('common.delete'),
                size: 'sm',
                tone: 'ghost',
                onClick: () => deleteTransferRow(ctx, transfer, accountName),
              }));
          }
          return '';
        },
      })
      : el('p', { class: 'muted' }, t('accounts.noTransfers')),
  }));

  if (route.id === 'new') { consumeNewRoute(ctx); openAccountSheet(ctx); }
}

async function toggleAccountActive(ctx, account) {
  // Licence lock / stale account refused before the disable
  // confirmation and its password (and before the enable password),
  // like every other write path on this screen.
  try {
    await assertWritableAndFresh(ctx.store, 'accounts', account);
  } catch (error) {
    const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
    toast(message, { tone: 'error' });
    return;
  }
  const disabling = account.active !== false;
  if (disabling) {
    const confirmed = await confirmSheet({
      title: t('accounts.disable'),
      message: t('accounts.disableMessage', { name: account.name }),
      confirmLabel: t('accounts.disable'),
      requirePassword: true,
      tone: 'danger',
    });
    if (!confirmed) return;
  } else if (!(await requirePasswordSheet())) {
    return;
  }
  try {
    await ctx.store.update('accounts', account.id,
      { active: !disabling }, { expectedRev: account.rev });
    toast(t(disabling ? 'accounts.disabledToast' : 'accounts.enabledToast'), { tone: 'success' });
    ctx.rerender();
  } catch (error) {
    const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
    toast(message, { tone: 'error' });
  }
}

async function deleteTransferRow(ctx, transfer, accountName) {
  // Licence lock / stale transfer refused before the delete
  // confirmation, its password and the treasury warning below.
  try {
    await assertWritableAndFresh(ctx.store, 'transfers', transfer);
  } catch (error) {
    const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
    toast(message, { tone: 'error' });
    return;
  }
  const confirmed = await confirmSheet({
    title: t('accounts.transferDeleteTitle'),
    message: t('accounts.transferDeleteMessage', {
      amount: money(transfer.amount),
      from: accountName(transfer.fromAccountId),
      to: accountName(transfer.toAccountId),
    }),
    confirmLabel: t('common.delete'),
    requirePassword: true,
    tone: 'danger',
  });
  if (!confirmed) return;
  // Deleting pulls the money back out of the destination account: warn
  // before that account goes negative, exactly like paying out of it.
  if (!(await confirmNegativeTreasury(ctx.store, treasuryChangeOutflows(transferTreasuryEffects(transfer), [])))) return;
  try {
    await ctx.store.remove('transfers', transfer.id,
      { confirmText: EDIT_DELETE_PASSWORD, expectedRev: transfer.rev });
    toast(t('accounts.transferDeleted'), { tone: 'success' });
    ctx.rerender();
  } catch (error) {
    const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
    toast(message, { tone: 'error' });
  }
}

function openAccountSheet(ctx, { account } = {}) {
  const { store } = ctx;
  const isEdit = Boolean(account);
  const draft = account
    ? {
      name: account.name || '', kind: account.kind || 'cash',
      scope: account.scope || 'shared', division: account.division || 'shared',
      openingBalance: Math.trunc(account.openingBalance || 0), active: account.active !== false,
    }
    : { name: '', kind: 'cash', scope: 'shared', division: 'shared', openingBalance: 0, active: true };
  const body = el('div', { class: 'stack' });
  body.appendChild(field({ label: t('accounts.name'), control: textInput({ value: draft.name, onInput: (value) => { draft.name = value; } }) }));
  body.appendChild(field({
    label: t('accounts.kind'),
    control: segmented({
      options: [
        { value: 'cash', label: t('accounts.cash') },
        { value: 'bank', label: t('accounts.bank') },
        { value: 'postal', label: t('accounts.postal') },
      ],
      value: draft.kind,
      onChange: (value) => { draft.kind = value; },
    }),
    hint: t('accounts.newKindHint'),
  }));
  body.appendChild(field({
    label: t('accounts.opening'),
    control: numberInput({ value: draft.openingBalance, scale: 2, onChange: (value) => { draft.openingBalance = value || 0; } }),
    hint: isEdit ? t('accounts.openingEditHint') : null,
  }));
  const sheet = openSheet({
    title: t(isEdit ? 'accounts.editTitle' : 'accounts.new'),
    content: body,
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('common.save'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          try {
            if (!draft.name || !String(draft.name).trim()) {
              throw new Error(t('validation.accountNameRequired'));
            }
            await assertWritableAndFresh(store, 'accounts', isEdit ? account : null);
            // Lowering the opening balance pulls that difference straight
            // out of the account, and creating the account already below
            // zero lands it there from the first moment: warn before
            // either goes negative. A new account has no id or balance
            // yet, so its row is judged from zero under its typed name;
            // a zero/positive opening produces no row and never warns.
            const openingOutflows = treasuryChangeOutflows(
              isEdit ? accountTreasuryEffects(account.id, account.openingBalance) : [],
              accountTreasuryEffects(
                isEdit ? account.id : '__new_account__', draft.openingBalance),
            ).map((row) => (isEdit
              ? { ...row, accountName: draft.name }
              : { ...row, accountName: draft.name, currentBalance: 0 }));
            if (!(await confirmNegativeTreasury(store, openingOutflows))) return;
            if (isEdit) {
              if (!(await requirePasswordSheet())) return;
              await store.update('accounts', account.id, draft, { expectedRev: account.rev });
              toast(t('accounts.updated'), { tone: 'success' });
              sheet.close();
              ctx.rerender();
            } else {
              await store.create('accounts', draft);
              toast(t('accounts.created'), { tone: 'success' });
              afterSave(ctx, 'accounts', sheet);
            }
          } catch (error) {
            const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
            sheet.showError(message);
          }
        },
      },
    ],
  });
}

function openTransferSheet(ctx, { accounts, allAccounts, transfer }) {
  const { store } = ctx;
  const isEdit = Boolean(transfer);
  const draft = transfer
    ? {
      fromAccountId: transfer.fromAccountId, toAccountId: transfer.toAccountId,
      amount: Math.trunc(transfer.amount || 0), date: transfer.date || today(), note: transfer.note || '',
    }
    : { fromAccountId: null, toAccountId: null, amount: 0, date: today(), note: '' };
  // The accounts this transfer already points at stay selectable even if
  // disabled since, so editing the amount never silently loses an endpoint.
  const linkedIds = new Set(transfer ? [transfer.fromAccountId, transfer.toAccountId] : []);
  const options = (allAccounts || accounts)
    .filter((account) => account.active !== false || linkedIds.has(account.id));
  const optionItems = options.map((account) => ({
    value: account.id,
    label: account.name,
    sub: [t(KIND_LABEL[account.kind] || 'accounts.cash'),
      account.active === false ? t('accounts.disabled') : null].filter(Boolean).join(' · '),
  }));
  const body = el('div', { class: 'stack' });
  const fromPicker = searchSelect({
    items: optionItems,
    value: draft.fromAccountId,
    placeholder: t('accounts.from'),
    onSelect: (value) => { draft.fromAccountId = value; },
  });
  const toPicker = searchSelect({
    items: optionItems,
    value: draft.toAccountId,
    placeholder: t('accounts.to'),
    onSelect: (value) => { draft.toAccountId = value; },
  });
  body.appendChild(field({ label: t('accounts.from'), control: fromPicker.node }));
  body.appendChild(field({ label: t('accounts.to'), control: toPicker.node }));
  body.appendChild(field({
    label: t('common.amount'),
    control: numberInput({ value: draft.amount, scale: 2, onChange: (value) => { draft.amount = value || 0; } }),
  }));
  body.appendChild(field({ label: t('common.date'), control: dateInput({ value: draft.date, onChange: (value) => { draft.date = value || ''; } }) }));
  body.appendChild(field({ label: t('common.notes'), control: textInput({ value: draft.note, onInput: (value) => { draft.note = value; } }) }));
  body.appendChild(el('p', { class: 'muted' }, t('accounts.transferHint')));
  const sheet = openSheet({
    title: t(isEdit ? 'accounts.transferEditTitle' : 'accounts.transfer'),
    content: body,
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('common.save'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          try {
            if (!Number.isInteger(draft.amount) || draft.amount <= 0) {
              throw new Error(t('validation.amountRequired'));
            }
            if (!draft.fromAccountId || !draft.toAccountId) {
              throw new Error(t('validation.accountRequired'));
            }
            if (draft.fromAccountId === draft.toAccountId) {
              throw new Error(t('validation.transferSameAccount'));
            }
            await assertWritableAndFresh(store, 'transfers', isEdit ? transfer : null);
            // Compare both endpoints old vs new: creating drains the
            // source, raising the amount drains it by the increase, but
            // shrinking the amount or moving the destination drains the
            // old destination — every drain warns before going negative.
            if (!(await confirmNegativeTreasury(store, treasuryChangeOutflows(
              transferTreasuryEffects(isEdit ? transfer : null), transferTreasuryEffects(draft))))) return;
            if (isEdit) {
              if (!(await requirePasswordSheet())) return;
              await store.update('transfers', transfer.id, draft, { expectedRev: transfer.rev });
              toast(t('accounts.transferUpdated'), { tone: 'success' });
            } else {
              await store.create('transfers', draft);
              toast(t('accounts.transferred'), { tone: 'success' });
            }
            sheet.close();
            ctx.rerender();
          } catch (error) {
            const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
            sheet.showError(message);
          }
        },
      },
    ],
  });
}
