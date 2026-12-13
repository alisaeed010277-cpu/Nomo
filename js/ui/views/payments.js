// Collections and supplier payments, with optional allocation to open invoices.

import { computeDocumentTotals, computeAging } from '../../domain/ledger.js';
import { t } from '../../i18n/ar.js';
import { money, date as fmtDate, today, digits } from '../format.js';
import {
  el, frag, clear, pageHeader, button, field, textInput, numberInput, textArea,
  searchSelect, emptyState, dataTable, segmented, sectionTitle, chip, afterSave, dateInput,
} from '../components.js';
import { openSheet, closeTopSheet, confirmSheet } from '../sheet.js';
import { toast } from '../toast.js';

export async function render(ctx) {
  const { store, route, container, navigate } = ctx;
  const division = route.division;
  const dataset = await store.loadDataset();
  const partyById = new Map(dataset.parties.map((party) => [party.id, party]));
  const payments = dataset.payments
    .filter((payment) => division === 'consolidated' || payment.division === division)
    .sort((a, b) => (a.date < b.date ? 1 : -1));

  container.appendChild(pageHeader({
    title: t('nav.payments'),
    subtitle: division === 'consolidated' ? t('common.allDivisions') : t(`divisions.${division}`),
    actions: button({
      label: t('payments.new'),
      onClick: () => openPaymentSheet(ctx, { division: division === 'consolidated' ? 'chicks' : division }),
    }),
  }));

  container.appendChild(dataTable({
    columns: [
      { key: 'date', label: t('common.date') },
      { key: 'party', label: t('documents.party') },
      { key: 'direction', label: t('payments.direction') },
      { key: 'amount', label: t('common.total'), align: 'end' },
      { key: 'note', label: t('common.notes') },
    ],
    rows: payments,
    empty: emptyState({
      title: t('payments.emptyTitle'),
      hint: t('payments.emptyHint'),
      actionLabel: t('payments.new'),
      onAction: () => openPaymentSheet(ctx, { division: division === 'consolidated' ? 'chicks' : division }),
    }),
    renderCell: (payment, column) => {
      const party = partyById.get(payment.partyId);
      if (column.key === 'date') return fmtDate(payment.date);
      if (column.key === 'party') {
        const suffix = division === 'consolidated' ? ` (${t(`divisions.${payment.division}`)})` : '';
        return `${party ? party.name : t('common.unknown')}${suffix}`;
      }
      if (column.key === 'direction') return chip(payment.direction === 'in' ? t('payments.in') : t('payments.out'), payment.direction === 'in' ? 'positive' : 'negative');
      if (column.key === 'amount') return money(payment.amount);
      return payment.note || '—';
    },
  }));

  if (route.id === 'new') openPaymentSheet(ctx, { division: division === 'consolidated' ? 'chicks' : division });
}

export async function openPaymentSheet(ctx, { division, partyId, direction }) {
  const { store } = ctx;
  const dataset = await store.loadDataset();
  const draft = {
    division,
    partyId: partyId || null,
    role: 'customer',
    direction: direction || 'in',
    amount: null,
    discount: null,
    accountId: null,
    method: 'cash',
    date: today(),
    note: '',
    allocations: [],
  };
  const body = el('div', { class: 'stack' });
  const allocationsNode = el('div', { class: 'stack' });

  const partyPicker = searchSelect({
    items: dataset.parties
      .filter((party) => party.division === draft.division && (party.isCustomer || party.isSupplier))
      .map((party) => ({
        value: party.id,
        label: party.name,
        sub: party.isCustomer && party.isSupplier ? t('parties.both') : party.isCustomer ? t('parties.customer') : t('parties.supplier'),
      })),
    value: draft.partyId,
    placeholder: t('documents.chooseParty'),
    onSelect: (value) => {
      draft.partyId = value;
      const party = dataset.parties.find((row) => row.id === value);
      if (party) {
        draft.role = party.isSupplier && !party.isCustomer ? 'supplier' : 'customer';
        draft.direction = draft.role === 'supplier' ? 'out' : 'in';
        renderAllocations();
        renderDirection();
      }
    },
  });

  const directionNode = el('div');
  const renderDirection = () => {
    clear(directionNode);
    directionNode.appendChild(segmented({
      options: [
        { value: 'in', label: t('payments.in') },
        { value: 'out', label: t('payments.out') },
      ],
      value: draft.direction,
      onChange: (value) => {
        draft.direction = value;
        renderDirection();
      },
    }));
  };

  const accountPicker = searchSelect({
    items: dataset.accounts
      .filter((account) => account.division === 'shared' || account.division === draft.division)
      .map((account) => ({ value: account.id, label: account.name, sub: account.kind === 'cash' ? t('accounts.cash') : t('accounts.bank') })),
    value: draft.accountId,
    placeholder: t('documents.chooseAccount'),
    onSelect: (value) => {
      draft.accountId = value;
    },
  });

  function renderAllocations() {
    clear(allocationsNode);
    if (!draft.partyId) return;
    const aging = computeAging({
      partyId: draft.partyId,
      role: draft.role,
      documents: dataset.documents,
      payments: dataset.payments,
      openingBalances: dataset.openingBalances,
      asOf: today(),
    });
    const open = aging.items.filter((item) => item.kind === 'document');
    if (open.length === 0) {
      allocationsNode.appendChild(el('p', { class: 'muted' }, t('payments.noOpenInvoices')));
      return;
    }
    allocationsNode.appendChild(sectionTitle(t('payments.allocate')));
    allocationsNode.appendChild(el('p', { class: 'muted' }, t('payments.allocateHint')));
    for (const invoice of open) {
      const existing = draft.allocations.find((row) => row.documentId === invoice.documentId);
      const row = el('div', { class: 'alloc-row' },
        el('span', { class: 'alloc-row__label' }, `${invoice.number} · ${fmtDate(invoice.dueDate)}`),
        el('span', { class: 'muted' }, money(invoice.remaining)),
        numberInput({
          value: existing ? existing.amount : 0,
          scale: 2,
          onChange: (value) => {
            const found = draft.allocations.find((entry) => entry.documentId === invoice.documentId);
            if (found) found.amount = value || 0;
            else draft.allocations.push({ documentId: invoice.documentId, amount: value || 0 });
          },
        }));
      allocationsNode.appendChild(row);
    }
  }

  body.appendChild(field({ label: t('documents.party'), control: partyPicker.node }));
  body.appendChild(field({ label: t('payments.direction'), control: directionNode }));
  body.appendChild(el('div', { class: 'grid-2' },
    field({
      label: t('common.amount'),
      control: numberInput({ value: draft.amount, scale: 2, onChange: (value) => { draft.amount = value || 0; } }),
    }),
    field({
      label: t('payments.discount'),
      control: numberInput({ value: draft.discount, scale: 2, onChange: (value) => { draft.discount = value || 0; } }),
      hint: t('payments.discountHint'),
    })));
  body.appendChild(el('div', { class: 'grid-2' },
    field({ label: t('documents.paidAccount'), control: accountPicker.node }),
    field({
      label: t('payments.method'),
      control: segmented({
        options: [{ value: 'cash', label: t('payments.cash') }, { value: 'transfer', label: t('payments.transfer') }],
        value: draft.method,
        onChange: (value) => { draft.method = value; },
      }),
    })));
  body.appendChild(field({
    label: t('common.date'),
    control: dateInput({ value: draft.date, onChange: (value) => { draft.date = value || ''; } }),
  }));
  body.appendChild(field({ label: t('common.notes'), control: textArea({ value: draft.note, onInput: (value) => { draft.note = value; } }) }));
  body.appendChild(allocationsNode);
  renderDirection();
  renderAllocations();

  openSheet({
    title: t('payments.new'),
    content: body,
    size: 'full',
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('common.save'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          try {
            if (!draft.partyId) throw new Error(t('validation.partyRequired'));
            if (!draft.accountId) throw new Error(t('validation.accountRequired'));
            const allocations = draft.allocations.filter((row) => row.amount > 0);
            await store.create('payments', {
              division: draft.division,
              partyId: draft.partyId,
              role: draft.role,
              direction: draft.direction,
              amount: draft.amount,
              discount: draft.discount,
              accountId: draft.accountId,
              method: draft.method,
              date: draft.date,
              note: draft.note,
              allocations,
            });
            toast(t('payments.saved'), { tone: 'success' });
            document.dispatchEvent(new CustomEvent('pt:saved'));
            afterSave(ctx, 'payments');
          } catch (error) {
            const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
            body.insertBefore(el('p', { class: 'inline-error' }, message), body.firstChild);
          }
        },
      },
    ],
  });
}
