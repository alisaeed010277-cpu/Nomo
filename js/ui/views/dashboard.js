// Home: the consolidated dashboard and each division's dashboard.
// M3: the new profit model (division profit, company net), credit and cheque alerts,
// today's collections and payments, and per-division launcher badges.

import { DIVISION_IDS, DIVISIONS } from '../../config/divisions.js';
import { computeProfit } from '../../domain/profit.js';
import { computeOverdueList, computeSupplierDues, computePartyBalancesByDivision } from '../../domain/ledger.js';
import { monthlyNetSales } from '../../domain/reports.js';
import { expiryReport, costPerBaseUnit } from '../../domain/stock.js';
import { chequeAlerts } from '../../domain/cheques.js';
import { accountTotals, todayFigures } from '../../domain/treasury.js';
import { t } from '../../i18n/ar.js';
import { money, qty, date as fmtDate, today, digits, addDays, startOfMonth, monthLabel } from '../format.js';
import { el, frag, pageHeader, card, kpiCard, segmented, emptyState, sectionTitle, dateInput, button } from '../components.js';
import { todaySummaryReport } from '../../domain/reports.js';
import { buildLinesPlan } from '../../docs/documents.js';
import { openDocumentPreview } from '../../docs/preview.js';
import { reportFileName } from '../../docs/files.js';
import { lineChart } from '../charts.js';
import { navigate } from '../../router.js';

function rangeFor(kind, custom) {
  const now = today();
  if (kind === 'today') return { from: now, to: now };
  if (kind === 'week') return { from: addDays(now, -6), to: now };
  if (kind === 'month') return { from: startOfMonth(now), to: now };
  return { from: (custom && custom.from) || now, to: (custom && custom.to) || now };
}

function previousRange(kind, custom) {
  const current = rangeFor(kind, custom);
  const days = Math.round((new Date(`${current.to}T00:00:00Z`) - new Date(`${current.from}T00:00:00Z`)) / 86400000) + 1;
  return { from: addDays(current.from, -days), to: addDays(current.from, -1) };
}

function deltaLabel(current, previous) {
  if (!previous) return null;
  const change = Math.round(((current - previous) / Math.abs(previous)) * 100);
  const sign = change < 0 ? '\u2212' : '+';
  return { text: `\u2066${sign}${digits(Math.abs(change))}%\u2069`, dir: change < 0 ? 'down' : 'up' };
}

export async function render(ctx) {
  const { store, route, container } = ctx;
  const division = route.division;
  const dataset = await store.loadDataset();
  const derived = await store.derived();
  const settings = await store.settings();
  const chequeOptions = { chequeBalanceAt: settings.private.chequeBalanceAt };
  const asOf = today();
  const state = { period: 'month', custom: { from: '', to: '' } };

  const wrap = el('div', { class: 'stack' });
  container.appendChild(pageHeader({
    title: division === 'consolidated' ? t('nav.dashboard') : t('dashboard.title', { division: t(`divisions.${division}`) }),
    subtitle: division === 'consolidated' ? t('common.allDivisions') : t(`divisions.${division}`),
    actions: frag(button({
      label: t('reports.titles.todaySummary'),
      tone: 'ghost',
      onClick: () => openTodaySummary({ store, division, dataset, settings }),
    })),
  }));
  const periodNode = el('div');
  const body = el('div', { class: 'stack' });
  wrap.appendChild(periodNode);
  wrap.appendChild(body);
  container.appendChild(wrap);

  function renderPeriod() {
    periodNode.replaceChildren(segmented({
      options: [
        { value: 'today', label: t('period.today') },
        { value: 'week', label: t('period.week') },
        { value: 'month', label: t('period.month') },
        { value: 'custom', label: t('period.custom') },
      ],
      value: state.period,
      onChange: (value) => {
        state.period = value;
        renderPeriod();
        renderBody();
      },
    }));
    if (state.period === 'custom') {
      periodNode.appendChild(el('div', { class: 'filters__row' },
        el('label', { class: 'filters__field' }, el('span', {}, t('common.from')), dateInput({
          value: state.custom.from,
          allowClear: true,
          onChange: (value) => {
            state.custom.from = value || '';
            renderBody();
          },
        })),
        el('label', { class: 'filters__field' }, el('span', {}, t('common.to')), dateInput({
          value: state.custom.to,
          allowClear: true,
          onChange: (value) => {
            state.custom.to = value || '';
            renderBody();
          },
        }))));
    }
  }

  function renderBody() {
    body.replaceChildren();
    const range = rangeFor(state.period, state.custom);
    const previous = previousRange(state.period, state.custom);
    const profit = computeProfit({
      documents: dataset.documents,
      docCosts: derived.stock.docCosts,
      expenses: dataset.expenses,
      items: dataset.items,
      range,
    });
    const previousProfit = computeProfit({
      documents: dataset.documents,
      docCosts: derived.stock.docCosts,
      expenses: dataset.expenses,
      items: dataset.items,
      range: previous,
    });
    // Same scope rule as todaySummaryReport: a division card shows its own movements
    // plus the shared ones, never another division's cash.
    const inScope = (row) => division === 'consolidated' || row.division === division || row.division === 'shared';
    const figures = todayFigures({
      documents: (dataset.documents || []).filter(inScope),
      payments: (dataset.payments || []).filter(inScope),
      asOf,
    });

    if (division === 'consolidated') {
      body.appendChild(consolidatedCards(profit, previousProfit, figures, dataset, derived, settings));
      body.appendChild(divisionCards(profit));
      body.appendChild(accountCards(dataset, derived));
    } else {
      body.appendChild(divisionKpis(division, profit, previousProfit, figures, dataset, derived, chequeOptions));
    }
    body.appendChild(alertsCard(division, dataset, derived, settings, chequeOptions, asOf));
    if (division !== 'consolidated') body.appendChild(debtorsCard(division, dataset, chequeOptions, asOf));
    body.appendChild(salesChartCard(dataset, division, derived.stock.docCosts));
  }

  renderPeriod();
  renderBody();
}

function divisionKpis(division, profit, previousProfit, figures, dataset, derived, chequeOptions) {
  const figuresNow = profit.divisions[division];
  const figuresBefore = previousProfit.divisions[division];
  // Every indicator on a division dashboard reads the DOCUMENT division,
  // never the party's current one: a legacy moved party's feed invoices
  // belong to the feed dashboard (and its meds invoices to meds), with
  // cross-division vouchers/returns already settled against the invoice
  // they pointed at, exactly as in the aging report. Filtering parties by
  // party.division hid the feed debt from feed and showed the party's
  // whole book on the meds dashboard.
  const overdue = computeOverdueList({
    parties: dataset.parties,
    documents: dataset.documents,
    payments: dataset.payments,
    openingBalances: dataset.openingBalances,
          items: dataset.items,
    role: 'customer',
    asOf: today(),
    division,
  }, chequeOptions || {});
  const dues = computeSupplierDues({
    parties: dataset.parties,
    documents: dataset.documents,
    payments: dataset.payments,
    openingBalances: dataset.openingBalances,
          items: dataset.items,
    asOf: today(),
    division,
  }, chequeOptions || {});
  // No role-flag filter: a legacy party whose customer role was removed
  // under a balance still owes, and the card must show it.
  const balancesByDivision = computePartyBalancesByDivision(dataset, chequeOptions || {});
  let customerBalance = 0;
  let supplierBalance = 0;
  for (const byDivision of balancesByDivision.values()) {
    const entry = byDivision.get(division);
    if (!entry) continue;
    customerBalance += Math.max(0, entry.customer);
    supplierBalance += Math.max(0, entry.supplier);
  }
  let stockValue = 0;
  if (DIVISIONS[division].features.stockValue) {
    for (const item of dataset.items) {
      if (item.division !== division) continue;
      const itemState = derived.stock.itemState.get(item.id);
      if (itemState) stockValue += itemState.valuePiasters;
    }
  }
  const overdueAmount = overdue.reduce((sum, row) => sum + row.amount, 0);
  const duesOverdue = dues.overdue.reduce((sum, row) => sum + row.amount, 0);
  const duesSoon = dues.soon.reduce((sum, row) => sum + row.amount, 0);
  // Overdue dues are not «due within 7 days»: each part keeps its name.
  const duesHint = [
    duesOverdue ? t('dashboard.overduePart', { amount: money(duesOverdue) }) : '',
    duesSoon ? t('dashboard.dueSoonPart', { amount: money(duesSoon) }) : '',
  ].filter(Boolean).join(' · ');
  const cards = el('div', { class: 'kpi-grid' },
    kpiCard({
      label: t('dashboard.sales'),
      value: money(figuresNow.netSales),
      delta: deltaLabel(figuresNow.netSales, figuresBefore.netSales),
    }),
    kpiCard({
      label: t('dashboard.purchases'),
      value: money(figuresNow.purchases),
      delta: deltaLabel(figuresNow.purchases, figuresBefore.purchases),
    }),
    kpiCard({
      label: t('dashboard.divisionProfit'),
      value: money(figuresNow.divisionProfit),
      tone: figuresNow.divisionProfit >= 0 ? 'positive' : 'negative',
      delta: deltaLabel(figuresNow.divisionProfit, figuresBefore.divisionProfit),
    }),
    kpiCard({
      label: t('dashboard.customerDebts'),
      value: money(customerBalance),
      hint: overdueAmount ? t('dashboard.overduePart', { amount: money(overdueAmount) }) : '',
      tone: overdueAmount ? 'warning' : null,
    }),
    kpiCard({
      label: t('dashboard.supplierDues'),
      value: money(supplierBalance),
      hint: duesHint,
      tone: duesHint ? 'warning' : null,
    }),
    DIVISIONS[division].features.stockValue
      ? kpiCard({ label: t('dashboard.stockValue'), value: money(stockValue) })
      : null,
    kpiCard({ label: t('treasury.todayCollected'), value: money(figures.collected) }),
    kpiCard({ label: t('treasury.todayPaid'), value: money(figures.paid) }));
  return cards;
}

function consolidatedCards(profit, previousProfit, figures, dataset, derived, settings) {
  let customerBalance = 0;
  let supplierBalance = 0;
  for (const [partyId, entry] of derived.partyBalances.entries()) {
    void partyId;
    customerBalance += Math.max(0, entry.customer);
    supplierBalance += Math.max(0, entry.supplier);
  }
  let stockValue = 0;
  for (const item of dataset.items) {
    const itemState = derived.stock.itemState.get(item.id);
    if (itemState) stockValue += itemState.valuePiasters;
  }
  const overdue = computeOverdueList({
    parties: dataset.parties,
    documents: dataset.documents,
    payments: dataset.payments,
    openingBalances: dataset.openingBalances,
          items: dataset.items,
    role: 'customer',
    asOf: today(),
  }, { chequeBalanceAt: settings.private.chequeBalanceAt });
  const overdueAmount = overdue.reduce((sum, row) => sum + row.amount, 0);
  return el('div', { class: 'kpi-grid' },
    kpiCard({
      label: t('dashboard.sales'),
      value: money(profit.netSalesTotal),
      delta: deltaLabel(profit.netSalesTotal, previousProfit.netSalesTotal),
    }),
    kpiCard({
      label: t('dashboard.purchases'),
      value: money(DIVISION_IDS.reduce((sum, id) => sum + profit.divisions[id].purchases, 0)),
    }),
    kpiCard({
      label: t('dashboard.companyNetProfit'),
      value: money(profit.companyNetProfit),
      tone: profit.companyNetProfit >= 0 ? 'positive' : 'negative',
      delta: deltaLabel(profit.companyNetProfit, previousProfit.companyNetProfit),
    }),
    kpiCard({
      label: t('dashboard.customerDebts'),
      value: money(customerBalance),
      hint: overdueAmount ? t('dashboard.overduePart', { amount: money(overdueAmount) }) : '',
      tone: overdueAmount ? 'warning' : null,
    }),
    kpiCard({ label: t('dashboard.supplierDues'), value: money(supplierBalance) }),
    kpiCard({ label: t('dashboard.stockValue'), value: money(stockValue) }),
    kpiCard({ label: t('treasury.todayCollected'), value: money(figures.collected) }),
    kpiCard({ label: t('treasury.todayPaid'), value: money(figures.paid) }));
}

function divisionCards(profit) {
  const grid = el('div', { class: 'kpi-grid kpi-grid--three' });
  for (const division of DIVISION_IDS) {
    const figures = profit.divisions[division];
    grid.appendChild(kpiCard({
      label: `${t('dashboard.divisionProfit')} · ${t(`divisions.${division}`)}`,
      value: money(figures.divisionProfit),
      hint: `${t('dashboard.sales')} ${money(figures.netSales)}`,
      tone: figures.divisionProfit >= 0 ? 'positive' : 'negative',
    }));
  }
  grid.appendChild(kpiCard({
    label: t('dashboard.sharedExpenses'),
    value: money(profit.sharedExpenses),
    tone: 'warning',
  }));
  return card({ title: t('dashboard.divisionProfits'), children: grid });
}

function accountCards(dataset, derived) {
  const totals = accountTotals(derived.accountBalances, dataset.accounts);
  const rows = totals.rows.map((row) => el('div', { class: 'summary-row' },
    el('span', {}, row.name),
    el('strong', { class: row.balance < 0 ? 'text-negative' : '' }, money(row.balance))));
  return card({
    title: t('dashboard.accountBalances'),
    children: frag(
      el('div', { class: 'stack' }, rows),
      el('div', { class: 'summary-row summary-row--strong' }, el('span', {}, t('treasury.total')), el('strong', {}, money(totals.total)))),
  });
}

function alertsCard(division, dataset, derived, settings, chequeOptions, asOf) {
  const scope = (row) => division === 'consolidated' || row.division === division;
  // Overdue/dues rows carry their document division (see divisionKpis);
  // cheques and items below keep their own record division via scope.
  const overdue = computeOverdueList({
    parties: dataset.parties,
    documents: dataset.documents,
    payments: dataset.payments,
    openingBalances: dataset.openingBalances,
          items: dataset.items,
    role: 'customer',
    asOf,
    division,
  }, chequeOptions);
  const dues = computeSupplierDues({
    parties: dataset.parties,
    documents: dataset.documents,
    payments: dataset.payments,
    openingBalances: dataset.openingBalances,
          items: dataset.items,
    asOf,
    division,
  }, chequeOptions);
  const cheques = chequeAlerts(dataset.payments.filter(scope), asOf);
  const expiry = expiryReport({
    items: dataset.items.filter(scope),
    expiry: derived.stock.expiry,
    asOf,
    thresholds: settings.private.nearExpiryThresholds,
  });
  const lowStock = [];
  const chicksLeft = [];
  const noCost = [];
  for (const item of dataset.items.filter(scope)) {
    const itemState = derived.stock.itemState.get(item.id);
    const qty3 = itemState ? itemState.qty3 : 0;
    if (item.minStock && qty3 < item.minStock) lowStock.push({ item, qty3 });
    if (item.division === 'chicks' && qty3 > 0) chicksLeft.push({ item, qty3 });
    if (!item.tracksStock && Math.trunc(item.defaultCost || 0) === 0) noCost.push(item);
    if (item.tracksStock && itemState && qty3 > 0 && costPerBaseUnit(itemState) === 0) noCost.push(item);
  }

  const rows = [];
  for (const row of overdue.slice(0, 5)) {
    rows.push(alertRow('negative', `${t('alerts.overdueCustomer')} · ${row.name}${division === 'consolidated' ? ` (${t(`divisions.${row.division}`)})` : ''} · ${t('credit.daysLate', { days: digits(row.daysLate) })}`, money(row.amount), () => navigate(row.division, 'parties', row.partyId)));
  }
  for (const row of [...dues.overdue, ...dues.soon].slice(0, 5)) {
    // An overdue due is late, not «due in N days»; today is today.
    const when = row.daysLeft < 0
      ? t('credit.daysLate', { days: digits(-row.daysLeft) })
      : row.daysLeft === 0 ? t('credit.dueToday')
        : t('credit.dueIn', { days: digits(row.daysLeft) });
    rows.push(alertRow(row.daysLeft < 0 ? 'negative' : 'warning', `${t('alerts.supplierDue')} · ${row.name}${row.label ? ` (${row.label})` : ''} · ${when}`, money(row.amount), () => navigate(row.division, 'parties', row.partyId)));
  }
  for (const row of [...cheques.received.overdue, ...cheques.issued.overdue].slice(0, 5)) {
    rows.push(alertRow('negative', `${t('alerts.chequeDue')} · ${row.number} · ${fmtDate(row.dueDate)}`, money(row.amount), () => navigate(row.division || division, 'cheques')));
  }
  for (const row of [...cheques.received.dueSoon, ...cheques.issued.dueSoon].slice(0, 5)) {
    rows.push(alertRow('warning', `${t('alerts.chequeDue')} · ${row.number} · ${fmtDate(row.dueDate)}`, money(row.amount), () => navigate(row.division || division, 'cheques')));
  }
  for (const row of lowStock.slice(0, 5)) {
    rows.push(alertRow('warning', `${t('alerts.lowStock')} · ${row.item.name} · ${t('alerts.qty')} ${qty(row.qty3, row.item.baseUnit)}`, '', null));
  }
  for (const row of expiry.near.slice(0, 5)) {
    rows.push(alertRow('warning', `${t('alerts.nearExpiry')} · ${row.name} · ${fmtDate(row.expiry)} · ${t('alerts.qty')} ${qty(row.qty3, row.unit)}`, '', null));
  }
  for (const row of expiry.expired.slice(0, 5)) {
    rows.push(alertRow('negative', `${t('alerts.expired')} · ${row.name} · ${fmtDate(row.expiry)} · ${t('alerts.qty')} ${qty(row.qty3, row.unit)}`, '', null));
  }
  for (const row of chicksLeft.slice(0, 3)) {
    rows.push(alertRow('neutral', `${t('alerts.chicksLeft')} · ${row.item.name} · ${t('alerts.qty')} ${qty(row.qty3, row.item.baseUnit)}`, '', null));
  }
  for (const item of noCost.slice(0, 3)) {
    rows.push(alertRow('neutral', `${t('alerts.noCost')} · ${item.name}`, '', null));
  }

  return card({
    title: t('dashboard.alerts'),
    children: rows.length ? el('div', { class: 'alert-list' }, rows) : emptyState({ title: t('dashboard.noAlerts') }),
  });
}

function alertRow(tone, text, amount, onClick) {
  return el('button', {
    type: 'button',
    class: `alert-row${onClick ? ' alert-row--clickable' : ''}`,
    onClick: onClick || null,
    disabled: !onClick,
  },
  el('span', { class: `alert-row__dot alert-row__dot--${tone}` }),
  el('span', { class: 'alert-row__text' }, text),
  amount ? el('strong', {}, amount) : null);
}

function debtorsCard(division, dataset, chequeOptions, asOf) {
  // Document division, not the party's current one; removed-role debtors
  // stay visible. One row per party in this division, biggest first.
  const rows = computeOverdueList({
    parties: dataset.parties,
    documents: dataset.documents,
    payments: dataset.payments,
    openingBalances: dataset.openingBalances,
          items: dataset.items,
    role: 'customer',
    asOf,
    division,
  }, chequeOptions);
  return card({
    title: t('credit.topDebtors'),
    children: rows.length
      ? el('div', { class: 'list' }, rows.slice(0, 5).map((row) => el('button', {
        type: 'button',
        class: 'list-row',
        onClick: () => navigate(division, 'parties', row.partyId),
      },
      el('span', { class: 'list-row__main' },
        el('span', { class: 'list-row__title' }, row.name),
        el('span', { class: 'list-row__subtitle' }, t('credit.daysLate', { days: digits(row.daysLate) }))),
      el('span', { class: 'list-row__trailing' }, money(row.amount)))))
      : emptyState({ title: t('credit.noOverdue') }),
  });
}

function salesChartCard(dataset, division, docCosts) {
  const points = monthlyNetSales({ documents: dataset.documents, expenses: dataset.expenses, docCosts, division, asOf: today() })
    .map((point) => ({ label: monthLabel(point.key).split(' ')[0], value: point.value }));
  return card({
    title: t('dashboard.salesChart'),
    children: lineChart({ points, formatValue: (value) => money(value) }),
  });
}


/** «ملخص اليوم» as a document: the same lines the report shows, on paper. */
export async function openTodaySummary({ store, division, dataset, settings }) {
  const data = dataset || await store.loadDataset();
  const balances = await store.derived();
  const report = todaySummaryReport({
    items: data.items,
    documents: data.documents,
    payments: data.payments,
    accounts: data.accounts,
    accountBalances: balances.accountBalances,
    asOf: today(),
    division,
  });
  const rows = report.rows.map((row) => ({ label: t(row.label), amount: row.amount }));
  const scoped = (row) => !division || division === 'consolidated' || row.division === division || row.division === 'shared';
  const alerts = [];
  const chequeState = chequeAlerts((data.payments || []).filter(scoped), today());
  if (chequeState.received.overdue.length) {
    alerts.push(`${t('cheque.overdue')}: ${digits(chequeState.received.overdue.length)}`);
  }
  if (chequeState.issued.overdue.length) {
    alerts.push(`${t('cheque.issuedOverdue')}: ${digits(chequeState.issued.overdue.length)}`);
  }
  const overdueCustomers = computeOverdueList({
    parties: data.parties || [],
    documents: data.documents,
    payments: data.payments,
    openingBalances: data.openingBalances,
    items: data.items,
    role: 'customer',
    asOf: today(),
    division,
  }, { chequeBalanceAt: settings.private.chequeBalanceAt });
  // Rows split by document division; the label counts customers.
  const overdueCustomerCount = new Set(overdueCustomers.map((row) => row.partyId)).size;
  if (overdueCustomerCount) {
    alerts.push(`${t('credit.overdueCustomers')}: ${digits(overdueCustomerCount)}`);
  }
  const plan = buildLinesPlan({
    settings,
    title: t('reports.titles.todaySummary'),
    subtitle: `${fmtToday()} · ${division === 'consolidated' ? t('common.allDivisions') : t(`divisions.${division}`)}`,
    rows,
    // the day's cheques are already rows in the report; the alerts go under the table
    notes: alerts.length ? [`${t('reports.alerts')}: ${alerts.join(' · ')}`] : [],
  });
  return openDocumentPreview({
    plan,
    fileName: reportFileName('today-summary', today(), today(), 'pdf'),
    title: t('reports.titles.todaySummary'),
    pdfOptions: { title: t('reports.titles.todaySummary'), author: settings.public.businessName || 'Nomo' },
    shareText: `${t('reports.titles.todaySummary')} · ${fmtToday()}`,
  });
}

function fmtToday() {
  const [year, month, day] = String(today()).split('-');
  return `${day}/${month}/${year}`;
}
