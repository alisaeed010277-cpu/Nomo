// Collections and supplier payments: party, amount, method (cash / bank transfer /
// postal / cheque), the account that matches the method, and optional allocation to
// open invoices. A cheque carries its number, bank and due date and stays pending until
// it is cleared from the cheques screen.

import { computeAging, autoAllocate, openingAllocationReserve, movementHistoricalBalance, paymentKind, paymentSettles, canonicalAllocations } from '../../domain/ledger.js';
import { filterPayments } from '../../domain/search.js';
import { exportExcel } from '../../docs/exports.js';
import { PAYMENT_METHODS, METHOD_ACCOUNT_KINDS, chequeStatusLabelKey } from '../../domain/cheques.js';
import { t } from '../../i18n/ar.js';
import { money, date as fmtDate, today, digits } from '../format.js';
import {
  el, frag, clear, pageHeader, button, field, textInput, numberInput, textArea,
  searchSelect, emptyState, dataTable, segmented, sectionTitle, chip, afterSave, consumeNewRoute, dateInput,
} from '../components.js';
import { openSheet, confirmSheet, requirePasswordSheet, EDIT_DELETE_PASSWORD } from '../sheet.js';
import { buildReceiptPlan } from '../../docs/documents.js';
import { openDocumentPreview } from '../../docs/preview.js';
import { documentFileName, reportFileName } from '../../docs/files.js';
import { toast } from '../toast.js';
import {
  confirmNegativeTreasury, treasuryChangeOutflows, paymentTreasuryEffects,
} from '../treasury-warning.js';
import { visibleDivisions } from '../../auth/permissions.js';
import { accountsForDivision } from '../../domain/treasury.js';

const KIND_LABEL = {
  customerIn: 'payments.kindCustomerIn',
  supplierOut: 'payments.kindSupplierOut',
  customerOut: 'payments.kindCustomerOut',
  supplierIn: 'payments.kindSupplierIn',
};
// A bounced/cancelled cheque settles nothing: it stays listed for the
// record but never counts in the summary line or the Excel totals.
export function deadCheque(payment) {
  return Boolean(payment && payment.method === 'cheque' && payment.cheque
    && ['bounced', 'cancelled'].includes(payment.cheque.status));
}

// C6: a settled cheque (cleared/bounced/cancelled) is final paper —
// never deleted, and its kind/party/allocations are frozen in the editor
// exactly as the store refuses them.
export function settledCheque(payment) {
  return Boolean(payment && payment.method === 'cheque' && payment.cheque
    && ['cleared', 'bounced', 'cancelled'].includes(payment.cheque.status));
}

export function paymentKindLabel(payment) {
  return t(KIND_LABEL[paymentKind(payment)] || 'payments.in');
}

/**
 * The payments Excel sheet, one reading with the screen summary (CB-20):
 * وارد and صادر are separate money columns, a bounced/cancelled cheque
 * still prints for the record with its status named, but it feeds no
 * total — the old sheet summed in + out + dead paper into one figure
 * (10,000 in + 4,000 out + 6,000 bounced read «الإجمالي 20,000»).
 */
export function paymentsExcelSheet(rows, partyById, accountById) {
  const counted = (rows || []).filter((row) => !deadCheque(row));
  const sum = (list, pick) => list.reduce((total, row) => total + Math.trunc(pick(row) || 0), 0);
  const inTotal = sum(counted.filter((row) => row.direction === 'in'), (row) => row.amount);
  const outTotal = sum(counted.filter((row) => row.direction === 'out'), (row) => row.amount);
  const discountTotal = sum(counted, (row) => row.discount);
  return {
    columns: [
      { label: t('common.date'), width: 14, type: 'date' },
      { label: t('documents.party'), width: 30 },
      { label: t('payments.kind'), width: 20 },
      { label: t('payments.method'), width: 16 },
      { label: t('cheque.statusLabel'), width: 14 },
      { label: t('accounts.name'), width: 22 },
      { label: t('reports.columns.inflow'), width: 16, type: 'money' },
      { label: t('reports.columns.outflow'), width: 16, type: 'money' },
      { label: t('payments.discount'), width: 16, type: 'money' },
      { label: t('common.notes'), width: 30 },
    ],
    rows: (rows || []).map((payment) => {
      const party = partyById.get(payment.partyId);
      const account = accountById.get(payment.accountId
        || (payment.cheque && payment.cheque.clearedAccountId));
      const amount = Math.trunc(payment.amount || 0);
      return [
        payment.date || '',
        party ? party.name : '',
        paymentKindLabel(payment),
        t(`payments.methods.${payment.method || 'cash'}`),
        payment.method === 'cheque' && payment.cheque
          ? t(chequeStatusLabelKey(payment.cheque.status)) : '',
        account ? account.name : '',
        payment.direction === 'in' ? amount : '',
        payment.direction === 'out' ? amount : '',
        Math.trunc(payment.discount || 0),
        payment.note || '',
      ];
    }),
    totals: [
      t('common.totalLiveCheques'), '', '', '', '', '',
      inTotal, outTotal, discountTotal,
      t('common.netMovement', { amount: money(inTotal - outTotal) }),
    ],
    summary: { inTotal, outTotal, discountTotal, net: inTotal - outTotal },
  };
}

export async function render(ctx) {
  const { store, route, container } = ctx;
  const division = route.division;
  const dataset = await store.loadDataset();
  const settings = await store.settings();
  const partyById = new Map(dataset.parties.map((party) => [party.id, party]));
  const accountById = new Map(dataset.accounts.map((account) => [account.id, account]));
  const payments = dataset.payments
    .filter((payment) => division === 'consolidated' || payment.division === division)
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))
      || String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      || String(b.id || '').localeCompare(String(a.id || '')));
  const state = { search: '', from: '', to: '' };
  const filtered = () => filterPayments(payments, dataset.parties, state);

  // From المجمّع there is no division to inherit: the sheet asks for one instead
  // of silently filing the voucher under chicks.
  const newPayment = () => openPaymentSheet(ctx, { division });

  const listNode = el('div', { class: 'stack' });
  function renderRows() {
    clear(listNode);
    const rows = filtered();
    if (!rows.length && (state.search.trim() || state.from || state.to)) {
      listNode.appendChild(emptyState({
        title: t('common.noResults'),
        hint: t(state.from || state.to ? 'common.noResultsFilterHint' : 'common.noResultsHint'),
      }));
      return;
    }
    listNode.appendChild(dataTable({
      columns: [
        { key: 'date', label: t('common.date') },
        { key: 'party', label: t('documents.party') },
        { key: 'direction', label: t('payments.kind') },
        { key: 'method', label: t('payments.method') },
        { key: 'amount', label: t('common.total'), align: 'end' },
        { key: 'note', label: t('common.notes') },
        { key: 'receipt', label: '' },
      ],
      rows,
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
        if (column.key === 'direction') {
          return chip(paymentKindLabel(payment), payment.direction === 'in' ? 'positive' : 'negative');
        }
        if (column.key === 'method') {
          const label = t(`payments.methods.${payment.method || 'cash'}`);
          if (payment.method === 'cheque' && payment.cheque) {
            return frag(label, ' · ', chip(t(chequeStatusLabelKey(payment.cheque.status)), payment.cheque.status === 'cleared' ? 'positive' : payment.cheque.status === 'bounced' ? 'negative' : 'neutral'));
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
              label: t('common.edit'),
              size: 'sm',
              tone: 'ghost',
              onClick: () => openPaymentSheet(ctx, { division: payment.division, payment }),
            }),
            settledCheque(payment) ? null : button({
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
    if (rows.length) {
      const counted = rows.filter((row) => !deadCheque(row));
      const inTotal = counted.filter((row) => row.direction === 'in')
        .reduce((sum, row) => sum + Math.trunc(row.amount || 0), 0);
      const outTotal = counted.filter((row) => row.direction === 'out')
        .reduce((sum, row) => sum + Math.trunc(row.amount || 0), 0);
      listNode.appendChild(el('p', { class: 'muted' }, t('payments.summaryLine', {
        count: digits(rows.length), inTotal: money(inTotal), outTotal: money(outTotal),
      })));
    }
  }

  container.appendChild(pageHeader({
    title: t('nav.payments'),
    subtitle: division === 'consolidated' ? t('common.allDivisions') : t(`divisions.${division}`),
    actions: frag(
      button({
        label: t('reports.excel'),
        tone: 'ghost',
        onClick: () => {
          const rows = filtered();
          exportExcel({
            settings,
            fileName: reportFileName('payments', state.from || today(), state.to || today(), 'xlsx'),
            title: t('nav.payments'),
            period: division === 'consolidated' ? t('common.allDivisions') : t(`divisions.${division}`),
            ...paymentsExcelSheet(rows, partyById, accountById),
          });
        },
      }),
      button({ label: t('payments.new'), onClick: newPayment })),
  }));
  container.appendChild(el('div', { class: 'filters' },
    textInput({
      placeholder: t('payments.searchPlaceholder'),
      onInput: (value) => { state.search = value; renderRows(); },
    }),
    el('div', { class: 'filters__row' },
      el('label', { class: 'filters__field' }, el('span', {}, t('common.from')), dateInput({
        value: state.from,
        allowClear: true,
        onChange: (value) => { state.from = value || ''; renderRows(); },
      })),
      el('label', { class: 'filters__field' }, el('span', {}, t('common.to')), dateInput({
        value: state.to,
        allowClear: true,
        onChange: (value) => { state.to = value || ''; renderRows(); },
      })))));
  container.appendChild(listNode);
  renderRows();

  if (route.id === 'new') { consumeNewRoute(ctx); newPayment(); }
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
  // Deleting a receipt (or a cleared incoming cheque) pulls its money back
  // out of the account it landed in: warn before that account goes
  // negative. Deleting a payout only returns money and warns never.
  if (!(await confirmNegativeTreasury(ctx.store, treasuryChangeOutflows(paymentTreasuryEffects(payment), [])))) return;
  await ctx.store.deletePayment(payment.id, EDIT_DELETE_PASSWORD, { expectedRev: payment.rev });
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
          items: dataset.items,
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
    title: paymentKindLabel(payment),
    pdfOptions: { title: paymentKindLabel(payment), author: settings.public.businessName || 'Nomo' },
    partyPhone: party ? party.phone : '',
    shareText: `${t('common.amount')} ${money(payment.amount)} ${t('common.currency')}`,
  });
}

export async function openPaymentSheet(ctx, { division, partyId, direction, role, payment }) {
  const { store } = ctx;
  const dataset = await store.loadDataset();
  const settings = await store.settings();
  // the allocation rows must use the same cheque rule as the party balance
  const chequeOptions = { chequeBalanceAt: settings.private.chequeBalanceAt };
  const isEdit = Boolean(payment);
  const needsDivisionChoice = !isEdit && (!division || division === 'consolidated');
  const draft = payment
    ? {
      division: payment.division,
      partyId: payment.partyId,
      role: payment.role || (payment.direction === 'out' ? 'supplier' : 'customer'),
      direction: payment.direction || 'in',
      amount: Math.trunc(payment.amount || 0),
      discount: Math.trunc(payment.discount || 0),
      accountId: payment.accountId || null,
      method: payment.method || 'cash',
      date: payment.date || today(),
      note: payment.note || '',
      allocations: canonicalAllocations(payment.allocations),
      cheque: payment.cheque
        ? { ...payment.cheque }
        : { number: '', bankName: '', dueDate: '' },
    }
    : {
      division: needsDivisionChoice ? null : division,
      partyId: partyId || null,
      role: role || (direction === 'out' ? 'supplier' : 'customer'),
      direction: direction || (role === 'supplier' ? 'out' : 'in'),
      amount: null,
      discount: null,
      accountId: null,
      method: 'cash',
      date: today(),
      note: '',
      allocations: [],
      cheque: { number: '', bankName: '', dueDate: '' },
    };
  const settles = () => paymentSettles(draft);
  // A settled cheque (bounced/cancelled/cleared) is final paper: method and
  // amount are locked in the editor exactly as the store refuses them.
  const chequeLocked = Boolean(isEdit && payment.method === 'cheque' && payment.cheque
    && ['bounced', 'cancelled', 'cleared'].includes(payment.cheque.status));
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
          clearAllocations();
          // an account of the previous division is not this division's money
          const kinds = METHOD_ACCOUNT_KINDS[draft.method] || ['cash'];
          if (draft.accountId && !accountsForDivision(dataset.accounts, value, { kinds })
            .some((account) => account.id === draft.accountId)) {
            draft.accountId = null;
          }
          renderDivisionChoice();
          renderParty();
          renderAccount();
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
    const isSupplier = draft.role === 'supplier';
    if (chequeLocked) {
      const chosen = dataset.parties.find((party) => party.id === draft.partyId);
      partyFieldNode.appendChild(field({
        label: t(isSupplier ? 'parties.supplierLabel' : 'parties.customerLabel'),
        control: el('p', { class: 'muted' }, chosen ? chosen.name : t('common.unknown')),
      }));
      return;
    }
    partyFieldNode.appendChild(field({
      label: t(isSupplier ? 'parties.supplierLabel' : 'parties.customerLabel'),
      control: searchSelect({
        items: dataset.parties
          .filter((party) => (party.division === draft.division
            && (isSupplier ? party.isSupplier : party.isCustomer))
            || party.id === draft.partyId)
          .map((party) => ({
            value: party.id,
            label: party.name,
            sub: party.isCustomer && party.isSupplier ? t('parties.both') : party.isCustomer ? t('parties.customer') : t('parties.supplier'),
          })),
        value: draft.partyId,
        placeholder: t(isSupplier ? 'parties.chooseSupplier' : 'parties.chooseCustomer'),
        title: t(isSupplier ? 'parties.supplierLabel' : 'parties.customerLabel'),
        searchPlaceholder: t(isSupplier ? 'parties.searchSupplier' : 'parties.searchCustomer'),
        emptyTitle: t(isSupplier ? 'parties.pickSupplierEmpty' : 'parties.pickCustomerEmpty'),
        emptyHint: t(isSupplier ? 'parties.pickSupplierEmptyHint' : 'parties.pickCustomerEmptyHint'),
        onSelect: (value) => {
          // Manual allocations point at the previous party's invoices:
          // switching party clears them (and the manual flag), so the new
          // party starts from the automatic spread instead of silently
          // carrying — and saving — the old party's allocation rows.
          if (value !== draft.partyId) clearAllocations();
          draft.partyId = value;
          renderParty();
          renderAllocations();
        },
      }).node,
    }));
  };

  const directionNode = el('div');
  const KIND_FIELDS = {
    customerIn: { role: 'customer', direction: 'in' },
    supplierOut: { role: 'supplier', direction: 'out' },
    customerOut: { role: 'customer', direction: 'out' },
    supplierIn: { role: 'supplier', direction: 'in' },
  };
  const renderDirection = () => {
    clear(directionNode);
    if (chequeLocked) {
      directionNode.appendChild(chip(t(KIND_LABEL[paymentKind(draft)] || 'payments.in'),
        draft.direction === 'in' ? 'positive' : 'negative'));
      return;
    }
    directionNode.appendChild(segmented({
      options: Object.keys(KIND_FIELDS).map((kind) => ({ value: kind, label: t(KIND_LABEL[kind]) })),
      value: paymentKind(draft),
      onChange: (kind) => {
        const next = KIND_FIELDS[kind];
        if (!next || (next.role === draft.role && next.direction === draft.direction)) return;
        // Another kind allocates over other invoices (or none, for a
        // refund): the old rows and discount never carry over silently.
        clearAllocations();
        draft.role = next.role;
        draft.direction = next.direction;
        if (!settles()) draft.discount = 0;
        const chosen = dataset.parties.find((row) => row.id === draft.partyId);
        if (chosen && !(draft.role === 'supplier' ? chosen.isSupplier : chosen.isCustomer)) {
          draft.partyId = null;
        }
        renderParty();
        renderDirection();
        renderAmount();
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
    // This division's accounts plus the shared ones, disabled excluded —
    // never another division's treasury. The account an edited voucher
    // already points at stays listed (labelled if disabled) so an amount
    // edit never silently loses it.
    const options = accountsForDivision(dataset.accounts, draft.division, {
      kinds,
      linkedAccountId: isEdit && payment.method === draft.method ? payment.accountId : null,
    });
    if (!options.length) {
      accountNode.appendChild(el('p', { class: 'inline-error' }, t('payments.noChequeAccount')));
      return;
    }
    const picker = searchSelect({
      items: options.map((account) => ({
        value: account.id,
        label: account.name,
        sub: [t(`accounts.${account.kind}`),
          account.active === false ? t('accounts.disabled') : null].filter(Boolean).join(' · '),
      })),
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
      options: PAYMENT_METHODS.map((method) => ({
        value: method, label: t(`payments.methods.${method}`),
        disabled: chequeLocked && method !== draft.method,
      })),
      value: draft.method,
      onChange: (value) => {
        if (chequeLocked) return;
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
  // Editing starts manual: the stored rows are the user's, and opening the
  // editor must never auto-spread a voucher that was left unallocated.
  let allocationTouched = isEdit;
  let allocationCapWarning = '';

  function clearAllocations() {
    draft.allocations = [];
    allocationTouched = false;
    allocationCapWarning = '';
  }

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
    if (allocationCapWarning) {
      allocationSummary.appendChild(el('p', { class: 'field__error' }, allocationCapWarning));
    }
  }

  function renderAllocations() {
    clear(allocationsNode);
    if (!settles()) {
      allocationsNode.appendChild(el('p', { class: 'muted' }, t('payments.refundHint')));
      return;
    }
    if (!draft.partyId) return;
    const aging = computeAging({
      partyId: draft.partyId,
      role: draft.role,
      documents: dataset.documents,
      // Exclude the voucher being edited: its own allocations already
      // reduced the invoices, so the caps would refuse keeping them.
      payments: isEdit ? dataset.payments.filter((row) => row.id !== payment.id) : dataset.payments,
      openingBalances: dataset.openBalances || dataset.openingBalances,
      items: dataset.items,
      asOf: today(),
    }, chequeOptions);
    // Gross remaining: unallocated credit may already be netted against an
    // invoice in the aging reading, but a new voucher can still be pointed
    // at what the invoice itself can absorb.
    const open = aging.items.filter((item) => item.kind === 'document')
      .map((item) => ({ ...item, remaining: item.grossRemaining ?? item.remaining }));
    // Invoices this voucher already allocates to stay visible even when the
    // aging reading no longer lists them (a return covered the invoice, or
    // it is future-dated): opening the editor used to wipe those allocations
    // silently on save. Their cap is at least the allocated amount, so
    // keeping them is always allowed; raising beyond it is not invented.
    const allocatedInvoices = [];
    // H14: an allocation whose invoice was deleted (another device) used
    // to vanish from this list while staying in the draft, so every save
    // died on missingDocument with no way to remove the dead row. It is
    // shown as an orphan with a remove button instead.
    const orphanAllocations = [];
    for (const row of draft.allocations) {
      if (!row || !row.documentId || open.some((item) => item.documentId === row.documentId)) continue;
      const document = dataset.documents.find((entry) => entry.id === row.documentId);
      if (!document || document.deletedAt) {
        orphanAllocations.push(row);
        continue;
      }
      allocatedInvoices.push({
        documentId: document.id,
        number: document.number,
        dueDate: document.dueDate || document.date,
        remaining: Math.max(0, Math.trunc(row.amount || 0)),
      });
    }
    open.push(...allocatedInvoices);
    if (orphanAllocations.length) {
      allocationsNode.appendChild(sectionTitle(t('payments.allocate')));
      allocationsNode.appendChild(el('p', { class: 'inline-error' },
        t('round61.orphanAllocation')));
      for (const row of orphanAllocations) {
        allocationsNode.appendChild(el('div', { class: 'alloc-row' },
          el('span', { class: 'alloc-row__label' }, t('round61.deletedInvoice')),
          el('span', { class: 'muted' }, money(Math.max(0, Math.trunc(row.amount || 0)))),
          chequeLocked ? null : button({
            label: t('common.remove'),
            size: 'sm',
            tone: 'ghost',
            onClick: () => {
              draft.allocations = draft.allocations
                .filter((entry) => entry.documentId !== row.documentId);
              allocationTouched = true;
              renderAllocations();
            },
          })));
      }
    }
    if (open.length === 0) {
      if (!orphanAllocations.length) {
        allocationsNode.appendChild(el('p', { class: 'muted' }, t('payments.noOpenInvoices')));
      }
      allocationSummary = el('div');
      allocationsNode.appendChild(allocationSummary);
      renderAllocationSummary();
      return;
    }
    // Oldest first includes the opening balance, which no allocation can
    // name: reserve its still-open amount (net of credit already standing
    // on the account) and point only the excess at invoices. Pointing the
    // whole voucher at a fresh invoice left the opening overdue forever.
    if (!allocationTouched) {
      draft.allocations = autoAllocate(
        open,
        Math.trunc(draft.amount || 0) + Math.trunc(draft.discount || 0),
        openingAllocationReserve(aging));
    }
    if (!orphanAllocations.length) allocationsNode.appendChild(sectionTitle(t('payments.allocate')));
    allocationsNode.appendChild(el('p', { class: 'muted' }, t(allocationTouched ? 'payments.allocateHint' : 'payments.allocateAutoHint')));
    for (const invoice of open) {
      const existing = draft.allocations.find((row) => row.documentId === invoice.documentId);
      const allocationInput = numberInput({
        value: existing ? existing.amount : 0,
        scale: 2,
        disabled: chequeLocked,
        onChange: (value) => {
          allocationTouched = true;
          const found = draft.allocations.find((entry) => entry.documentId === invoice.documentId);
          const others = draft.allocations.filter((entry) => entry.documentId !== invoice.documentId).reduce((sum, entry) => sum + Math.max(0, Math.trunc(entry.amount || 0)), 0);
          const cap = Math.max(0, Math.min(invoice.remaining, Math.trunc(draft.amount || 0) + Math.trunc(draft.discount || 0) - others));
          const entered = Math.max(0, value || 0);
          const capped = Math.min(entered, cap);
          // Clipping is never silent: the summary names what was typed and
          // what was actually recorded, and the field itself is reset to
          // the recorded figure on blur (below).
          allocationCapWarning = entered > cap
            ? t('payments.allocateCapped', { entered: money(entered), allowed: money(cap) })
            : '';
          if (found) found.amount = capped;
          else draft.allocations.push({ documentId: invoice.documentId, amount: capped });
          renderAllocationSummary();
        },
      });
      allocationInput.addEventListener('blur', () => {
        const row = draft.allocations.find((entry) => entry.documentId === invoice.documentId);
        allocationInput.setScaledValue(row ? row.amount : 0);
      });
      allocationsNode.appendChild(el('div', { class: 'alloc-row' },
        el('span', { class: 'alloc-row__label' }, `${invoice.number} · ${fmtDate(invoice.dueDate)}`),
        el('span', { class: 'muted' }, money(invoice.remaining)),
        allocationInput));
    }
    allocationSummary = el('div');
    allocationsNode.appendChild(allocationSummary);
    renderAllocationSummary();
  }

  const amountNode = el('div');
  const renderAmount = () => {
    clear(amountNode);
    const amountField = field({
      label: t('common.amount'),
      control: numberInput({
        value: draft.amount,
        scale: 2,
        disabled: chequeLocked,
        onChange: (value) => {
          draft.amount = value || 0;
          // The cap just moved; an old clipping warning no longer describes it.
          allocationCapWarning = '';
          if (!allocationTouched) renderAllocations();
          else renderAllocationSummary();
        },
      }),
    });
    if (!settles()) {
      amountNode.appendChild(amountField);
      return;
    }
    amountNode.appendChild(el('div', { class: 'grid-2' },
      amountField,
      field({
        label: t('payments.discount'),
        control: numberInput({ value: draft.discount, scale: 2, disabled: chequeLocked, onChange: (value) => { draft.discount = value || 0; allocationCapWarning = ''; if (!allocationTouched) renderAllocations(); else renderAllocationSummary(); } }),
        hint: t('payments.discountHint'),
      })));
  };

  body.appendChild(divisionNode);
  body.appendChild(partyFieldNode);
  body.appendChild(field({ label: t('payments.kind'), control: directionNode }));
  body.appendChild(amountNode);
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
  renderAmount();
  renderMethod();
  renderAccount();
  renderCheque();
  renderAllocations();

  const sheet = openSheet({
    title: t(isEdit ? 'payments.editTitle' : 'payments.new'),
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
              // Beside the empty field AND impossible to miss: the inline
              // error alone sat far above the allocation rows the user had
              // scrolled to, so «حفظ» looked frozen. Show the sheet error
              // (footer + toast, the same pattern as every other save
              // refusal) and bring the account field back into view.
              accountError = t('validation.accountRequired');
              renderAccount();
              sheet.showError(accountError);
              accountNode.scrollIntoView({ behavior: 'smooth', block: 'center' });
              const focusable = accountNode.querySelector('input, button, select');
              if (focusable) focusable.focus({ preventScroll: true });
              return;
            }
            if (isCheque && !draft.cheque.dueDate) throw new Error(t('validation.chequeDueDateRequired'));
            if (!Number.isInteger(draft.amount) || draft.amount <= 0) {
              throw new Error(t('validation.amountRequired'));
            }
            const allocations = settles() ? draft.allocations.filter((row) => row.amount > 0) : [];
            const allocatedSum = allocations.reduce((sum, row) => sum + Math.trunc(row.amount || 0), 0);
            if (allocatedSum > Math.trunc(draft.amount || 0) + Math.trunc(draft.discount || 0)) {
              renderAllocationSummary();
              toast(t('payments.allocateExceeds'), { tone: 'error', duration: 6000 });
              return;
            }
            const payload = {
              division: draft.division,
              partyId: draft.partyId,
              role: draft.role,
              direction: draft.direction,
              amount: draft.amount,
              discount: settles() ? draft.discount : 0,
              accountId: isCheque ? null : draft.accountId,
              method: draft.method,
              cheque: isCheque
                ? {
                  // Editing a cheque keeps its status/clearing exactly; only
                  // the paper details above are editable here.
                  ...(isEdit && payment.cheque ? payment.cheque : {
                    status: 'pending', statusDate: null, clearedAccountId: null,
                  }),
                  number: draft.cheque.number || '',
                  bankName: draft.cheque.bankName || '',
                  dueDate: draft.cheque.dueDate,
                }
                : null,
              date: draft.date,
              note: draft.note,
              allocations,
            };
            // Compare the old voucher's treasury effect with the payload
            // actually being saved: a payout warns on its increase, but
            // shrinking/moving/flipping a receipt — or turning it into a
            // pending cheque — drains the account it landed in just the
            // same, and a cleared cheque drains its cleared account.
            if (!(await confirmNegativeTreasury(store, treasuryChangeOutflows(
              paymentTreasuryEffects(isEdit ? payment : null), paymentTreasuryEffects(payload))))) return;
            if (isEdit) {
              if (!(await requirePasswordSheet())) return;
              await store.update('payments', payment.id, payload, { expectedRev: payment.rev });
              toast(t('payments.updated'), { tone: 'success' });
              sheet.close();
              ctx.rerender();
              return;
            }
            await store.create('payments', payload);
            toast(t('payments.saved'), { tone: 'success' });
            document.dispatchEvent(new CustomEvent('pt:saved'));
            afterSave(ctx, 'payments', sheet);
          } catch (error) {
            const message = error && error.code
              ? t(error.code, (error.details && error.details.params) || undefined)
              : String(error && error.message ? error.message : error);
            sheet.showError(message);
          }
        },
      },
    ],
  });
}
