// Treasury (المجمّع only): accounts with their balances, movements per account,
// transfers between accounts and the total. A division sheet still records which
// account the money went to, but balances are shown here only.

import { computeAccountBalances } from '../../domain/ledger.js';
import { accountTotals, todayFigures } from '../../domain/treasury.js';
import { t } from '../../i18n/ar.js';
import { money, date as fmtDate, today } from '../format.js';
import {
  el, frag, clear, pageHeader, card, button, field, textInput, numberInput,
  searchSelect, emptyState, dataTable, segmented, kpiCard, dateInput, afterSave, chip,
} from '../components.js';
import { openSheet, closeTopSheet } from '../sheet.js';
import { toast } from '../toast.js';
import { confirmNegativeTreasury } from '../treasury-warning.js';

const KIND_LABEL = { cash: 'accounts.cash', bank: 'accounts.bank', postal: 'accounts.postal' };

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
  const shownAccounts = [...accounts, ...disabledWithBalance];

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
    return;
  }

  for (const account of shownAccounts) {
    const entry = derived.accountBalances.accounts.get(account.id) || { balance: 0, movements: [], opening: 0, inflows: 0, outflows: 0 };
    const recent = entry.movements.slice().reverse().slice(0, 30);
    container.appendChild(card({
      title: account.name,
      subtitle: t(KIND_LABEL[account.kind] || 'accounts.cash'),
      actions: frag(
        account.active === false ? chip(t('accounts.disabledBadge'), 'warning') : null,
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

  if (route.id === 'new') openAccountSheet(ctx);
}

function openAccountSheet(ctx) {
  const { store } = ctx;
  const draft = { name: '', kind: 'cash', scope: 'shared', division: 'shared', openingBalance: 0, active: true };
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
  }));
  openSheet({
    title: t('accounts.new'),
    content: body,
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('common.save'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          try {
            await store.create('accounts', draft);
            toast(t('accounts.created'), { tone: 'success' });
            afterSave(ctx, 'accounts');
          } catch (error) {
            const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
            body.insertBefore(el('p', { class: 'inline-error' }, message), body.firstChild);
          }
        },
      },
    ],
  });
}

function openTransferSheet(ctx, { accounts }) {
  const { store } = ctx;
  const draft = { fromAccountId: null, toAccountId: null, amount: 0, date: today(), note: '' };
  const body = el('div', { class: 'stack' });
  const fromPicker = searchSelect({
    items: accounts.map((account) => ({ value: account.id, label: account.name, sub: t(KIND_LABEL[account.kind] || 'accounts.cash') })),
    value: null,
    placeholder: t('accounts.from'),
    onSelect: (value) => { draft.fromAccountId = value; },
  });
  const toPicker = searchSelect({
    items: accounts.map((account) => ({ value: account.id, label: account.name, sub: t(KIND_LABEL[account.kind] || 'accounts.cash') })),
    value: null,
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
  openSheet({
    title: t('accounts.transfer'),
    content: body,
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('common.save'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          try {
            if (!(await confirmNegativeTreasury(store, [{ accountId: draft.fromAccountId, amount: draft.amount }]))) return;
            await store.create('transfers', draft);
            toast(t('accounts.transferred'), { tone: 'success' });
            closeTopSheet();
            ctx.rerender();
          } catch (error) {
            const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
            body.insertBefore(el('p', { class: 'inline-error' }, message), body.firstChild);
          }
        },
      },
    ],
  });
}
