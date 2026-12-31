// Customers and suppliers: one set of components parameterised by role.

import { computeAging, computeDocumentTotals, planAllocationRepair, statementLineDetails, purchaseCreditApplied, partyHasMovements, partyDivisionListRows, paymentKind, paymentPartyMovements } from '../../domain/ledger.js';
import { chequeCountsForParty, normaliseChequeMode, chequeStatusLabelKey } from '../../domain/cheques.js';
import { creditDaysFor, DEFAULT_CREDIT_DAYS } from '../../domain/credit.js';
import { can } from '../../auth/permissions.js';
import { normalizeArabic } from '../../domain/search.js';
import { t, hasKey } from '../../i18n/ar.js';
import { money, qty, date as fmtDate, digits, today, balanceWords } from '../format.js';
import {
  el, frag, clear, pageHeader, card, button, iconButton, field, textInput, numberInput, textArea,
  emptyState, chip, dataTable, segmented, sectionTitle, printBlock, afterSave, consumeNewRoute, dateInput,
} from '../components.js';
import { openSheet, confirmSheet, requirePasswordSheet, EDIT_DELETE_PASSWORD } from '../sheet.js';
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

/**
 * Rows behind the list AND its Excel export — one reading for both.
 * Balance/overdue are the DOCUMENT-division slice (partyDivisionListRows);
 * scopeDivision names the division the figure belongs to, while the
 * party's own registered division stays on the row for the name suffix.
 */
export function partyListRows({ dataset, derived, division, role, chequeOptions, asOf }) {
  return partyDivisionListRows({
    parties: dataset.parties,
    documents: dataset.documents,
    payments: dataset.payments,
    openingBalances: dataset.openingBalances,
    items: dataset.items,
    division,
    role,
    asOf: asOf || today(),
    partyBalances: derived.partyBalances,
  }, chequeOptions || {}).map(({ party, division: rowDivision, balance, overdue, lastActivity }) => ({
    ...party, balance, overdue, lastActivity, scopeDivision: rowDivision,
  }));
}

export async function renderList(ctx, { role }) {
  const { store, route, container, navigate } = ctx;
  const division = route.division;
  const dataset = await store.loadDataset();
  const derived = await store.derived();
  const settings = await store.settings();
  const chequeOptions = { chequeBalanceAt: settings.private.chequeBalanceAt };
  const state = { search: '', page: 1, pageSize: 50 };

  // Balance and overdue by DOCUMENT division, the aging/dashboard slice:
  // a party that now sits in another division but owes on this division's
  // invoices is listed here with this division's balance, and the Excel
  // export below reads these same rows.
  const listRows = partyListRows({ dataset, derived, division, role, chequeOptions });

  const listNode = el('div', { class: 'stack' });

  function rows() {
    const needle = normalizeArabic(state.search);
    if (!needle) return listRows;
    return listRows.filter((party) => normalizeArabic(party.name).includes(needle)
      || String(party.phone || '').includes(state.search.trim()));
  }

  function renderRows() {
    clear(listNode);
    const all = rows();
    if (all.length === 0) {
      // A search that matched nothing is not an empty book: «لا يوجد عملاء
      // بعد» over existing customers (with an add-first hint) misleads.
      // The empty-book state is only for no search at all (3.3.28).
      if (state.search.trim() !== '') {
        listNode.appendChild(emptyState({
          title: t('common.noResults'),
          hint: t('common.noResultsHint'),
        }));
        return;
      }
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
          const suffix = division === 'consolidated' || party.division !== division
            ? ` (${t(`divisions.${party.division}`)})` : '';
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
              t(`divisions.${party.scopeDivision}`),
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

  if (route.id === 'new') { consumeNewRoute(ctx); openEditor(ctx, { role, division: division === 'consolidated' ? 'chicks' : division }); }
}

export async function openEditor(ctx, { role, division, party }) {
  const { store } = ctx;
  const isEdit = Boolean(party);
  const draft = {
    ...(party ? { rev: party.rev } : {}),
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
  // An idle party (no document, voucher or opening balance) may move to
  // another division from here; a party with movements stays locked to its
  // division, exactly as the store refuses the change on save. The check is
  // read when the editor opens — if a movement lands meanwhile, the store
  // guard still refuses with the same Arabic message in the sheet.
  let divisionLocked = false;
  if (party) {
    const [documents, payments, openingBalances] = await Promise.all([
      store.list('documents'), store.list('payments'), store.list('openingBalances'),
    ]);
    divisionLocked = partyHasMovements(party.id, { documents, payments, openingBalances });
  }
  const body = el('div', { class: 'stack' });
  const divisionPicker = el('div', { class: 'segmented' });
  for (const id of ['chicks', 'feed', 'meds']) {
    divisionPicker.appendChild(el('button', {
      type: 'button',
      class: `segmented__item${draft.division === id ? ' segmented__item--active' : ''}`,
      disabled: divisionLocked,
      onClick: () => {
        if (divisionLocked) return;
        const changed = draft.division !== id;
        draft.division = id;
        // Hand-built segmented strip: bubble a change so a division-only
        // edit marks the draft instead of closing silently (3.3.27).
        if (changed) divisionPicker.dispatchEvent(new Event('change', { bubbles: true }));
        renderDivision();
      },
    }, t(`divisions.${id}`)));
  }
  const renderDivision = () => {
    divisionPicker.querySelectorAll('button').forEach((node, index) => {
      node.classList.toggle('segmented__item--active', draft.division === ['chicks', 'feed', 'meds'][index]);
    });
  };

  body.appendChild(field({
    label: t('parties.division'),
    control: divisionPicker,
    hint: !isEdit
      ? t('parties.divisionHint')
      : divisionLocked
        ? t('validation.partyDivisionHasMovements')
        : t('parties.divisionHintIdle'),
  }));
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

  const sheet = openSheet({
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
              await store.update('parties', party.id, { ...draft, nameNormalized: normalizeArabic(draft.name) });
              toast(t('parties.updated'), { tone: 'success' });
            } else {
              await store.create('parties', { ...draft, nameNormalized: normalizeArabic(draft.name), linkGroupId: null });
              toast(t(draft.isSupplier && !draft.isCustomer ? 'parties.createdSupplier' : 'parties.createdCustomer'), { tone: 'success' });
            }
            afterSave(ctx, draft.isSupplier && !draft.isCustomer ? 'suppliers' : 'customers', sheet);
          } catch (error) {
            const message = error && error.code ? t(error.code) : String(error && error.message ? error.message : error);
            sheet.showError(message);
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
  const sheet = openSheet({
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
          // One atomic, staleness-checked commit: if the book moved since
          // the preview, nothing is written and the error shows here, at
          // the apply button.
          const applied = await ctx.store.applyPartyAllocation({
            partyId: party.id,
            role,
            plan,
            asOf: plan.asOf || today(),
            chequeBalanceAt: plan.chequeBalanceAt,
            summary: t('parties.distributeSummary'),
          });
          sheet.close();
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
  // A side exists on this page when the role flag is set OR anything is
  // booked on it — documents, payments, or an opening balance alone. A
  // removed role kept only by its opening balance used to get no tab, no
  // statement and no opening-balance editor here, so that balance was
  // unreachable from the party's own page (3.3.27).
  const hasSupplierMovements = dataset.documents.some((doc) => doc.partyId === party.id
      && ['purchase', 'purchaseReturn', 'purchaseCredit'].includes(doc.type))
    || dataset.payments.some((pay) => pay.partyId === party.id && pay.role === 'supplier')
    || dataset.openingBalances.some((row) => row.partyId === party.id && row.role === 'supplier');
  const hasCustomerMovements = dataset.documents.some((doc) => doc.partyId === party.id
      && ['sale', 'saleReturn', 'compensation'].includes(doc.type))
    || dataset.payments.some((pay) => pay.partyId === party.id && pay.role === 'customer')
    || dataset.openingBalances.some((row) => row.partyId === party.id && row.role === 'customer');
  const role = roleOverride
    || ((party.isSupplier || hasSupplierMovements) && !party.isCustomer && !hasCustomerMovements
      ? 'supplier' : 'customer');
  const balance = role === 'supplier' ? balances.supplier : balances.customer;
  const words = balanceWords(balance, role);
  const aging = computeAging({
    partyId: party.id,
    role,
    documents: dataset.documents,
    payments: dataset.payments,
    openingBalances: dataset.openingBalances,
          items: dataset.items,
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
    items: dataset.items,
    asOf: today(),
  }, chequeOptions);
  repair.asOf = today();
  repair.chequeBalanceAt = chequeOptions.chequeBalanceAt;

  container.appendChild(pageHeader({
    title: party.name,
    subtitle: `${t(`divisions.${party.division}`)}${party.phone ? ` · ${digits(party.phone)}` : ''}`,
    actions: frag(
      button({ label: t('common.edit'), tone: 'ghost', onClick: () => openEditor(ctx, { role, division: party.division, party }) }),
      button({ label: t('parties.openingBalance'), tone: 'ghost', onClick: () => openOpeningBalance(ctx, party, role) }),
      ...((party.isCustomer || hasCustomerMovements) && (party.isSupplier || hasSupplierMovements)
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
            || dataset.payments.some((payment) => payment.partyId === party.id)
            || dataset.openingBalances.some((row) => row.partyId === party.id);
          if (hasMovements) {
            await confirmSheet({
              title: t('parties.deleteTitle'),
              message: t('validation.deleteHasMovements', { linked: '' }),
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
            await store.remove('parties', party.id, { confirmText: EDIT_DELETE_PASSWORD, expectedRev: party.rev });
          } catch (error) {
            toast(t(error && error.code && hasKey(error.code) ? error.code : 'common.error'), { tone: 'danger' });
            return;
          }
          toast(t('parties.deleted'), { tone: 'success' });
          navigate(role === 'supplier' ? 'suppliers' : 'customers');
        },
      })),
  }));

  if ((party.isCustomer || hasCustomerMovements) && (party.isSupplier || hasSupplierMovements)) {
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
      el('span', { class: 'kpi__hint' }, aging.creditRemaining > 0 ? t('parties.unallocatedCreditHint', { amount: money(aging.creditRemaining) }) : t('parties.agingHint'))),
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
  // H6: the opening balance carries its own date — without it the aging,
  // statement and summary each guessed a different day for it.
  let openingDate = existing ? (existing.date || '') : today();
  body.appendChild(el('p', { class: 'muted' }, role === 'supplier' ? t('parties.openingSupplierHint') : t('parties.openingCustomerHint')));
  body.appendChild(field({
    label: t('round61.openingDate'),
    control: dateInput({
      value: openingDate,
      allowClear: true,
      onChange: (value) => { openingDate = value || ''; },
    }),
  }));
  body.appendChild(field({
    label: t('parties.openingAmount'),
    control: numberInput({
      value: amount,
      scale: 2,
      onChange: (value) => { amount = value || 0; },
    }),
  }));
  const sheet = openSheet({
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
          if (existing) await store.update('openingBalances', existing.id, { amount, date: openingDate || null, rev: existing.rev });
          else await store.create('openingBalances', { partyId: party.id, role, amount, division: party.division, date: openingDate || null });
          toast(t('common.saved'), { tone: 'success' });
          sheet.close();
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
  // Every live opening row counts (a merge/restore can leave two), exactly
  // as the party balance sums them — the first row alone hid the rest.
  // Each row enters the chronology at its OWN date: an undated opening is
  // brought forward before every movement, a dated one counts from its
  // date only (openingCountsAt, CB-15) — aggregating them into one row
  // pinned at the top put a May-10 opening ahead of a May-1 invoice on
  // screen, PDF and Excel alike.
  const openingRows = (dataset.openingBalances || [])
    .filter((row) => !row.deletedAt && row.partyId === party.id && row.role === role);
  const opening = openingRows.reduce((sum, row) => sum + Math.trunc(row.amount || 0), 0);
  const entries = [];
  const itemById = new Map(((dataset && dataset.items) || []).map((item) => [item.id, item]));
  let seq = 0;
  for (const openingRow of openingRows) {
    const amount = Math.trunc(openingRow.amount || 0);
    if (amount === 0 && openingRows.length > 1) continue;
    // a supplier's positive opening balance is money we owe them, so it sits on the credit side
    const openingCredit = role === 'supplier' ? amount > 0 : amount < 0;
    entries.push({
      date: openingRow.date || '', createdAt: String(openingRow.createdAt || ''), seq: seq++,
      label: t('parties.openingBalance'), reference: '—',
      debit: openingCredit ? 0 : Math.abs(amount), credit: openingCredit ? Math.abs(amount) : 0,
      kind: 'opening',
    });
  }
  const wantedTypes = role === 'supplier'
    ? ['purchase', 'purchaseReturn', 'purchaseCredit']
    : ['sale', 'saleReturn', 'compensation'];
  const creditApplied = role === 'supplier'
    ? purchaseCreditApplied({ documents: (dataset && dataset.documents) || documents, items: dataset && dataset.items })
    : null;
  for (const document of documents) {
    if (!wantedTypes.includes(document.type)) continue;
    const totals = computeDocumentTotals(document);
    // A discount notice debits what APPLIED, not the written legacy excess.
    const amount = document.type === 'purchaseCredit'
      ? (creditApplied.get(document.id) || { total: 0 }).total
      : totals.total;
    const isDebit = role === 'supplier'
      ? ['purchaseReturn', 'purchaseCredit'].includes(document.type)
      : document.type === 'sale';
    entries.push({
      date: document.date,
      createdAt: String(document.createdAt || ''),
      seq: seq++,
      label: t(TYPE_LABEL[document.type] || document.type),
      reference: document.number || '',
      debit: isDebit ? amount : 0,
      credit: isDebit ? 0 : amount,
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
    if (payment.role !== role) continue;
    const amount = Math.trunc(payment.amount || 0);
    const discount = Math.trunc(payment.discount || 0);
    const isCreditRow = payment.direction === 'in';
    const reduces = role === 'customer' ? isCreditRow : !isCreditRow;
    const baseMoved = reduces ? amount + discount : amount;
    const movements = paymentPartyMovements(payment, mode);
    const labelFor = (kind) => {
      if (payment.cheque && chequeStatusLabelKey(payment.cheque.status) === 'cheque.status.unknown') return t('parties.unknownChequeRow');
      if (kind === 'reversal') return t('parties.bouncedChequeRow');
      if (kind === 'record') return t(payment.cheque && payment.cheque.status === 'bounced' ? 'parties.bouncedChequeRow'
        : payment.cheque && payment.cheque.status === 'cancelled' ? 'parties.cancelledChequeRow'
          : 'parties.unclearedChequeRow');
      return t({
        customerIn: 'parties.collection', supplierOut: 'parties.supplierPayment',
        customerOut: 'payments.kindCustomerOut', supplierIn: 'payments.kindSupplierIn',
      }[paymentKind(payment)] || 'parties.collection');
    };
    if (!movements.length || (movements.length === 2 && movements[0].date === movements[1].date)) {
      entries.push({
        date: payment.date, createdAt: String(payment.createdAt || ''), seq: seq++,
        label: labelFor('record'), reference: payment.number || '',
        debit: 0, credit: 0, kind: 'unclearedCheque', chequeAmount: amount,
      });
      continue;
    }
    for (const movement of movements) {
      const moved = baseMoved * movement.sign;
      entries.push({
        date: movement.date || payment.date, createdAt: String(payment.createdAt || ''), seq: seq++,
        label: labelFor(movement.kind), reference: payment.number || '',
        debit: isCreditRow ? (moved < 0 ? -moved : 0) : (moved > 0 ? moved : 0),
        credit: isCreditRow ? (moved > 0 ? moved : 0) : (moved < 0 ? -moved : 0),
        kind: movement.kind === 'reversal' ? 'chequeReversal' : 'payment', chequeAmount: 0,
      });
    }
  }
  entries.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    // a dated opening counts from the start of its date, ahead of that
    // day's movements (an undated one already sorts first on '')
    if ((a.kind === 'opening') !== (b.kind === 'opening')) return a.kind === 'opening' ? -1 : 1;
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
    return a.seq - b.seq;
  });
  let running = 0;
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
          items: dataset.items,
    asOf: today(),
  }, { chequeBalanceAt: settings.private.chequeBalanceAt });
  // Pending cheques (missing status is the legacy pending) AND cheques
  // whose stored status is unknown: the unknown one used to vanish from
  // this table entirely. It rides along with its raw status so the plan
  // labels it «حالة غير معروفة», never «معلّق».
  const pendingCheques = (dataset.payments || [])
    .filter((payment) => payment.partyId === party.id && payment.role === role && payment.method === 'cheque' && payment.cheque
      && (payment.cheque.status === 'pending' || payment.cheque.status === undefined
        || payment.cheque.status === null || payment.cheque.status === ''
        || chequeStatusLabelKey(payment.cheque.status) === 'cheque.status.unknown'))
    .map((payment) => ({
      number: payment.cheque.number,
      bank: payment.cheque.bankName,
      dueDate: payment.cheque.dueDate,
      amount: payment.amount,
      status: payment.cheque.status,
    }));
  const plan = buildStatementPlan({
    party,
    movements: rows,
    settings,
    period,
    opening,
    closing,
    totals,
    overdue: { amount: ageing.overdueTotal || 0, maxDays: ageing.maxDaysOverdue || 0, creditRemaining: ageing.creditRemaining || 0, grossAmount: ageing.overdueGrossTotal || 0 },
    pendingCheques,
    scope: `${t(`divisions.${party.division}`)} · ${role === 'supplier' ? t('parties.supplier') : t('parties.customer')}`,
    // the printed sheet names the party by the side this statement is for
    role: role === 'supplier' ? 'supplier' : 'customer',
  });
  const name = party.name || '';
  return openDocumentPreview({
    plan,
    fileName: statementFileName(name, dated.length ? dated[0].date : today(), dated.length ? dated[dated.length - 1].date : today(), 'pdf', role === 'supplier' ? t('parties.supplier') : t('parties.customer')),
    xlsxName: statementFileName(name, dated.length ? dated[0].date : today(), dated.length ? dated[dated.length - 1].date : today(), 'xlsx', role === 'supplier' ? t('parties.supplier') : t('parties.customer')),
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
