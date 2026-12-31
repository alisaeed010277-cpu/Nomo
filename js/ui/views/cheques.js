// Cheques: received from customers and issued to suppliers, inside a division and under
// المجمّع. Status changes are normal edits on the payment record (rev bump, audit row,
// synced). A cheque is never deleted; bounced and cancelled stay visible.

import { applyChequeAction, isChequePayment, chequeAlerts, chequeStatus, chequeStatusLabelKey } from '../../domain/cheques.js';
import { t } from '../../i18n/ar.js';
import { exportExcel } from '../../docs/exports.js';
import { reportFileName } from '../../docs/files.js';
import { money, date as fmtDate, today, digits } from '../format.js';
import {
  el, clear, pageHeader, button, field, searchSelect, emptyState, dataTable, tabs, chip, dateInput, sectionTitle,
} from '../components.js';
import { openSheet, confirmSheet, requirePasswordSheet } from '../sheet.js';
import { toast } from '../toast.js';
import { confirmNegativeTreasury } from '../treasury-warning.js';

const STATUS_TONE = { pending: 'neutral', cleared: 'positive', bounced: 'negative', cancelled: 'neutral' };

/**
 * The cheques Excel sheet: وارد/صادر in separate money columns with
 * live-only totals per direction — never one sum of received + issued
 * (the payments-sheet rule, CB-20, applied to its twin).
 */
export function chequesExcelSheet(all, partyById) {
  const live = (all || []).filter((payment) => !['bounced', 'cancelled'].includes(payment.cheque.status));
  const sum = (direction) => live.filter((payment) => payment.direction === direction)
    .reduce((total, payment) => total + Math.trunc(payment.amount || 0), 0);
  const inTotal = sum('in');
  const outTotal = sum('out');
  return {
    columns: [
      { label: t('cheque.number'), width: 16 },
      { label: t('documents.party'), width: 28 },
      { label: t('cheque.bank'), width: 22 },
      { label: t('cheque.dueDate'), width: 14, type: 'date' },
      { label: t('reports.columns.inflow'), width: 16, type: 'money' },
      { label: t('reports.columns.outflow'), width: 16, type: 'money' },
      { label: t('cheque.statusLabel'), width: 14 },
      { label: t('documents.type'), width: 14 },
    ],
    rows: (all || []).map((payment) => {
      const party = partyById.get(payment.partyId);
      const amount = Math.trunc(payment.amount || 0);
      return [
        payment.cheque.number || '',
        party ? party.name : '',
        payment.cheque.bankName || '',
        payment.cheque.dueDate || '',
        payment.direction === 'in' ? amount : '',
        payment.direction === 'out' ? amount : '',
        t(chequeStatusLabelKey(payment.cheque.status)),
        t(payment.direction === 'in' ? 'cheque.received' : 'cheque.issued'),
      ];
    }),
    totals: [
      t('common.totalLiveCheques'), '', '', '', inTotal, outTotal, '', '',
    ],
    summary: { inTotal, outTotal },
  };
}

export async function render(ctx) {
  const { store, route, container } = ctx;
  const division = route.division;
  const dataset = await store.loadDataset();
  const settings = await store.settings();
  const partyById = new Map(dataset.parties.map((party) => [party.id, party]));
  const asOf = today();

  const state = {
    direction: 'in',
    status: '',
    // The list is sorted and columned by due date, so the date filter
    // defaults to the same basis and says so (F-24); payment date stays
    // available as an explicit choice.
    dateBasis: 'dueDate',
    from: '',
    to: '',
  };

  const cheques = dataset.payments.filter((payment) => isChequePayment(payment)
    && (division === 'consolidated' || payment.division === division));

  const listNode = el('div', { class: 'stack' });
  const alerts = chequeAlerts(cheques, asOf);

  container.appendChild(pageHeader({
    title: t('cheque.title'),
    subtitle: division === 'consolidated' ? t('cheque.allDivisions') : t(`divisions.${division}`),
    actions: button({
      label: t('reports.excel'),
      tone: 'ghost',
      onClick: () => {
        const all = filtered();
        exportExcel({
          settings,
          fileName: reportFileName('cheques', today(), today(), 'xlsx'),
          title: t('cheque.title'),
          period: division === 'consolidated' ? t('cheque.allDivisions') : t(`divisions.${division}`),
          ...chequesExcelSheet(all, partyById),
        });
      },
    }),
  }));

  const alertRows = [];
  for (const row of alerts.received.overdue) alertRows.push({ ...row, labelKey: 'cheque.overdue', direction: 'in' });
  for (const row of alerts.received.dueSoon) alertRows.push({ ...row, labelKey: 'cheque.dueSoon', direction: 'in' });
  for (const row of alerts.issued.overdue) alertRows.push({ ...row, labelKey: 'cheque.overdue', direction: 'out' });
  for (const row of alerts.issued.dueSoon) alertRows.push({ ...row, labelKey: 'cheque.dueSoon', direction: 'out' });
  if (alertRows.length) {
    const box = el('div', { class: 'alert-list' });
    for (const row of alertRows) {
      const party = partyById.get(row.partyId);
      box.appendChild(el('div', { class: 'alert-row' },
        el('span', { class: `alert-row__dot alert-row__dot--${row.daysLeft < 0 ? 'negative' : 'warning'}` }),
        el('span', { class: 'alert-row__text' }, `${t(row.labelKey)} · ${party ? party.name : ''} · ${row.number}`),
        el('strong', {}, money(row.amount))));
    }
    container.appendChild(box);
  }

  const tabsNode = el('div');
  const filtersNode = el('div', { class: 'filters' });

  function renderTabs() {
    clear(tabsNode);
    // A bounced or cancelled cheque is not money he received or still owes to a
    // supplier: it stays listed (so it can be seen and traced) but it is not
    // counted in either tab — the same rule the Excel total below already used,
    // so the tab count and the exported total can never disagree.
    const counted = cheques.filter((payment) => !['bounced', 'cancelled'].includes(payment.cheque.status));
    const received = counted.filter((payment) => payment.direction === 'in');
    const issued = counted.filter((payment) => payment.direction === 'out');
    tabsNode.appendChild(tabs({
      items: [
        { value: 'in', label: t('cheque.received'), count: received.length },
        { value: 'out', label: t('cheque.issued'), count: issued.length },
      ],
      active: state.direction,
      onChange: (value) => {
        state.direction = value;
        renderTabs();
        renderRows();
      },
    }));
  }

  function filtered() {
    const basisDate = (payment) => (state.dateBasis === 'dueDate'
      ? String(payment.cheque.dueDate || '') : String(payment.date || ''));
    return cheques
      .filter((payment) => payment.direction === state.direction)
      .filter((payment) => (state.status ? (payment.cheque.status || 'pending') === state.status : true))
      .filter((payment) => (state.from ? basisDate(payment) >= state.from : true))
      .filter((payment) => (state.to ? basisDate(payment) <= state.to : true))
      .sort((a, b) => String(a.cheque.dueDate || '').localeCompare(String(b.cheque.dueDate || ''))
        || String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
        || String(a.id || '').localeCompare(String(b.id || '')));
  }

  function renderRows() {
    clear(listNode);
    const rows = filtered();
    if (!rows.length) {
      listNode.appendChild(emptyState({ title: t('cheque.empty'), hint: t('cheque.emptyHint') }));
      return;
    }
    listNode.appendChild(dataTable({
      columns: [
        { key: 'dueDate', label: t('cheque.dueDate') },
        { key: 'party', label: t('documents.party') },
        { key: 'number', label: t('cheque.number') },
        { key: 'bank', label: t('cheque.bank') },
        { key: 'status', label: t('cheque.statusLabel') },
        { key: 'amount', label: t('common.total'), align: 'end' },
        { key: 'actions', label: '' },
      ],
      rows,
      renderCell: (payment, column) => {
        const party = partyById.get(payment.partyId);
        if (column.key === 'dueDate') return fmtDate(payment.cheque.dueDate);
        if (column.key === 'party') {
          const suffix = division === 'consolidated' ? ` (${t(`divisions.${payment.division}`)})` : '';
          return `${party ? party.name : t('common.unknown')}${suffix}`;
        }
        if (column.key === 'number') return el('span', { class: 'mono' }, payment.cheque.number || '—');
        if (column.key === 'bank') return payment.cheque.bankName || '—';
        if (column.key === 'status') return chip(t(chequeStatusLabelKey(payment.cheque.status)), STATUS_TONE[payment.cheque.status || 'pending'] || 'neutral');
        if (column.key === 'amount') return money(payment.amount);
        if (column.key === 'actions') return actionButtons(ctx, payment);
        return '';
      },
    }));
  }

  filtersNode.appendChild(el('div', { class: 'filters__row' },
    el('label', { class: 'filters__field' },
      el('span', {}, t('cheque.dateBasis')),
      el('select', {
        class: 'input',
        onChange: (event) => {
          state.dateBasis = event.target.value;
          renderRows();
        },
      },
      el('option', { value: 'dueDate', selected: state.dateBasis === 'dueDate' }, t('cheque.filterByDueDate')),
      el('option', { value: 'paymentDate', selected: state.dateBasis === 'paymentDate' }, t('cheque.filterByPaymentDate')))),
    el('label', { class: 'filters__field' },
      el('span', {}, t('cheque.statusLabel')),
      el('select', {
        class: 'input',
        onChange: (event) => {
          state.status = event.target.value;
          renderRows();
        },
      },
      el('option', { value: '' }, t('cheque.filterAll')),
      ...['pending', 'cleared', 'bounced', 'cancelled'].map((status) => el('option', { value: status }, t(`cheque.status.${status}`))))),
    el('label', { class: 'filters__field' }, el('span', {}, t('common.from')), dateInput({
      value: state.from,
      allowClear: true,
      onChange: (value) => {
        state.from = value || '';
        renderRows();
      },
    })),
    el('label', { class: 'filters__field' }, el('span', {}, t('common.to')), dateInput({
      value: state.to,
      allowClear: true,
      onChange: (value) => {
        state.to = value || '';
        renderRows();
      },
    }))));

  container.appendChild(tabsNode);
  container.appendChild(filtersNode);
  container.appendChild(listNode);
  renderTabs();
  renderRows();
}

function actionButtons(ctx, payment) {
  const wrapper = el('div', { class: 'row-actions' });
  // Unknown legacy status reads pending for actions too: the first
  // action writes a known status, so it is never a silent trap.
  const status = chequeStatus(payment);
  if (status === 'pending') {
    wrapper.appendChild(button({
      label: t('cheque.clear'),
      size: 'sm',
      onClick: () => openClearSheet(ctx, payment),
    }));
    wrapper.appendChild(button({
      label: t('cheque.bounce'),
      size: 'sm',
      tone: 'ghost',
      onClick: () => confirmAction(ctx, payment, 'bounce', t('cheque.confirmBounce')),
    }));
    wrapper.appendChild(button({
      label: t('cheque.cancel'),
      size: 'sm',
      tone: 'ghost',
      onClick: () => confirmAction(ctx, payment, 'cancel', t('cheque.confirmCancel')),
    }));
    return wrapper;
  }
  if (status === 'cleared') {
    // the cheque was collected and the bank returned it: one action takes the money back out
    // of the treasury and puts the debt back on the party, in the same write
    wrapper.appendChild(button({
      label: t('cheque.bounce'),
      size: 'sm',
      tone: 'ghost',
      onClick: () => confirmAction(ctx, payment, 'bounce', t('cheque.confirmBounceCleared')),
    }));
    wrapper.appendChild(button({
      label: t('cheque.undo'),
      size: 'sm',
      tone: 'ghost',
      onClick: () => undoAction(ctx, payment),
    }));
    return wrapper;
  }
  if (status === 'cancelled') {
    wrapper.appendChild(button({
      label: t('cheque.undo'),
      size: 'sm',
      tone: 'ghost',
      onClick: () => undoAction(ctx, payment),
    }));
  }
  // a bounced cheque is final: no action, so the same paper cannot be collected twice
  return wrapper;
}

async function saveAction(ctx, payment, action, extra, summary) {
  const result = applyChequeAction(payment, { action, ...extra });
  if (!result.ok) {
    toast(t(result.error), { tone: 'error' });
    return false;
  }
  await ctx.store.update('payments', payment.id, result.patch, { summary, expectedRev: payment.rev });
  toast(t('cheque.saved'), { tone: 'success' });
  ctx.rerender();
  return true;
}

function openClearSheet(ctx, payment) {
  const body = el('div', { class: 'stack' });
  const draft = { date: today(), accountId: null, rev: payment.rev };
  let accountsReady = false;
  const accountNode = el('div', {}, el('p', { class: 'muted' }, t('common.loading')));
  body.appendChild(field({ label: t('cheque.clearAccount'), control: accountNode }));
  body.appendChild(field({
    label: t('common.date'),
    control: dateInput({ value: draft.date, onChange: (value) => { draft.date = value || ''; } }),
  }));
  const sheet = openSheet({
    title: t('cheque.clearTitle'),
    content: body,
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('cheque.clear'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          // The account is checked first: no treasury warning and no password
          // prompt for a clearing that cannot be saved anyway.
          if (!accountsReady) {
            sheet.showError(t('cheque.accountsLoading'));
            return;
          }
          if (!draft.accountId) {
            sheet.showError(t('validation.accountRequired'));
            return;
          }
          // CB-24: a cleared/partial date stays empty and refuses here —
          // it must never silently become today in the treasury.
          if (!draft.date) {
            sheet.showError(t('validation.dateRequired'));
            return;
          }
          // Clearing an issued cheque is the moment money actually leaves the account.
          if (payment.direction === 'out'
            && !(await confirmNegativeTreasury(ctx.store, [{ accountId: draft.accountId, amount: payment.amount }]))) return;
          if (!(await requirePasswordSheet())) return;
          const done = await saveAction(ctx, payment, 'clear', { date: draft.date, accountId: draft.accountId }, t('cheque.clearTitle'));
          if (done) sheet.close();
        },
      },
    ],
  });
  // The clear button stays disabled until the account list has actually loaded,
  // so it cannot be pressed into the half-built sheet.
  const clearButton = sheet.node.querySelector('.sheet__footer .button--primary');
  if (clearButton) clearButton.disabled = true;
  ctx.store.loadDataset().then((data) => {
    const accounts = data.accounts.filter((account) => account.active !== false
      && account.kind !== 'cash'
      && (account.division === 'shared' || account.division === payment.division));
    const picker = searchSelect({
      items: accounts.map((account) => ({ value: account.id, label: account.name, sub: t(`accounts.${account.kind}`) })),
      value: null,
      placeholder: t('cheque.clearAccount'),
      onSelect: (value) => {
        draft.accountId = value;
      },
    });
    accountNode.replaceChildren(picker.node);
    accountsReady = true;
    if (clearButton) clearButton.disabled = false;
  }).catch(() => {
    accountNode.replaceChildren(el('p', { class: 'inline-error' }, t('common.noData')));
  });
  return sheet;
}

async function confirmAction(ctx, payment, action, message) {
  // The day the bank actually returned (or the cheque was cancelled) is chosen
  // here, defaulting to today: recording it as today when it happened last week
  // would move the money in the wrong day's figures.
  const draft = { date: today(), rev: payment.rev };
  const confirmed = await confirmSheet({
    title: action === 'bounce' ? t('cheque.bounce') : t('cheque.cancel'),
    message,
    confirmLabel: action === 'bounce' ? t('cheque.bounce') : t('cheque.cancel'),
    requirePassword: true,
    tone: 'danger',
    extraContent: field({
      label: t(action === 'bounce' ? 'cheque.bounceDate' : 'cheque.cancelDate'),
      control: dateInput({ value: draft.date, onChange: (value) => { draft.date = value || ''; } }),
    }),
    validate: () => {
      if (!draft.date) {
        toast(t('validation.dateRequired'), { tone: 'error' });
        return false;
      }
      const clearedDate = payment.cheque && (payment.cheque.clearedDate || payment.cheque.statusDate);
      if (action === 'bounce' && payment.cheque && payment.cheque.status === 'cleared'
        && clearedDate && draft.date < clearedDate) {
        toast(t('cheque.bounceBeforeClearing', { date: fmtDate(clearedDate) }), { tone: 'error', duration: 6000 });
        return false;
      }
      return true;
    },
  });
  if (!confirmed) return;
  // Bouncing a cleared INCOMING cheque pulls the money back out of the
  // account it landed in: warn before that account goes negative.
  if (action === 'bounce' && payment.direction === 'in' && payment.cheque
    && payment.cheque.status === 'cleared' && payment.cheque.clearedAccountId
    && !(await confirmNegativeTreasury(ctx.store, [{
      accountId: payment.cheque.clearedAccountId, amount: payment.amount,
    }]))) return;
  await saveAction(ctx, payment, action, { date: draft.date }, `${t('cheque.title')}: ${action}`);
}

async function undoAction(ctx, payment) {
  const confirmed = await confirmSheet({
    title: t('cheque.undoTitle'),
    message: t('cheque.undoHint'),
    confirmLabel: t('cheque.undo'),
    requirePassword: true,
    tone: 'danger',
  });
  if (!confirmed) return;
  // Undoing a cleared INCOMING cheque takes the money back out of the
  // account it landed in (F-24): warn before it goes negative. Undoing a
  // cancelled cheque moves no treasury money and needs no warning.
  if (payment.direction === 'in' && payment.cheque
    && payment.cheque.status === 'cleared' && payment.cheque.clearedAccountId
    && !(await confirmNegativeTreasury(ctx.store, [{
      accountId: payment.cheque.clearedAccountId, amount: payment.amount,
    }]))) return;
  await saveAction(ctx, payment, 'undo', {}, t('cheque.undoTitle'));
}
