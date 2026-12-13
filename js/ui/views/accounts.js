// Cash and bank accounts, movements and transfers.

import { computeAccountBalances } from '../../domain/ledger.js';
import { t } from '../../i18n/ar.js';
import { money, date as fmtDate, today, digits } from '../format.js';
import {
  el, frag, clear, pageHeader, card, button, field, textInput, numberInput,
  searchSelect, emptyState, dataTable, segmented, sectionTitle, chip, afterSave, dateInput,
} from '../components.js';
import { openSheet, closeTopSheet, confirmSheet } from '../sheet.js';
import { toast } from '../toast.js';

export async function render(ctx) {
  const { store, route, container } = ctx;
  const division = route.division;
  const dataset = await store.loadDataset();
  const derived = await store.derived();
  const accounts = dataset.accounts
    .filter((account) => division === 'consolidated' || account.division === 'shared' || account.division === division)
    .sort((a, b) => a.name.localeCompare(b.name, 'ar'));

  let treasury = 0;
  for (const account of accounts) {
    const entry = derived.accountBalances.accounts.get(account.id);
    treasury += entry ? entry.balance : Math.trunc(account.openingBalance || 0);
  }

  container.appendChild(pageHeader({
    title: t('nav.accounts'),
    subtitle: t('accounts.cashBasis'),
    actions: frag(
      button({ label: t('accounts.transfer'), tone: 'ghost', onClick: () => openTransferSheet(ctx, { division, accounts, dataset }) }),
      button({ label: t('accounts.new'), onClick: () => openAccountSheet(ctx, { division: division === 'consolidated' ? 'shared' : division }) })),
  }));

  container.appendChild(el('div', { class: 'kpi-grid' },
    el('div', { class: 'kpi kpi--positive' },
      el('span', { class: 'kpi__label' }, t('accounts.total')),
      el('strong', { class: 'kpi__value' }, money(treasury)),
      el('span', { class: 'kpi__hint' }, t('accounts.totalHint')))));

  if (accounts.length === 0) {
    container.appendChild(emptyState({
      title: t('accounts.emptyTitle'),
      hint: t('accounts.emptyHint'),
      actionLabel: t('accounts.new'),
      onAction: () => openAccountSheet(ctx, { division: division === 'consolidated' ? 'shared' : division }),
    }));
    return;
  }

  for (const account of accounts) {
    const entry = derived.accountBalances.accounts.get(account.id) || { balance: 0, movements: [] };
    const recent = entry.movements.slice().reverse().slice(0, 25);
    container.appendChild(card({
      title: `${account.name}${account.division === 'shared' ? ` · ${t('common.shared')}` : ''}`,
      subtitle: account.kind === 'cash' ? t('accounts.cash') : t('accounts.bank'),
      actions: el('strong', { class: `card__amount${entry.balance < 0 ? ' text-negative' : ''}` }, money(entry.balance)),
      children: frag(
        el('div', { class: 'account-summary' },
          el('span', {}, `${t('accounts.opening')}: ${money(entry.opening)}`),
          el('span', { class: 'text-positive' }, `${t('accounts.inflows')}: ${money(entry.inflows)}`),
          el('span', { class: 'text-negative' }, `${t('accounts.outflows')}: ${money(-entry.outflows)}`)),
        dataTable({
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
            if (column.key === 'amount') {
              return el('span', { class: movement.amount < 0 ? 'text-negative' : 'text-positive' }, money(movement.amount));
            }
            return money(movement.balanceAfter);
          },
        })) ,
    }));
  }

  if (route.id === 'new') openAccountSheet(ctx, { division: division === 'consolidated' ? 'shared' : division });
}

function openAccountSheet(ctx, { division }) {
  const { store } = ctx;
  const draft = { name: '', kind: 'cash', scope: division, division, openingBalance: 0, active: true };
  const body = el('div', { class: 'stack' });
  const scopeNode = el('div');
  const renderScope = () => {
    clear(scopeNode);
    scopeNode.appendChild(segmented({
      options: [
        { value: 'shared', label: t('common.shared') },
        { value: 'chicks', label: t('divisions.chicks') },
        { value: 'feed', label: t('divisions.feed') },
        { value: 'meds', label: t('divisions.meds') },
      ],
      value: draft.division,
      onChange: (value) => {
        draft.division = value;
        draft.scope = value;
        renderScope();
      },
    }));
  };
  body.appendChild(field({ label: t('accounts.name'), control: textInput({ value: draft.name, onInput: (value) => { draft.name = value; } }) }));
  body.appendChild(field({ label: t('accounts.kind'), control: segmented({
    options: [{ value: 'cash', label: t('accounts.cash') }, { value: 'bank', label: t('accounts.bank') }],
    value: draft.kind,
    onChange: (value) => { draft.kind = value; },
  }) }));
  body.appendChild(field({ label: t('accounts.scope'), control: scopeNode }));
  body.appendChild(field({
    label: t('accounts.opening'),
    control: numberInput({ value: draft.openingBalance, scale: 2, onChange: (value) => { draft.openingBalance = value || 0; } }),
  }));
  renderScope();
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

function openTransferSheet(ctx, { division, accounts, dataset }) {
  const { store } = ctx;
  const draft = { fromAccountId: null, toAccountId: null, amount: 0, date: today(), note: '', division: 'shared' };
  const body = el('div', { class: 'stack' });
  const fromPicker = searchSelect({
    items: accounts.map((account) => ({ value: account.id, label: account.name })),
    value: null,
    placeholder: t('accounts.from'),
    onSelect: (value) => { draft.fromAccountId = value; },
  });
  const toPicker = searchSelect({
    items: accounts.map((account) => ({ value: account.id, label: account.name })),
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
