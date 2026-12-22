// Customers and suppliers: one set of components parameterised by role.

import { computePartyBalances, computeAging, computeDocumentTotals, planAllocationRepair, statementLineDetails } from '../../domain/ledger.js';
import { chequeCountsForParty, normaliseChequeMode } from '../../domain/cheques.js';
import { creditDaysFor, DEFAULT_CREDIT_DAYS } from '../../domain/credit.js';
import { can } from '../../auth/permissions.js';
import { normalizeArabic } from '../../domain/search.js';
import { t } from '../../i18n/ar.js';
import { money, qty, date as fmtDate, digits, today, balanceWords } from '../format.js';
import {
  el, frag, clear, pageHeader, card, button, iconButton, field, textInput, numberInput, textArea,
  emptyState, chip, dataTable, segmented, sectionTitle, printBlock, afterSave,
} from '../components.js';
import { openSheet, confirmSheet, closeTopSheet, requirePasswordSheet, EDIT_DELETE_PASSWORD } from '../sheet.js';
import { toast } from '../toast.js';
import { buildStatementPlan } from '../../docs/documents.js';
import { buildWorkbook, statementSheet } from '../../docs/xlsx.js';
import { openDocumentPreview } from '../../docs/preview.js';
import { statementFileName, reportFileName } from '../../docs/files.js';
import { exportExcel } from '../../docs/exports.js';

const TYPE_LABEL = {
  sale: 'documents.types.sale',
  purchase: 'documents.types.purchase',
  saleReturn: 'documents.types.saleReturn',
  purchaseReturn: 'documents.types.purchaseReturn',
  compensation: 'documents.types.compensation',
  purchaseCredit: 'documents.types.purchaseCredit',
};

export async function renderList(ctx, { role }) {
  const { store, route, container, navigate } = ctx;
  const division = route.division;
  const dataset = await store.loadDataset();
  const derived = await store.derived();
  const settings = await store.settings();
  const chequeOptions = { chequeBalanceAt: settings.private.chequeBalanceAt };
  const state = { search: '', page: 1, pageSize: 50 };

  const parties = dataset.parties
    .filter((party) => (division === 'consolidated' ? true : party.division === division))
    .filter((party) => (role === 'supplier' ? party.isSupplier : party.isCustomer));

  const listNode = el('div', { class: 'stack' });

  function rows() {
    const needle = normalizeArabic(state.search);
    return parties
      .filter((party) => {
        if (!needle) return true;
        return normalizeArabic(party.name).includes(needle) || String(party.phone || '').includes(state.search.trim());
      })
      .map((party) => {
        const balances = derived.partyBalances.get(party.id) || { customer: 0, supplier: 0, lastActivity: null };
        const balance = role === 'supplier' ? balances.supplier : balances.customer;
        const aging = computeAging({
          partyId: party.id,
          role,
          documents: dataset.documents,
          payments: dataset.payments,
          openingBalances: dataset.openingBalances,
          asOf: today(),
        }, chequeOptions);
        const overdue = aging.overdueTotal;
        return { ...party, balance, overdue, lastActivity: balances.lastActivity };
      })
      .sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance));
  }

  function renderRows() {
    clear(listNode);
    const all = rows();
    if (all.length === 0) {
      listNode.appendChild(emptyState({
        title: role === 'supplier' ? t('parties.emptySuppliers') : t('parties.emptyCustomers'),
        hint: t('parties.emptyHint'),
        actionLabel: role === 'supplier' ? t('parties.newSupplier') : t('parties.newCustomer'),
        onAction: () => openEditor(ctx, { role, division: division === 'consolidated' ? 'chicks' : division }),
      }));
      return;
    }
    const visible = all.slice(0, state.page * state.pageSize);
    listNode.appendChild(dataTable({
      columns: [
        { key: 'name', label: t('parties.name') },
        { key: 'phone', label: t('parties.phone') },
        { key: 'balance', label: t('parties.balance'), align: 'end' },
        { key: 'overdue', label: t('parties.overdue'), align: 'end' },
      ],
      rows: visible,
      onRowClick: (party) => navigate('parties', party.id),
      renderCell: (party, column) => {
        if (column.key === 'name') {
          const suffix = division === 'consolidated' ? ` (${t(`divisions.${party.division}`)})` : '';
          return `${party.name}${suffix}`;
        }
        if (column.key === 'phone') return party.phone ? digits(party.phone) : '—';
        if (column.key === 'balance') {
          const words = balanceWords(party.balance, role);
          return chip(`${t(words.key)} ${money(words.amount)}`, words.tone);
        }
        if (column.key === 'overdue') return party.overdue > 0 ? chip(money(party.overdue), 'negative') : '—';
        return '';
      },
    }));
    if (all.length > visible.length) {
      listNode.appendChild(button({
        label: t('common.loadMore'),
        tone: 'ghost',
        onClick: () => {
          state.page += 1;
          renderRows();
        },
      }));
    }
  }

  container.appendChild(pageHeader({
    title: role === 'supplier' ? t('nav.suppliers') : t('nav.customers'),
    subtitle: division === 'consolidated' ? t('common.allDivisions') : t(`divisions.${division}`),
    actions: frag(
      button({
        label: t('reports.excel'),
        tone: 'ghost',
        onClick: () => {
          const all = rows();
          exportExcel({
            settings,
            fileName: reportFileName(role === 'supplier' ? 'suppliers' : 'customers', today(), today(), 'xlsx'),
            title: role === 'supplier' ? t('nav.suppliers') : t('nav.customers'),
            period: division === 'consolidated' ? t('common.allDivisions') : t(`divisions.${division}`),
            columns: [
              { label: t('parties.name'), width: 30 },
              { label: t('parties.phone'), width: 16 },
              { label: t('items.division'), width: 14 },
              { label: t('parties.balance'), width: 16, type: 'money' },
              { label: t('parties.overdue'), width: 16, type: 'money' },
            ],
            rows: all.map((party) => [
              party.name,
              party.phone ? digits(party.phone) : '',
              t(`divisions.${party.division}`),
              party.balance,
              party.overdue > 0 ? party.overdue : 0,
            ]),
            totals: [
              t('common.total'), '', '',
              all.reduce((sum, party) => sum + (party.balance || 0), 0),
              all.reduce((sum, party) => sum + (party.overdue || 0), 0),
            ],
          });
        },
      }),
      button({
        label: role === 'supplier' ? t('parties.newSupplier') : t('parties.newCustomer'),
        onClick: () => openEditor(ctx, { role, division: division === 'consolidated' ? 'chicks' : division }),
      })),
  }));
  container.appendChild(el('div', { class: 'filters' },
    textInput({
      placeholder: t('parties.searchPlaceholder'),
      onInput: (value) => {
        state.search = value;
        state.page = 1;
        renderRows();
      },
    })));
  container.appendChild(listNode);
  renderRows();

  if (route.id === 'new') openEditor(ctx, { role, division: division === 'consolidated' ? 'chicks' : division });
}

export async function openEditor(ctx, { role, division, party }) {
  const { store } = ctx;
  const isEdit = Boolean(party);
  const draft = {
    division: party ? party.division : division,
    name: party ? party.name : '',
    phone: party ? party.phone || '' : '',
    address: party ? party.address || '' : '',
    notes: party ? party.notes || '' : '',
    creditLimit: party ? party.creditLimit : null,
    creditDays: party && party.creditDays ? party.creditDays : null,
    isCustomer: party ? party.isCustomer : role === 'customer',
    isSupplier: party ? party.isSupplier : role === 'supplier',
  };
  const body = el('div', { class: 'stack' });
  const divisionPicker = el('div', { class: 'segmented' });
  for (const id of ['chicks', 'feed', 'meds']) {
    divisionPicker.appendChild(el('button', {
      type: 'button',
      class: `segmented__item${draft.division === id ? ' segmented__item--active' : ''}`,
      disabled: isEdit,
      onClick: () => {
        if (isEdit) return;
        draft.division = id;
        renderDivision();
      },
    }, t(`divisions.${id}`)));
  }
  const renderDivision = () => {
    divisionPicker.querySelectorAll('button').forEach((node, index) => {
      node.classList.toggle('segmented__item--active', draft.division === ['chicks', 'feed', 'meds'][index]);
    });
  };

  body.appendChild(field({ label: t('parties.division'), control: divisionPicker, hint: t('parties.divisionHint') }));
  body.appendChild(field({
    label: t('parties.name'),
    control: textInput({ value: draft.name, onInput: (value) => { draft.name = value; } }),
  }));
  body.appendChild(el('div', { class: 'grid-2' },
    field({ label: t('parties.phone'), control: textInput({ value: draft.phone, dir: 'ltr', onInput: (value) => { draft.phone = value; } }) }),
    field({
      label: t('parties.creditLimit'),
      control: numberInput({ value: draft.creditLimit, scale: 2, onChange: (value) => { draft.creditLimit = value; } }),
      hint: t('parties.creditLimitHint'),
    })));
  const settings = await store.settings();
  const roleForDays = draft.isSupplier && !draft.isCustomer ? 'supplier' : 'customer';
  body.appendChild(field({
    label: t('credit.days'),
    control: numberInput({
      value: draft.creditDays,
      scale: 0,
      onChange: (value) => { draft.creditDays = value || null; },
    }),
    hint: t('credit.daysHint', { days: digits(creditDaysFor({ creditDays: null }, roleForDays, settings) || DEFAULT_CREDIT_DAYS[roleForDays]) }),
  }));
  body.appendChild(field({ label: t('parties.address'), control: textInput({ value: draft.address, onInput: (value) => { draft.address = value; } }) }));
  body.appendChild(el('div', { class: 'inline-checks' },
    el('label', { class: 'checkbox' },
      el('input', {
        type: 'checkbox',
        checked: draft.isCustomer,
        onChange: (event) => { draft.isCustomer = event.target.checked; },
      }),
      el('span', { class: 'checkbox__label' }, t('parties.isCustomer'))),
    el('label', { class: 'checkbox' },
      el('input', {
        type: 'checkbox',
        checked: draft.isSupplier,
        onChange: (event) => { draft.isSupplier = event.target.checked; },
      }),
      el('span', { class: 'checkbox__label' }, t('parties.isSupplier')))));
  body.appendChild(field({ label: t('common.notes'), control: textArea({ value: draft.notes, onInput: (value) => { draft.notes = value; } }) }));

  openSheet({
    title: isEdit ? t('parties.editTitle') : (role === 'supplier' ? t('parties.newSupplier') : t('parties.newCustomer')),
    content: body,
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('common.save'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          try {
            if (isEdit && !(await requirePasswordSheet())) return;
            if (isEdit) {
              await store.update('parties', party.id, draft);
              toast(t('parties.updated'), { tone: 'success' });
            } else {
              await store.create('parties', { ...draft, nameNormalized: normalizeArabic(draft.name), linkGroupId: null });
              toast(t(draft.isSupplier && !draft.isCustomer ? 'parties.createdSupplier' : 'parties.createdCustomer'), { tone: 'success' });
            }
            afterSave(ctx, draft.isSupplier && !draft.isCustomer ? 'suppliers' : 'customers');
          } catch (error) {
            const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
            body.insertBefore(el('p', { class: 'inline-error' }, message), body.firstChild);
          }
        },
      },
    ],
  });
}

/**
 * Shows the exact allocations that would put already-collected money onto the open invoices,
 * then writes them as ordinary allocations when he presses the button. It never runs by itself.
 */
function openDistribution(ctx, party, role, plan) {
  const body = el('div');
  body.appendChild(el('p', { class: 'muted' }, t('parties.distributeHint')));
  body.appendChild(el('p', { class: 'muted' }, t('parties.distributeBefore', {
    open: money(plan.openBefore), credit: money(plan.unallocatedBefore),
  })));
  body.appendChild(el('p', {}, t('parties.distributeAfter', {
    open: money(plan.openAfter), credit: money(plan.unallocatedAfter),
  })));
  for (const row of plan.rows) {
    body.appendChild(sectionTitle(`${row.number || t('parties.collection')} · ${fmtDate(row.date)} · ${money(row.applied)}`));
    for (const allocation of row.allocations) {
      body.appendChild(el('div', { class: 'alloc-row' },
        el('span', { class: 'alloc-row__label' }, `${allocation.number} · ${fmtDate(allocation.date)}`),
        el('span', { class: 'muted' }, money(allocation.amount))));
    }
  }
  openSheet({
    title: t('parties.distributeTitle'),
    content: body,
    size: 'tall',
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('parties.distributeApply'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          // Applying allocations edits existing vouchers: password first.
          if (!(await requirePasswordSheet())) return;
          let applied = 0;
          for (const row of plan.rows) {
            const allocations = [...row.existing, ...row.allocations.map((allocation) => ({
              documentId: allocation.documentId, amount: allocation.amount,
            }))];
            await ctx.store.update('payments', row.paymentId, { allocations }, { summary: t('parties.distributeSummary') });
            applied += row.applied;
          }
          closeTopSheet();
          toast(t('parties.distributed', { amount: money(applied), count: digits(plan.invoiceCount) }), { tone: 'success' });
          ctx.rerender();
        },
      },
    ],
  });
}

export async function renderDetail(ctx, roleOverride) {
  const { store, route, container, navigate } = ctx;
  const party = await store.get('parties', route.id);
  if (!party) {
    container.appendChild(emptyState({ title: t('common.notFound'), hint: t('parties.notFoundHint') }));
    return;
  }
  const dataset = await store.loadDataset();
  const derived = await store.derived();
  const settings = await store.settings();
  const chequeOptions = { chequeBalanceAt: settings.private.chequeBalanceAt };
  const balances = derived.partyBalances.get(party.id) || { customer: 0, supplier: 0, lastActivity: null };
  const role = roleOverride || (party.isSupplier && !party.isCustomer ? 'supplier' : 'customer');
  const balance = role === 'supplier' ? balances.supplier : balances.customer;
  const words = balanceWords(balance, role);
  const aging = computeAging({
    partyId: party.id,
    role,
    documents: dataset.documents,
    payments: dataset.payments,
    openingBalances: dataset.openingBalances,
    asOf: today(),
  }, chequeOptions);
  const roleTypes = role === 'supplier'
    ? ['purchase', 'purchaseReturn', 'purchaseCredit']
    : ['sale', 'saleReturn', 'compensation'];
  const documents = dataset.documents
    .filter((document) => document.partyId === party.id && roleTypes.includes(document.type))
    .sort((a, b) => (a.date < b.date ? 1 : -1));
  const payments = dataset.payments
    .filter((payment) => payment.partyId === party.id && payment.role === role)
    .sort((a, b) => (a.date < b.date ? 1 : -1));

  const repair = planAllocationRepair({
    partyId: party.id,
    role,
    documents: dataset.documents,
    payments: dataset.payments,
    openingBalances: dataset.openingBalances,
    asOf: today(),
  }, chequeOptions);

  container.appendChild(pageHeader({
    title: party.name,
    subtitle: `${t(`divisions.${party.division}`)}${party.phone ? ` · ${digits(party.phone)}` : ''}`,
    actions: frag(
      button({ label: t('common.edit'), tone: 'ghost', onClick: () => openEditor(ctx, { role, division: party.division, party }) }),
      button({ label: t('parties.openingBalance'), tone: 'ghost', onClick: () => openOpeningBalance(ctx, party, role) }),
      ...(party.isCustomer && party.isSupplier
        ? [
          button({ label: t('parties.statementCustomer'), tone: 'ghost', onClick: () => openStatement(ctx, party, 'customer', dataset.documents.filter((d) => d.partyId === party.id), dataset.payments.filter((p) => p.partyId === party.id), dataset) }),
          button({ label: t('parties.statementSupplier'), tone: 'ghost', onClick: () => openStatement(ctx, party, 'supplier', dataset.documents.filter((d) => d.partyId === party.id), dataset.payments.filter((p) => p.partyId === party.id), dataset) }),
        ]
        : [button({ label: t('parties.statement'), tone: 'ghost', onClick: () => openStatement(ctx, party, role, documents, payments, dataset) })]),
      ...(repair.rows.length ? [button({ label: t('parties.distribute'), tone: 'ghost', onClick: () => openDistribution(ctx, party, role, repair) })] : []),
      button({
        label: t('common.delete'),
        tone: 'danger',
        onClick: async () => {
          const hasMovements = dataset.documents.some((document) => document.partyId === party.id)
            || dataset.payments.some((payment) => payment.partyId === party.id);
          if (hasMovements) {
            await confirmSheet({
              title: t('parties.deleteTitle'),
              message: t('validation.deleteHasMovements'),
              confirmLabel: t('common.confirm'),
              tone: 'danger',
            });
            return;
          }
          const confirmed = await confirmSheet({
            title: t('parties.deleteTitle'),
            message: t('parties.deleteMessage', { name: party.name }),
            confirmLabel: t('common.delete'),
            requirePassword: true,
            tone: 'danger',
          });
          if (!confirmed) return;
          try {
            await store.remove('parties', party.id, { confirmText: EDIT_DELETE_PASSWORD });
          } catch (error) {
            toast(t(error && error.code ? error.code : 'common.error'), { tone: 'danger' });
            return;
          }
          toast(t('parties.deleted'), { tone: 'success' });
          navigate(role === 'supplier' ? 'suppliers' : 'customers');
        },
      })),
  }));

  if (party.isCustomer && party.isSupplier) {
    container.appendChild(segmented({
      options: [
        { value: 'customer', label: t('parties.statementCustomer') },
        { value: 'supplier', label: t('parties.statementSupplier') },
      ],
      value: role,
      onChange: (value) => { clear(container); renderDetail(ctx, value); },
    }));
  }
  container.appendChild(el('div', { class: 'kpi-grid' },
    el('div', { class: `kpi kpi--${words.tone}` },
      el('span', { class: 'kpi__label' }, t('parties.balance')),
      el('strong', { class: 'kpi__value' }, money(words.amount)),
      el('span', { class: 'kpi__hint' }, t(words.key))),
    el('div', { class: 'kpi' },
      el('span', { class: 'kpi__label' }, t('parties.overdue')),
      el('strong', { class: 'kpi__value' }, money(aging.overdueTotal)),
      el('span', { class: 'kpi__hint' }, t('parties.agingHint'))),
    el('div', { class: 'kpi' },
      el('span', { class: 'kpi__label' }, t('parties.creditLimit')),
      el('strong', { class: 'kpi__value' }, party.creditLimit ? money(party.creditLimit) : '—'),
      el('span', { class: 'kpi__hint' }, party.creditLimit && balance > party.creditLimit ? t('parties.overLimit') : '')),
    el('div', { class: 'kpi' },
      el('span', { class: 'kpi__label' }, t('parties.lastActivity')),
      el('strong', { class: 'kpi__value kpi__value--date' }, balances.lastActivity ? fmtDate(balances.lastActivity) : '—'),
      el('span', { class: 'kpi__hint' }, balances.lastActivity ? '' : t('parties.noActivity')))));

  container.appendChild(card({
    title: t('parties.aging'),
    children: el('div', { class: 'aging-grid' },
      agingCell(t('reports.aging.notDue'), aging.buckets.notDue),
      agingCell(t('reports.aging.d1_7'), aging.buckets.d1_7),
      agingCell(t('reports.aging.d8_30'), aging.buckets.d8_30),
      agingCell(t('reports.aging.d31_60'), aging.buckets.d31_60),
      agingCell(t('reports.aging.d61plus'), aging.buckets.d61plus)),
  }));

  container.appendChild(card({
    title: t('parties.documents'),
    actions: button({
      label: t('documents.new'),
      tone: 'ghost',
      onClick: () => navigate(role === 'supplier' ? 'purchases' : 'sales', 'new'),
    }),
    children: dataTable({
      columns: [
        { key: 'number', label: t('documents.number') },
        { key: 'date', label: t('common.date') },
        { key: 'type', label: t('documents.type') },
        { key: 'total', label: t('common.total'), align: 'end' },
      ],
      rows: documents,
      onRowClick: (document) => navigate('documents', document.id),
      renderCell: (document, column) => {
        if (column.key === 'date') return fmtDate(document.date);
        if (column.key === 'type') return t(TYPE_LABEL[document.type] || document.type);
        if (column.key === 'total') return money(computeDocumentTotals(document).total);
        return el('span', { class: 'mono' }, document.number);
      },
    }),
  }));

  container.appendChild(card({
    title: t('parties.payments'),
    children: dataTable({
      columns: [
        { key: 'date', label: t('common.date') },
        { key: 'direction', label: t('payments.direction') },
        { key: 'amount', label: t('common.total'), align: 'end' },
        { key: 'note', label: t('common.notes') },
      ],
      rows: payments,
      renderCell: (payment, column) => {
        if (column.key === 'date') return fmtDate(payment.date);
        if (column.key === 'direction') return payment.direction === 'in' ? t('payments.in') : t('payments.out');
        if (column.key === 'amount') return money(payment.amount);
        return payment.note || '—';
      },
    }),
  }));
}

function agingCell(label, value) {
  return el('div', { class: 'aging-cell' },
    el('span', { class: 'aging-cell__label' }, label),
    el('strong', { class: `aging-cell__value${value > 0 ? ' aging-cell__value--due' : ''}` }, money(value)));
}

async function openOpeningBalance(ctx, party, role) {
  const { store } = ctx;
  const existing = (await store.list('openingBalances')).find((row) => row.partyId === party.id && row.role === role);
  const body = el('div', { class: 'stack' });
  let amount = existing ? existing.amount : 0;
  body.appendChild(el('p', { class: 'muted' }, role === 'supplier' ? t('parties.openingSupplierHint') : t('parties.openingCustomerHint')));
  body.appendChild(field({
    label: t('parties.openingAmount'),
    control: numberInput({
      value: amount,
      scale: 2,
      onChange: (value) => { amount = value || 0; },
    }),
  }));
  openSheet({
    title: t('parties.openingBalance'),
    content: body,
    actions: [
      { label: t('common.cancel'), onClick: () => {} },
      {
        label: t('common.save'),
        primary: true,
        closeOnClick: false,
        onClick: async () => {
          if (existing && !(await requirePasswordSheet())) return;
          if (existing) await store.update('openingBalances', existing.id, { amount });
          else await store.create('openingBalances', { partyId: party.id, role, amount, division: party.division });
          toast(t('common.saved'), { tone: 'success' });
          closeTopSheet();
          ctx.rerender();
        },
      },
    ],
  });
}

/** Every movement on the party's account in date order, with a running balance. */
export function statementMovements({ party, role, documents, payments, dataset, chequeBalanceAt }) {
  const mode = normaliseChequeMode(chequeBalanceAt);
  const rows = [];
  const openingRow = (dataset.openingBalances || []).find((row) => row.partyId === party.id && row.role === role);
  const opening = openingRow ? openingRow.amount : 0;
  if (openingRow) {
    // a supplier's positive opening balance is money we owe them, so it sits on the credit side
    const openingCredit = role === 'supplier' ? opening > 0 : opening < 0;
    rows.push({
      date: openingRow.date || '', label: t('parties.openingBalance'), reference: '—',
      debit: openingCredit ? 0 : Math.abs(opening), credit: openingCredit ? Math.abs(opening) : 0, balance: opening,
    });
  }
  const entries = [];
  const itemById = new Map(((dataset && dataset.items) || []).map((item) => [item.id, item]));
  let seq = 0;
  const wantedTypes = role === 'supplier'
    ? ['purchase', 'purchaseReturn', 'purchaseCredit']
    : ['sale', 'saleReturn', 'compensation'];
  for (const document of documents) {
    if (!wantedTypes.includes(document.type)) continue;
    const totals = computeDocumentTotals(document);
    const isDebit = role === 'supplier'
      ? ['purchaseReturn', 'purchaseCredit'].includes(document.type)
      : document.type === 'sale';
    entries.push({
      date: document.date,
      createdAt: String(document.createdAt || ''),
      seq: seq++,
      label: t(TYPE_LABEL[document.type] || document.type),
      reference: document.number || '',
      debit: isDebit ? totals.total : 0,
      credit: isDebit ? 0 : totals.total,
      kind: document.type,
      // 3.3.16: the invoice's items detailed under it, display only — the
      // totals and running balance below never read these lines.
      details: statementLineDetails(document, totals, itemById),
    });
    // Money handed over with the invoice itself is a movement like any other. Without this
    // row the statement's closing balance drifts from the party balance by exactly the amount
    // paid at invoice time.
    const paidNow = ['compensation', 'purchaseCredit'].includes(document.type) ? 0 : Math.trunc(document.paidNow || 0);
    if (paidNow) {
      const isInvoice = document.type === 'sale' || document.type === 'purchase';
      entries.push({
        date: document.date,
        createdAt: String(document.createdAt || ''),
        seq: seq++,
        label: t(isInvoice ? 'parties.paidWithInvoice' : 'parties.refundedWithDocument'),
        reference: document.number || '',
        debit: isDebit ? 0 : paidNow,
        credit: isDebit ? paidNow : 0,
        kind: 'paidNow',
      });
    }
  }
  for (const payment of payments) {
    if (payment.role && payment.role !== role) continue;
    const amount = Math.trunc(payment.amount || 0);
    const discount = Math.trunc(payment.discount || 0);
    const counted = chequeCountsForParty(payment, mode);
    const isCreditRow = payment.direction === 'in';
    // The discount rides on the side that reduces the balance, exactly as the party balance
    // counts it; a cheque that does not count yet moves nothing and is shown for the record.
    const reduces = role === 'customer' ? isCreditRow : !isCreditRow;
    const moved = counted ? (reduces ? amount + discount : amount) : 0;
    entries.push({
      date: payment.date,
      createdAt: String(payment.createdAt || ''),
      seq: seq++,
      label: t(counted
        ? (payment.direction === 'in' ? 'parties.collection' : 'parties.supplierPayment')
        : 'parties.unclearedChequeRow'),
      reference: payment.number || '',
      debit: isCreditRow ? 0 : moved,
      credit: isCreditRow ? moved : 0,
      kind: counted ? 'payment' : 'unclearedCheque',
    });
  }
  entries.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
    return a.seq - b.seq;
  });
  let running = opening;
  for (const entry of entries) {
    // the running balance reads from the party's side: positive means they owe us (customer)
    // or we owe them (supplier), which is how the party balance is quoted everywhere else
    running += role === 'supplier' ? entry.credit - entry.debit : entry.debit - entry.credit;
    rows.push({ ...entry, balance: running });
  }
  // One totals definition everywhere (screen preview, print, Excel): the sum of
  // the debit/credit columns exactly as displayed, opening row included, so
  // closing = opening-side totals difference with no hidden exclusion.
  const totals = {
    debit: rows.reduce((sum, row) => sum + (row.debit || 0), 0),
    credit: rows.reduce((sum, row) => sum + (row.credit || 0), 0),
  };
  return { rows, opening, closing: running, totals };
}

/** The statement as a document: preview it, print it, share it, or take it to Excel. */
export async function openStatement(ctx, party, role, documents, payments, dataset) {
  const settings = await ctx.store.settings();
  const { rows, opening, closing, totals } = statementMovements({ party, role, documents, payments, dataset, chequeBalanceAt: settings.private.chequeBalanceAt });
  const dated = rows.filter((row) => row.date);
  const period = dated.length
    ? t('parties.statementPeriod', { from: fmtDate(dated[0].date), to: fmtDate(dated[dated.length - 1].date) })
    : t('parties.noMovements');
  const ageing = computeAging({
    partyId: party.id,
    role,
    documents: dataset.documents,
    payments: dataset.payments,
    openingBalances: dataset.openingBalances,
    asOf: today(),
  }, { chequeBalanceAt: settings.private.chequeBalanceAt });
  const pendingCheques = (dataset.payments || [])
    .filter((payment) => payment.partyId === party.id && payment.method === 'cheque' && payment.cheque
      && (payment.cheque.status === 'pending' || payment.cheque.status === undefined))
    .map((payment) => ({
      number: payment.cheque.number,
      bank: payment.cheque.bankName,
      dueDate: payment.cheque.dueDate,
      amount: payment.amount,
    }));
  const plan = buildStatementPlan({
    party,
    movements: rows,
    settings,
    period,
    opening,
    closing,
    totals,
    overdue: { amount: ageing.overdueTotal || 0, maxDays: ageing.maxDaysOverdue || 0 },
    pendingCheques,
    scope: `${t(`divisions.${party.division}`)} · ${role === 'supplier' ? t('parties.supplier') : t('parties.customer')}`,
    // the printed sheet names the party by the side this statement is for
    role: role === 'supplier' ? 'supplier' : 'customer',
  });
  const name = party.name || '';
  return openDocumentPreview({
    plan,
    fileName: statementFileName(party.id, dated.length ? dated[0].date : today(), dated.length ? dated[dated.length - 1].date : today(), 'pdf'),
    xlsxName: statementFileName(party.id, dated.length ? dated[0].date : today(), dated.length ? dated[dated.length - 1].date : today(), 'xlsx'),
    title: `${t('parties.statement')} · ${name}`,
    pdfOptions: { title: `${t('parties.statement')} ${name}`, author: settings.public.businessName || 'Nomo' },
    partyPhone: party.phone || '',
    shareText: `${t('parties.statement')} · ${name}`,
    xlsx: () => {
      const sheet = statementSheet({ party, movements: rows, opening, closing, totals });
      sheet.titleBlock = {
        company: settings.public.businessName || t('app.printBrand'),
        title: `${t('parties.statement')} · ${name}`,
        period,
        generated: fmtDate(today()),
      };
      return buildWorkbook({ sheets: [sheet], title: `${t('parties.statement')} ${name}` });
    },
  });
}
