// Home: the consolidated dashboard and each division's dashboard.

import { DIVISION_IDS } from '../../config/divisions.js';
import { computeProfit, computeDivisionRevenue } from '../../domain/profit.js';
import { computeAging } from '../../domain/ledger.js';
import { nearExpiryLots, suggestLot } from '../../domain/stock.js';
import { can } from '../../auth/permissions.js';
import { t } from '../../i18n/ar.js';
import { money, date as fmtDate, today, digits, addDays, startOfMonth, endOfMonth, monthLabel } from '../format.js';
import { el, frag, pageHeader, card, kpiCard, button, segmented, chip, emptyState, sectionTitle } from '../components.js';
import { barChart, lineChart, donutChart, chartLegend } from '../charts.js';
import { navigate } from '../../router.js';

function periodOptions() {
  return [
    { value: 'today', label: t('period.today') },
    { value: 'week', label: t('period.week') },
    { value: 'month', label: t('period.month') },
  ];
}

function rangeFor(kind) {
  const now = today();
  if (kind === 'today') return { from: now, to: now };
  if (kind === 'week') return { from: addDays(now, -6), to: now };
  // month to date: comparing a part month against a whole month would always
  // read as a collapse
  return { from: startOfMonth(now), to: now };
}

function previousRange(kind) {
  const current = rangeFor(kind);
  const days = Math.round((new Date(`${current.to}T00:00:00Z`) - new Date(`${current.from}T00:00:00Z`)) / 86400000) + 1;
  return { from: addDays(current.from, -days), to: addDays(current.from, -1) };
}

function deltaLabel(current, previous) {
  if (!previous) return null;
  const change = Math.round(((current - previous) / Math.abs(previous)) * 100);
  // isolates keep the sign on the left of the number in RTL text
  const sign = change < 0 ? '\u2212' : '+';
  return { text: `\u2066${sign}${digits(Math.abs(change))}%\u2069`, dir: change < 0 ? 'down' : 'up' };
}

export async function render(ctx) {
  const { store, route, container } = ctx;
  const division = route.division;
  const dataset = await store.loadDataset();
  const derived = await store.derived();
  const settings = await store.settings();
  const state = { period: 'month' };

  const body = el('div', { class: 'stack' });
  const controls = el('div', { class: 'dashboard-controls' });

  function renderControls() {
    controls.replaceChildren(segmented({
      options: periodOptions(),
      value: state.period,
      onChange: (value) => {
        state.period = value;
        renderControls();
        renderBody();
      },
    }));
  }

  function renderBody() {
    body.replaceChildren();
    const range = rangeFor(state.period);
    const previous = previousRange(state.period);
    const profit = computeProfit({
      documents: dataset.documents,
      docCosts: derived.stock.docCosts,
      expenses: dataset.expenses,
      policies: dataset.allocationPolicies,
      range,
    });
    const previousProfit = computeProfit({
      documents: dataset.documents,
      docCosts: derived.stock.docCosts,
      expenses: dataset.expenses,
      policies: dataset.allocationPolicies,
      range: previous,
    });

    const isConsolidated = division === 'consolidated';
    const scoped = isConsolidated ? null : profit.divisions[division];
    const previousScoped = isConsolidated ? null : previousProfit.divisions[division];
    const receivables = sumReceivables(dataset, derived, division);
    const payables = sumPayables(dataset, derived, division);
    const treasury = sumTreasury(derived, dataset, division);

    const salesValue = isConsolidated ? profit.salesTotal : scoped.sales;
    const previousSales = isConsolidated ? previousProfit.salesTotal : previousScoped.sales;
    const purchasesValue = isConsolidated
      ? DIVISION_IDS.reduce((sum, id) => sum + profit.divisions[id].purchases, 0)
      : scoped.purchases;
    const previousPurchases = isConsolidated
      ? DIVISION_IDS.reduce((sum, id) => sum + previousProfit.divisions[id].purchases, 0)
      : previousScoped.purchases;
    const grossValue = isConsolidated ? profit.grossProfitTotal : scoped.grossProfit;
    const previousGross = isConsolidated ? previousProfit.grossProfitTotal : previousScoped.grossProfit;
    const directValue = isConsolidated ? profit.directExpensesTotal : scoped.directExpenses;
    const sharedValue = isConsolidated ? profit.sharedExpenses : scoped.allocatedShared;
    const netValue = isConsolidated ? profit.companyNetProfit : scoped.netProfit;
    const previousNet = isConsolidated ? previousProfit.companyNetProfit : previousScoped.netProfit;

    const cards = [
      kpiCard({
        label: t('dashboard.sales'),
        value: money(salesValue),
        delta: deltaLabel(salesValue, previousSales),
        onClick: () => navigate(division, 'sales'),
      }),
      kpiCard({
        label: t('dashboard.purchases'),
        value: money(purchasesValue),
        delta: deltaLabel(purchasesValue, previousPurchases),
        onClick: () => navigate(division, 'purchases'),
      }),
      kpiCard({
        label: t('dashboard.grossProfit'),
        value: money(grossValue),
        hint: t('dashboard.accrual'),
        delta: deltaLabel(grossValue, previousGross),
      }),
      kpiCard({
        label: t('dashboard.directExpenses'),
        value: money(directValue),
      }),
      kpiCard({
        label: t('dashboard.contribution'),
        value: money(isConsolidated ? profit.contributionTotal : scoped.contributionMargin),
        hint: t('dashboard.beforeShared'),
      }),
    ];

    if (isConsolidated) {
      cards.push(kpiCard({
        label: t('dashboard.sharedExpenses'),
        value: money(profit.sharedExpenses),
        hint: profit.policyConfigured ? t('allocation.configured') : t('allocation.notConfiguredShort'),
      }));
      cards.push(kpiCard({
        label: t('dashboard.companyNetProfit'),
        value: money(profit.companyNetProfit),
        tone: profit.companyNetProfit >= 0 ? 'positive' : 'negative',
        hint: t('dashboard.afterShared'),
        delta: deltaLabel(profit.companyNetProfit, previousNet),
      }));
    } else if (profit.policyConfigured) {
      cards.push(kpiCard({
        label: t('dashboard.allocated'),
        value: money(sharedValue),
        hint: t('dashboard.afterShared'),
      }));
      cards.push(kpiCard({
        label: t('dashboard.netProfit'),
        value: money(netValue),
        tone: netValue >= 0 ? 'positive' : 'negative',
        hint: t('dashboard.netAfterAllocation'),
        delta: deltaLabel(netValue, previousNet),
      }));
    }

    cards.push(kpiCard({
      label: t('dashboard.treasury'),
      value: money(treasury),
      hint: t('dashboard.cashBasis'),
      onClick: () => navigate(division, 'accounts'),
    }));
    cards.push(kpiCard({
      label: t('dashboard.receivables'),
      value: money(receivables),
      onClick: () => navigate(division, 'customers'),
    }));
    cards.push(kpiCard({
      label: t('dashboard.payables'),
      value: money(payables),
      onClick: () => navigate(division, 'suppliers'),
    }));

    body.appendChild(el('div', { class: 'kpi-grid kpi-grid--wide' }, cards));

    // the "allocation not set" warning is shown once by the shell banner, not again here

    const divisionCards = el('div', { class: 'division-cards' });
    if (isConsolidated) {
      for (const id of DIVISION_IDS) {
        const figures = profit.divisions[id];
        divisionCards.appendChild(el('div', { class: 'division-card', dataset: { division: id } },
          el('div', { class: 'division-card__head' },
            el('strong', {}, t(`divisions.${id}`)),
            profit.policyConfigured ? null : chip(t('dashboard.contributionOnly'), 'info')),
          el('div', { class: 'division-card__row' },
            el('span', {}, t('dashboard.sales')),
            el('strong', {}, money(figures.netSales))),
          el('div', { class: 'division-card__row' },
            el('span', {}, t('dashboard.cogs')),
            el('strong', {}, money(-figures.cogs))),
          el('div', { class: 'division-card__row' },
            el('span', {}, t('dashboard.grossProfit')),
            el('strong', {}, money(figures.grossProfit))),
          el('div', { class: 'division-card__row' },
            el('span', {}, t('dashboard.directExpenses')),
            el('strong', {}, money(-figures.directExpenses))),
          profit.policyConfigured
            ? el('div', { class: 'division-card__row' },
              el('span', {}, t('dashboard.allocated')),
              el('strong', {}, money(-figures.allocatedShared)))
            : null,
          profit.policyConfigured
            ? el('div', { class: 'division-card__row division-card__row--total' },
              el('span', {}, t('dashboard.netProfit')),
              el('strong', { class: figures.netProfit >= 0 ? 'text-positive' : 'text-negative' }, money(figures.netProfit)))
            : el('div', { class: 'division-card__row division-card__row--total' },
              el('span', {}, t('dashboard.contribution')),
              el('strong', {}, money(figures.contributionMargin)))));
      }
      body.appendChild(divisionCards);
    }

    const trend = monthlyTrend(dataset, derived, 12, isConsolidated ? null : division);
    body.appendChild(card({
      title: t('dashboard.trend12'),
      children: frag(
        lineChart({ points: trend.map((point) => ({ label: point.label, value: point.value })), formatValue: (value) => money(value) }),
        el('p', { class: 'muted' }, t('dashboard.trendHint'))),
    }));

    if (division === 'consolidated') {
      const series = DIVISION_IDS.map((id, index) => ({
        key: id,
        label: t(`divisions.${id}`),
        values: [profit.divisions[id].sales, profit.divisions[id].grossProfit],
        colorIndex: index,
      }));
      body.appendChild(card({
        title: t('dashboard.byDivision'),
        children: frag(
          barChart({ series, labels: [t('dashboard.sales'), t('dashboard.grossProfit')], formatValue: (value) => money(value) }),
          chartLegend(series.map((entry, index) => ({ label: entry.label, colorIndex: index })))),
      }));
    }

    const sharedByCategory = profit.allocation.byCategory;
    if (sharedByCategory.length) {
      const slices = sharedByCategory.map((row) => ({ label: row.category, value: row.total }));
      body.appendChild(card({
        title: t('dashboard.sharedDonut'),
        children: frag(
          donutChart({ slices, formatValue: (value) => money(value) }),
          chartLegend(slices.map((slice, index) => ({ label: slice.label, value: money(slice.value), colorIndex: index })))),
      }));
    }

    const topCustomers = topOutstandingCustomers(dataset, derived, division, 5);
    body.appendChild(card({
      title: t('dashboard.topCustomers'),
      children: topCustomers.length
        ? el('div', { class: 'list' }, topCustomers.map((row) => el('button', {
          type: 'button',
          class: 'list-row',
          onClick: () => navigate(row.division, 'parties', row.partyId),
        },
        el('span', { class: 'list-row__main' },
          el('span', { class: 'list-row__title' }, `${row.name}${division === 'consolidated' ? ` (${t(`divisions.${row.division}`)})` : ''}`),
          el('span', { class: 'list-row__subtitle' }, t('dashboard.overdueAmount', { amount: money(row.overdue) }))),
        el('span', { class: 'list-row__trailing' }, money(row.balance)))))
        : el('p', { class: 'muted' }, t('dashboard.noOutstanding')),
    }));

    body.appendChild(duesCard(dataset, derived, division));
    body.appendChild(alertsCard(dataset, derived, division, settings));
  }

  container.appendChild(pageHeader({
    title: division === 'consolidated' ? t('dashboard.consolidatedTitle') : t('dashboard.divisionTitle', { division: t(`divisions.${division}`) }),
    subtitle: t('dashboard.subtitle'),
    actions: button({ label: t('nav.reports'), tone: 'ghost', onClick: () => navigate(division, 'reports') }),
  }));
  container.appendChild(controls);
  container.appendChild(body);
  renderControls();
  renderBody();
}

function sumReceivables(dataset, derived, division) {
  let total = 0;
  for (const party of dataset.parties) {
    if (division !== 'consolidated' && party.division !== division) continue;
    const balances = derived.partyBalances.get(party.id);
    if (balances && balances.customer > 0) total += balances.customer;
  }
  return total;
}

function sumPayables(dataset, derived, division) {
  let total = 0;
  for (const party of dataset.parties) {
    if (division !== 'consolidated' && party.division !== division) continue;
    const balances = derived.partyBalances.get(party.id);
    if (balances && balances.supplier > 0) total += balances.supplier;
  }
  return total;
}

function sumTreasury(derived, dataset, division) {
  let total = 0;
  for (const account of dataset.accounts) {
    if (division !== 'consolidated' && account.division !== 'shared' && account.division !== division) continue;
    const entry = derived.accountBalances.accounts.get(account.id);
    if (entry) total += entry.balance;
  }
  return total;
}

function monthlyTrend(dataset, derived, months, division) {
  const points = [];
  const now = new Date();
  for (let offset = months - 1; offset >= 0; offset -= 1) {
    const date = new Date(now.getFullYear(), now.getMonth() - offset, 1);
    const from = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-01`;
    const to = endOfMonth(from);
    const profit = computeProfit({
      documents: dataset.documents,
      docCosts: derived.stock.docCosts,
      expenses: dataset.expenses,
      policies: dataset.allocationPolicies,
      range: { from, to },
    });
    const value = division ? profit.divisions[division].netSales : profit.netSalesTotal;
    points.push({ label: monthLabel(from.slice(0, 7)).split(' ')[0], value });
  }
  return points;
}

function topOutstandingCustomers(dataset, derived, division, limit) {
  const rows = [];
  for (const party of dataset.parties) {
    if (!party.isCustomer) continue;
    if (division !== 'consolidated' && party.division !== division) continue;
    const balances = derived.partyBalances.get(party.id);
    if (!balances || balances.customer <= 0) continue;
    const aging = computeAging({
      partyId: party.id,
      role: 'customer',
      documents: dataset.documents,
      payments: dataset.payments,
      openingBalances: dataset.openingBalances,
      asOf: today(),
    });
    rows.push({
      partyId: party.id,
      name: party.name,
      division: party.division,
      balance: balances.customer,
      overdue: aging.buckets.d1_30 + aging.buckets.d31_60 + aging.buckets.d61_90 + aging.buckets.d90plus,
    });
  }
  return rows.sort((a, b) => b.balance - a.balance).slice(0, limit);
}

function duesCard(dataset, derived, division) {
  const buckets = { next7: 0, next15: 0, next30: 0, overdue: 0 };
  const now = today();
  for (const party of dataset.parties) {
    if (!party.isSupplier) continue;
    if (division !== 'consolidated' && party.division !== division) continue;
    const aging = computeAging({
      partyId: party.id,
      role: 'supplier',
      documents: dataset.documents,
      payments: dataset.payments,
      openingBalances: dataset.openingBalances,
      asOf: now,
    });
    for (const item of aging.items) {
      const days = Math.floor((new Date(`${item.dueDate}T00:00:00Z`) - new Date(`${now}T00:00:00Z`)) / 86400000);
      if (days < 0) buckets.overdue += item.remaining;
      else if (days <= 7) buckets.next7 += item.remaining;
      else if (days <= 15) buckets.next15 += item.remaining;
      else if (days <= 30) buckets.next30 += item.remaining;
    }
  }
  return card({
    title: t('dashboard.supplierDues'),
    children: el('div', { class: 'aging-grid' },
      el('div', { class: 'aging-cell' }, el('span', { class: 'aging-cell__label' }, t('dashboard.overdue')), el('strong', { class: 'aging-cell__value aging-cell__value--due' }, money(buckets.overdue))),
      el('div', { class: 'aging-cell' }, el('span', { class: 'aging-cell__label' }, t('dashboard.next7')), el('strong', { class: 'aging-cell__value' }, money(buckets.next7))),
      el('div', { class: 'aging-cell' }, el('span', { class: 'aging-cell__label' }, t('dashboard.next15')), el('strong', { class: 'aging-cell__value' }, money(buckets.next15))),
      el('div', { class: 'aging-cell' }, el('span', { class: 'aging-cell__label' }, t('dashboard.next30')), el('strong', { class: 'aging-cell__value' }, money(buckets.next30)))),
  });
}

function alertsCard(dataset, derived, division, settings) {
  const alerts = [];
  for (const item of dataset.items) {
    if (division !== 'consolidated' && item.division !== division) continue;
    const stock = derived.stock.itemState.get(item.id);
    if (item.tracksStock !== false && item.minStock && stock && stock.qty3 <= item.minStock) {
      alerts.push({ kind: 'lowStock', label: t('alerts.lowStock', { item: item.name }), route: ['item', item.id], division: item.division });
    }
    if (Math.trunc(item.defaultCost || 0) === 0) {
      alerts.push({ kind: 'noCost', label: t('alerts.noCost', { item: item.name }), route: ['item', item.id], division: item.division });
    }
  }
  if (division === 'consolidated' || division === 'meds') {
    const expiring = nearExpiryLots(derived.stock.lots, today(), settings.private.nearExpiryThresholds);
    for (const lot of expiring.slice(0, 8)) {
      const item = dataset.items.find((row) => row.id === lot.itemId);
      if (!item) continue;
      alerts.push({
        kind: 'expiry',
        label: t('alerts.nearExpiry', { item: item.name, lot: lot.lotNo, days: digits(lot.daysLeft) }),
        route: ['item', item.id],
        division: item.division,
      });
    }
  }
  for (const party of dataset.parties) {
    if (!party.isCustomer || !party.creditLimit) continue;
    if (division !== 'consolidated' && party.division !== division) continue;
    const balances = derived.partyBalances.get(party.id);
    if (balances && balances.customer > party.creditLimit) {
      alerts.push({ kind: 'credit', label: t('alerts.overCreditLimit', { party: party.name }), route: ['parties', party.id], division: party.division });
    }
  }
  return card({
    title: t('dashboard.alerts'),
    children: alerts.length
      ? el('div', { class: 'list' }, alerts.slice(0, 12).map((alert) => el('button', {
        type: 'button',
        class: 'list-row list-row--alert',
        onClick: () => navigate(alert.division, alert.route[0], alert.route[1]),
      }, el('span', { class: 'list-row__main' }, el('span', { class: 'list-row__title' }, alert.label)))))
      : el('p', { class: 'muted' }, t('dashboard.noAlerts')),
  });
}
