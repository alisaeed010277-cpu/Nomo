// Collections and supplier payments: party, amount, method (cash / bank transfer /
// postal / cheque), the account that matches the method, and optional allocation to
// open invoices. A cheque carries its number, bank and due date and stays pending until
// it is cleared from the cheques screen.

import { computeAging, autoAllocate, movementHistoricalBalance } from '../../domain/ledger.js';
import { PAYMENT_METHODS, METHOD_ACCOUNT_KINDS } from '../../domain/cheques.js';
import { t } from '../../i18n/ar.js';
import { money, date as fmtDate, today, digits } from '../format.js';
import {
  el, frag, clear, pageHeader, button, field, textInput, numberInput, textArea,
  searchSelect, emptyState, dataTable, segmented, sectionTitle, chip, afterSave, dateInput,
} from '../components.js';
import { openSheet, closeTopSheet, confirmSheet, EDIT_DELETE_PASSWORD } from '../sheet.js';
import { buildReceiptPlan } from '../../docs/documents.js';
import { openDocumentPreview } from '../../docs/preview.js';
import { documentFileName } from '../../docs/files.js';
import { toast } from '../toast.js';
import { confirmNegativeTreasury } from '../treasury-warning.js';
import { visibleDivisions } from '../../auth/permissions.js';

export async function render(ctx) {
  const { store, route, container } = ctx;
  const division = route.division;
  const dataset = await store.loadDataset();
  const partyById = new Map(dataset.parties.map((party) => [party.id, party]));
  const payments = dataset.payments
    .filter((payment) => division === 'consolidated' || payment.division === division)
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))
      || String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      || String(b.id || '').localeCompare(String(a.id || '')));

  // From المجمّع there is no division to inherit: the sheet asks for one instead
  // of silently filing the voucher under chicks.
  const newPayment = () => openPaymentSheet(ctx, { division });

  container.appendChild(pageHeader({
    title: t('nav.payments'),
    subtitle: division === 'consolidated' ? t('common.allDivisions') : t(`divisions.${division}`),
    actions: button({ label: t('payments.new'), onClick: newPayment }),
  }));

  container.appendChild(dataTable({
    columns: [
      { key: 'date', label: t('common.date') },
      { key: 'party', label: t('documents.party') },
      { key: 'direction', label: t('payments.direction') },
      { key: 'method', label: t('payments.method') },
      { key: 'amount', label: t('common.total'), align: 'end' },
      { key: 'note', label: t('common.notes') },
      { key: 'receipt', label: '' },
    ],
    rows: payments,
    empty: emptyState({
      title: t('payments.emptyTitle'),
      hint: t('payments.emptyHint'),
      actionLabel: t('payments.new'),
      onAction: newPayment,
    }),
    renderCell: (payment, column) => {
      const party = partyById.get(payment.partyId);
      if (column.key === 'date') return fmtDate(payment.date);
      if (column.key === 'party') {
        const suffix = division === 'consolidated' ? ` (${t(`divisions.${payment.division}`)})` : '';
        return `${party ? party.name : t('common.unknown')}${suffix}`;
      }
      if (column.key === 'direction') return chip(payment.direction === 'in' ? t('payments.in') : t('payments.out'), payment.direction === 'in' ? 'positive' : 'negative');
      if (column.key === 'method') {
        const label = t(`payments.methods.${payment.method || 'cash'}`);
        if (payment.method === 'cheque' && payment.cheque) {
          return frag(label, ' · ', chip(t(`cheque.status.${payment.cheque.status}`), payment.cheque.status === 'cleared' ? 'positive' : payment.cheque.status === 'bounced' ? 'negative' : 'neutral'));
        }
        return label;
      }
      if (column.key === 'amount') return money(payment.amount);
      if (column.key === 'receipt') {
        return frag(
          button({
            label: t('documents.preview'),
            size: 'sm',
            tone: 'ghost',
            onClick: () => previewReceipt(ctx, payment, party),
          }),
          button({
            label: t('common.delete'),
            size: 'sm',
            tone: 'ghost',
            onClick: () => deletePaymentRow(ctx, payment, party),
          }),
        );
      }
      return payment.note || '—';
    },
  }));

  if (route.id === 'new') newPayment();
}

/** Builds the receipt plan for one payment and opens the shared preview. */
export async function deletePaymentRow(ctx, payment, party) {
  const amountText = money(payment.amount);
  const confirmed = await confirmSheet({
    title: t('payments.deleteTitle'),
    message: t('payments.deleteMessage', { party: party ? party.name : t('common.unknown'), amount: amountText }),
    confirmLabel: t('common.delete'),
    requirePassword: true,
    tone: 'danger',
  });
  if (!confirmed) return;
  await ctx.store.deletePayment(payment.id, EDIT_DELETE_PASSWORD);
  toast(t('payments.deleted'), { tone: 'success' });
  ctx.rerender();
}

async function previewReceipt(ctx, payment, party) {
  const dataset = await ctx.store.loadDataset();
  const settings = await ctx.store.settings();
  const side = payment.role === 'supplier' ? 'supplier' : 'customer';
  // Historical, like the invoice lines: later movements never change an old receipt.
  const historical = movementHistoricalBalance({
    partyId: payment.partyId,
    role: side,
    refId: payment.id,
    documents: dataset.documents,
    payments: dataset.payments,
    openingBalances: dataset.openingBalances,
  }, { chequeBalanceAt: settings.private.chequeBalanceAt }) || { previous: 0, current: 0 };
  const account = dataset.accounts.find((row) => row.id === (payment.accountId || (payment.cheque && payment.cheque.clearedAccountId)));
  const plan = buildReceiptPlan({
    payment,
    party,
    settings,
    balanceBefore: historical.previous,
    balanceAfter: historical.current,
    accountName: account ? account.name : '',
  });
  return openDocumentPreview({
    plan,
    fileName: documentFileName(payment.direction === 'in' ? 'receipt' : 'payment', payment.id.slice(0, 8), 'pdf'),
    title: t(payment.direction === 'in' ? 'payments.receiptIn' : 'payments.receiptOut'),
    pdfOptions: { title: t(payment.direction === 'in' ? 'payments.receiptIn' : 'payments.receiptOut'), author: settings.public.businessName || 'Nomo' },
    partyPhone: party ? party.phone : '',
    shareText: `${t('common.amount')} ${money(payment.amount)} ${t('common.currency')}`,
  });
}

export async function openPaymentSheet(ctx, { division, partyId, direction }) {
  const { store } = ctx;
  const dataset = await store.loadDataset();
  const settings = await store.settings();
  // the allocation rows must use the same cheque rule as the party balance
  const chequeOptions = { chequeBalanceAt: settings.private.chequeBalanceAt };
  const needsDivisionChoice = !division || division === 'consolidated';
  const draft = {
    division: needsDivisionChoice ? null : division,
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
    cheque: { number: '', bankName: '', dueDate: '' },
  };
  const body = el('div', { class: 'stack' });
  const allocationsNode = el('div', { class: 'stack' });
  let allocationSummary = null;

  const divisionNode = el('div');
  const renderDivisionChoice = () => {
    clear(divisionNode);
    if (!needsDivisionChoice) return;
    const divisionName = (id) => (settings.private.divisionNames && settings.private.divisionNames[id])
      || t(`divisions.${id}`);
    divisionNode.appendChild(field({
      label: t('payments.chooseDivision'),
      control: segmented({
        options: visibleDivisions().map((id) => ({ value: id, label: divisionName(id) })),
        value: draft.division,
        onChange: (value) => {
          draft.division = value;
          // the party and its allocations belonged to the previous division
          draft.partyId = null;
          draft.allocations = [];
          allocationTouched = false;
          renderDivisionChoice();
          renderParty();
          renderAllocations();
        },
      }),
      hint: draft.division ? null : t('payments.chooseDivisionHint'),
    }));
  };

  // A receipt (سند تحصيل) comes from a customer, a payment voucher (سند سداد) goes to a
  // supplier, so the field and its picker follow the direction instead of saying «الطرف».
  const partyFieldNode = el('div');
  const renderParty = () => {
    clear(partyFieldNode);
    const isOut = draft.direction === 'out';
    partyFieldNode.appendChild(field({
      label: t(isOut ? 'parties.supplierLabel' : 'parties.customerLabel'),
      control: searchSelect({
        items: dataset.parties
          .filter((party) => party.division === draft.division && (isOut ? party.isSupplier : party.isCustomer))
          .map((party) => ({
            value: party.id,
            label: party.name,
            sub: party.isCustomer && party.isSupplier ? t('parties.both') : party.isCustomer ? t('parties.customer') : t('parties.supplier'),
          })),
        value: draft.partyId,
        placeholder: t(isOut ? 'parties.chooseSupplier' : 'parties.chooseCustomer'),
        title: t(isOut ? 'parties.supplierLabel' : 'parties.customerLabel'),
        searchPlaceholder: t(isOut ? 'parties.searchSupplier' : 'parties.searchCustomer'),
        emptyTitle: t(isOut ? 'parties.pickSupplierEmpty' : 'parties.pickCustomerEmpty'),
        emptyHint: t(isOut ? 'parties.pickSupplierEmptyHint' : 'parties.pickCustomerEmptyHint'),
        onSelect: (value) => {
          draft.partyId = value;
          const party = dataset.parties.find((row) => row.id === value);
          if (party) {
            draft.role = party.isSupplier && !party.isCustomer ? 'supplier' : 'customer';
            draft.direction = draft.role === 'supplier' ? 'out' : 'in';
          }
          renderParty();
          renderDirection();
          renderAllocations();
        },
      }).node,
    }));
  };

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
        draft.role = value === 'out' ? 'supplier' : 'customer';
        // a party that does not fit the new direction is cleared, never carried over silently
        const chosen = dataset.parties.find((row) => row.id === draft.partyId);
        if (chosen && !(value === 'out' ? chosen.isSupplier : chosen.isCustomer)) draft.partyId = null;
        renderParty();
        renderDirection();
        renderAllocations();
      },
    }));
  };

  const methodNode = el('div');
  const accountNode = el('div');
  const chequeNode = el('div', { class: 'stack' });

  let accountError = '';
  const renderAccount = () => {
    clear(accountNode);
    if (draft.method === 'cheque') {
      accountNode.appendChild(el('p', { class: 'muted' }, t('payments.chequeAccountHint')));
      return;
    }
    const kinds = METHOD_ACCOUNT_KINDS[draft.method] || ['cash'];
    const options = dataset.accounts.filter((account) => kinds.includes(account.kind) && account.active !== false);
    if (!options.length) {
      accountNode.appendChild(el('p', { class: 'inline-error' }, t('payments.noChequeAccount')));
      return;
    }
    const picker = searchSelect({
      items: options.map((account) => ({ value: account.id, label: account.name, sub: t(`accounts.${account.kind}`) })),
      value: draft.accountId,
      placeholder: t('documents.chooseAccount'),
      onSelect: (value) => {
        draft.accountId = value;
        if (accountError) { accountError = ''; renderAccount(); }
      },
    });
    accountNode.appendChild(picker.node);
    if (accountError) accountNode.appendChild(el('span', { class: 'field__error' }, accountError));
  };

  const renderCheque = () => {
    clear(chequeNode);
    if (draft.method !== 'cheque') return;
    chequeNode.appendChild(field({
      label: t('payments.chequeNumber'),
      control: textInput({ value: draft.cheque.number, onInput: (value) => { draft.cheque.number = value; } }),
    }));
    chequeNode.appendChild(field({
      label: t('payments.chequeBank'),
      control: textInput({ value: draft.cheque.bankName, onInput: (value) => { draft.cheque.bankName = value; } }),
    }));
    chequeNode.appendChild(field({
      label: t('payments.chequeDueDate'),
      control: dateInput({ value: draft.cheque.dueDate, onChange: (value) => { draft.cheque.dueDate = value || ''; } }),
    }));
  };

  const renderMethod = () => {
    clear(methodNode);
    methodNode.appendChild(segmented({
      options: PAYMENT_METHODS.map((method) => ({ value: method, label: t(`payments.methods.${method}`) })),
      value: draft.method,
      onChange: (value) => {
        draft.method = value;
        draft.accountId = null;
        renderMethod();
        renderAccount();
        renderCheque();
      },
    }));
  };

  // Auto-allocation: while he has not touched a row, the voucher is spread over the party's
  // open invoices oldest first, exactly as the manual rows are built, so they stay editable.
  // The first manual edit stops the automatic pass for this voucher: his numbers win.
  let allocationTouched = false;



  function allocatedTotal() {
    return draft.allocations.reduce((sum, row) => sum + Math.max(0, Math.trunc(row.amount || 0)), 0);
  }

  function renderAllocationSummary() {
    if (!allocationSummary) return;
    clear(allocationSummary);
    const total = allocatedTotal();
    const left = Math.max(0, Math.trunc(draft.amount || 0) + Math.trunc(draft.discount || 0) - total);
    allocationSummary.appendChild(el('p', { class: left > 0 ? 'muted' : 'muted' },
      t('payments.allocatedLine', { allocated: money(total), left: money(left) })));
    if (total > Math.trunc(draft.amount || 0) + Math.trunc(draft.discount || 0)) {
      allocationSummary.appendChild(el('p', { class: 'field__error' }, t('payments.allocateExceeds')));
    }
  }

  function renderAllocations() {
    clear(allocationsNode);
    if (!draft.partyId) return;
    const aging = computeAging({
      partyId: draft.partyId,
      role: draft.role,
      documents: dataset.documents,
      payments: dataset.payments,
      openingBalances: dataset.openBalances || dataset.openingBalances,
      asOf: today(),
    }, chequeOptions);
    const open = aging.items.filter((item) => item.kind === 'document');
    if (open.length === 0) {
      draft.allocations = [];
      allocationsNode.appendChild(el('p', { class: 'muted' }, t('payments.noOpenInvoices')));
      return;
    }
    if (!allocationTouched) draft.allocations = autoAllocate(open, Math.trunc(draft.amount || 0) + Math.trunc(draft.discount || 0));
    allocationsNode.appendChild(sectionTitle(t('payments.allocate')));
    allocationsNode.appendChild(el('p', { class: 'muted' }, t(allocationTouched ? 'payments.allocateHint' : 'payments.allocateAutoHint')));
    for (const invoice of open) {
      const existing = draft.allocations.find((row) => row.documentId === invoice.documentId);
      allocationsNode.appendChild(el('div', { class: 'alloc-row' },
        el('span', { class: 'alloc-row__label' }, `${invoice.number} · ${fmtDate(invoice.dueDate)}`),
        el('span', { class: 'muted' }, money(invoice.remaining)),
        numberInput({
          value: existing ? existing.amount : 0,
          scale: 2,
          onChange: (value) => {
            allocationTouched = true;
            const found = draft.allocations.find((entry) => entry.documentId === invoice.documentId);
            if (found) found.amount = value || 0;
            else draft.allocations.push({ documentId: invoice.documentId, amount: value || 0 });
            renderAllocationSummary();
          },
        })));
    }
    allocationSummary = el('div');
    allocationsNode.appendChild(allocationSummary);
    renderAllocationSummary();
  }

  body.appendChild(divisionNode);
  body.appendChild(partyFieldNode);
  body.appendChild(field({ label: t('payments.direction'), control: directionNode }));
  body.appendChild(el('div', { class: 'grid-2' },
    field({
      label: t('common.amount'),
      control: numberInput({
        value: draft.amount,
        scale: 2,
        onChange: (value) => {
          draft.amount = value || 0;
          if (!allocationTouched) renderAllocations();
          else renderAllocationSummary();
        },
      }),
    }),
    field({
      label: t('payments.discount'),
      control: numberInput({ value: draft.discount, scale: 2, onChange: (value) => { draft.discount = value || 0; if (!allocationTouched) renderAllocations(); else renderAllocationSummary(); } }),
      hint: t('payments.discountHint'),
    })));
  body.appendChild(field({ label: t('payments.method'), control: methodNode }));
  body.appendChild(field({ label: t('documents.paidAccount'), control: accountNode, hint: t('payments.accountHint') }));
  body.appendChild(chequeNode);
  body.appendChild(field({
    label: t('common.date'),
    control: dateInput({ value: draft.date, onChange: (value) => { draft.date = value || ''; } }),
  }));
  body.appendChild(field({ label: t('common.notes'), control: textArea({ value: draft.note, onInput: (value) => { draft.note = value; } }) }));
  body.appendChild(allocationsNode);
  renderDivisionChoice();
  renderParty();
  renderDirection();
  renderMethod();
  renderAccount();
  renderCheque();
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
            accountError = '';
            if (!draft.division) throw new Error(t('validation.divisionRequired'));
            if (!draft.partyId) throw new Error(t('validation.partyRequired'));
            const isCheque = draft.method === 'cheque';
            if (!isCheque && !draft.accountId) {
              // the mistake belongs beside the empty field, not at the top of a long sheet
              accountError = t('validation.accountRequired');
              renderAccount();
              return;
            }
            if (isCheque && !draft.cheque.dueDate) throw new Error(t('validation.chequeDueDateRequired'));
            const allocations = draft.allocations.filter((row) => row.amount > 0);
            const allocatedSum = allocations.reduce((sum, row) => sum + Math.trunc(row.amount || 0), 0);
            if (allocatedSum > Math.trunc(draft.amount || 0) + Math.trunc(draft.discount || 0)) {
              renderAllocationSummary();
              return;
            }
            if (!isCheque && draft.direction === 'out'
              && !(await confirmNegativeTreasury(store, [{ accountId: draft.accountId, amount: draft.amount }]))) return;
            await store.create('payments', {
              division: draft.division,
              partyId: draft.partyId,
              role: draft.role,
              direction: draft.direction,
              amount: draft.amount,
              discount: draft.discount,
              accountId: isCheque ? null : draft.accountId,
              method: draft.method,
              cheque: isCheque
                ? {
                  number: draft.cheque.number || '',
                  bankName: draft.cheque.bankName || '',
                  dueDate: draft.cheque.dueDate,
                  status: 'pending',
                  statusDate: null,
                  clearedAccountId: null,
                }
                : null,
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
