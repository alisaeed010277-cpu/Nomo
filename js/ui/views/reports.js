// Reports: an accordion of reports with a period filter, CSV export and print.

import {
  salesAndPurchasesReport, itemProfitabilityReport, partyProfitabilityReport, agingReport,
  supplierDuesReport, treasuryMovementReport, expensesByCategoryReport, stockValuationReport,
  slowMovingReport, nearExpiryReport, itemsWithoutCostReport, auditReport,
} from '../../domain/reports.js';
import { incomeStatement, computeProfit } from '../../domain/profit.js';
import { can } from '../../auth/permissions.js';
import { t } from '../../i18n/ar.js';
import { money, qty, date as fmtDate, dateTime, digits, today, startOfMonth, endOfMonth, monthLabel } from '../format.js';
import { el, frag, clear, pageHeader, card, button, field, textInput, emptyState, accordion, dataTable, periodRange, printBlock, segmented, dateInput } from '../components.js';
import { toast } from '../toast.js';

const REPORT_LIST = [
  { id: 'sales', titleKey: 'reports.titles.sales', needsCost: false },
  { id: 'purchases', titleKey: 'reports.titles.purchases', needsCost: false },
  { id: 'itemProfitability', titleKey: 'reports.titles.itemProfitability', needsCost: true },
  { id: 'customerProfitability', titleKey: 'reports.titles.customerProfitability', needsCost: true },
  { id: 'supplierProfitability', titleKey: 'reports.titles.supplierProfitability', needsCost: true },
  { id: 'customerAging', titleKey: 'reports.titles.customerAging', needsCost: false },
  { id: 'supplierAging', titleKey: 'reports.titles.supplierAging', needsCost: false },
  { id: 'supplierDues', titleKey: 'reports.titles.supplierDues', needsCost: false },
  { id: 'treasury', titleKey: 'reports.titles.treasury', needsCost: false },
  { id: 'expenses', titleKey: 'reports.titles.expenses', needsCost: false },
  { id: 'stockValuation', titleKey: 'reports.titles.stockValuation', needsCost: true },
  { id: 'slowMoving', titleKey: 'reports.titles.slowMoving', needsCost: true },
  { id: 'nearExpiry', titleKey: 'reports.titles.nearExpiry', needsCost: false },
  { id: 'itemsWithoutCost', titleKey: 'reports.titles.itemsWithoutCost', needsCost: true },
  { id: 'incomeStatement', titleKey: 'reports.titles.incomeStatement', needsCost: true },
  { id: 'audit', titleKey: 'reports.titles.audit', needsCost: false, ownerOnly: true },
];

export async function render(ctx) {
  const { store, route, container } = ctx;
  const division = route.division;
  const dataset = await store.loadDataset();
  const derived = await store.derived();
  const state = { openId: null, period: 'month', from: '', to: '' };
  const bodyNode = el('div', { class: 'stack' });

  const costDivision = division === 'consolidated' ? 'chicks' : division;
  const canSeeCost = can('viewCostProfit', costDivision);

  function range() {
    return periodRange(state.period, state.from, state.to);
  }

  function buildReport(id) {
    const r = range();
    const asOf = r.to;
    switch (id) {
      case 'sales':
        return salesAndPurchasesReport({ documents: dataset.documents, range: r, division, type: 'sale', parties: dataset.parties, mixedDivisions: division === 'consolidated' });
      case 'purchases':
        return salesAndPurchasesReport({ documents: dataset.documents, range: r, division, type: 'purchase', parties: dataset.parties, mixedDivisions: division === 'consolidated' });
      case 'itemProfitability':
        return itemProfitabilityReport({ items: dataset.items, documents: dataset.documents, docCosts: derived.stock.docCosts, range: r, division });
      case 'customerProfitability':
        return partyProfitabilityReport({ parties: dataset.parties, documents: dataset.documents, docCosts: derived.stock.docCosts, range: r, division, role: 'customer' });
      case 'supplierProfitability':
        return partyProfitabilityReport({ parties: dataset.parties, documents: dataset.documents, docCosts: derived.stock.docCosts, range: r, division, role: 'supplier' });
      case 'customerAging':
        return agingReport({ parties: dataset.parties, documents: dataset.documents, payments: dataset.payments, openingBalances: dataset.openingBalances, role: 'customer', asOf, division });
      case 'supplierAging':
        return agingReport({ parties: dataset.parties, documents: dataset.documents, payments: dataset.payments, openingBalances: dataset.openingBalances, role: 'supplier', asOf, division });
      case 'supplierDues':
        return supplierDuesReport({ parties: dataset.parties, documents: dataset.documents, payments: dataset.payments, openingBalances: dataset.openingBalances, asOf, division });
      case 'treasury':
        return treasuryMovementReport({ accounts: dataset.accounts, accountBalances: derived.accountBalances.accounts, range: r, division });
      case 'expenses':
        return expensesByCategoryReport({ expenses: dataset.expenses, range: r, division });
      case 'stockValuation':
        return stockValuationReport({ items: dataset.items, itemState: derived.stock.itemState, division, includeCost: canSeeCost });
      case 'slowMoving':
        return slowMovingReport({ items: dataset.items, documents: dataset.documents, itemState: derived.stock.itemState, division, asOf, days: 60 });
      case 'nearExpiry':
        return nearExpiryReport({ items: dataset.items, lots: derived.stock.lots, asOf, division });
      case 'itemsWithoutCost':
        return itemsWithoutCostReport({ items: dataset.items, division });
      case 'incomeStatement':
        return incomeStatementReport(dataset, derived, division, r);
      case 'audit':
        return auditReport({ auditLog: dataset.auditLog, range: r, division });
      default:
        return { id, columns: [], rows: [], totals: {} };
    }
  }

  function renderBody() {
    clear(bodyNode);
    const items = REPORT_LIST
      .filter((report) => !report.ownerOnly || can('manageUsers'))
      .filter((report) => !report.needsCost || canSeeCost)
      .filter((report) => report.id !== 'nearExpiry' || division === 'meds' || division === 'consolidated')
      .map((report) => ({
        id: report.id,
        title: t(report.titleKey),
        content: state.openId === report.id ? renderReportBody(report.id) : null,
      }));
    bodyNode.appendChild(accordion({
      items,
      openId: state.openId,
      onToggle: (id) => {
        state.openId = id;
        renderBody();
      },
    }));
  }

  function renderReportBody(id) {
    const report = buildReport(id);
    const wrapper = el('div', { class: 'stack' });
    if (report.meta && report.meta.basis) {
      wrapper.appendChild(el('p', { class: 'muted' }, t(`reports.basis.${report.meta.basis}`)));
    }
    if (id === 'incomeStatement') {
      wrapper.appendChild(report.node);
    } else {
      const columns = report.columns.map((column) => ({ key: column.key, label: t(column.labelKey), align: column.type === 'money' || column.type === 'qty' || column.type === 'number' || column.type === 'percent' ? 'end' : null }));
      const rows = report.rows;
      wrapper.appendChild(rows.length
        ? dataTable({
          columns,
          rows,
          renderCell: (row, column) => {
            const source = report.columns.find((entry) => entry.key === column.key);
            return formatCell(row[column.key], source ? source.type : 'text', row, source);
          },
        })
        : emptyState({ title: t('common.noData'), hint: t('reports.emptyHint') }));
      if (report.totals && Object.keys(report.totals).length) {
        const totalsRow = el('div', { class: 'totals-summary' });
        for (const column of report.columns.filter((entry) => entry.total)) {
          totalsRow.appendChild(el('div', { class: 'summary-row' },
            el('span', {}, t(column.labelKey)),
            el('strong', {}, formatCell(report.totals[column.key], column.type))));
        }
        wrapper.appendChild(totalsRow);
      }
    }
    wrapper.appendChild(el('div', { class: 'row-actions' },
      button({
        label: t('reports.exportCsv'),
        tone: 'ghost',
        onClick: () => exportCsv(report, `${id}-${range().from}-${range().to}.csv`),
      }),
      button({
        label: t('common.print'),
        tone: 'ghost',
        onClick: () => printReport(report, t(`reports.titles.${id === 'incomeStatement' ? 'incomeStatement' : id}`), range()),
      })));
    return wrapper;
  }

  function formatCell(value, type, row, column) {
    if (value === null || value === undefined || value === '') return '—';
    switch (type) {
      case 'money':
        return money(value);
      case 'qty':
        return qty(value, row && row.unit);
      case 'date':
        return fmtDate(value);
      case 'datetime':
        return dateTime(value);
      case 'percent':
        return digits(`${(value / 100).toFixed(2)}%`);
      case 'number':
        return digits(value);
      case 'bool':
        return value ? t('common.yes') : t('common.no');
      default:
        if (column && column.key === 'user') {
          return value === 'local-owner' ? t('users.owner') : String(value);
        }
        if (column && column.key === 'party' && row && row.partyId) {
          return row.party || value;
        }
        return String(value);
    }
  }

  const periodSelector = el('div', { class: 'period-bar' });

  function renderPeriodControl() {
    const current = range();
    clear(periodSelector);
    periodSelector.appendChild(el('div', { class: 'period-bar__row' },
      el('span', { class: 'period-bar__label' }, t('reports.period')),
      segmented({
        options: [
          { value: 'today', label: t('period.today') },
          { value: 'week', label: t('period.week') },
          { value: 'month', label: t('period.month') },
          { value: 'custom', label: t('period.custom') },
        ],
        value: state.period,
        onChange: (value) => {
          state.period = value;
          if (value === 'custom' && (!state.from || !state.to)) {
            state.from = current.from;
            state.to = current.to;
          }
          renderPeriodControl();
          renderBody();
        },
      })));
    if (state.period === 'custom') {
      periodSelector.appendChild(el('div', { class: 'period-bar__row period-bar__row--dates' },
        field({
          label: t('common.from'),
          control: dateInput({
            value: state.from,
            allowClear: true,
            onChange: (value) => {
              state.from = value || '';
              renderBody();
            },
          }),
        }),
        field({
          label: t('common.to'),
          control: dateInput({
            value: state.to,
            allowClear: true,
            onChange: (value) => {
              state.to = value || '';
              renderBody();
            },
          }),
        })));
    }
    periodSelector.appendChild(el('p', { class: 'period-bar__summary muted' },
      t('reports.rangeSummary', { from: fmtDate(current.from), to: fmtDate(current.to) })));
  }

  container.appendChild(pageHeader({
    title: t('nav.reports'),
    subtitle: division === 'consolidated' ? t('common.allDivisions') : t(`divisions.${division}`),
  }));
  renderPeriodControl();
  container.appendChild(periodSelector);
  container.appendChild(bodyNode);
  renderBody();
}

function incomeStatementReport(dataset, derived, division, range) {
  const targetDivision = division === 'consolidated' ? null : division;
  const profit = computeProfit({
    documents: dataset.documents,
    docCosts: derived.stock.docCosts,
    expenses: dataset.expenses,
    policies: dataset.allocationPolicies,
    range,
  });
  const divisions = targetDivision ? [targetDivision] : ['chicks', 'feed', 'meds'];
  const node = el('div', { class: 'stack' });
  const rows = [];
  for (const id of divisions) {
    const figures = profit.divisions[id];
    rows.push({ id, label: t(`divisions.${id}`), netSales: figures.netSales, cogs: -figures.cogs, gross: figures.grossProfit, direct: -figures.directExpenses, contribution: figures.contributionMargin, allocated: -figures.allocatedShared, net: figures.netProfit });
  }
  const table = el('table', { class: 'table table--compact' });
  table.appendChild(el('thead', {}, el('tr', {},
    el('th', {}, ''),
    el('th', { class: 'align-end' }, t('reports.income.netSales')),
    el('th', { class: 'align-end' }, t('reports.income.cogs')),
    el('th', { class: 'align-end' }, t('reports.income.gross')),
    el('th', { class: 'align-end' }, t('reports.income.direct')),
    el('th', { class: 'align-end' }, t('reports.income.contribution')),
    el('th', { class: 'align-end' }, t('reports.income.allocated')),
    el('th', { class: 'align-end' }, t('reports.income.net')))));
  const tbody = el('tbody');
  for (const row of rows) {
    tbody.appendChild(el('tr', {},
      el('td', {}, row.label),
      el('td', { class: 'align-end' }, money(row.netSales)),
      el('td', { class: 'align-end' }, money(row.cogs)),
      el('td', { class: 'align-end' }, money(row.gross)),
      el('td', { class: 'align-end' }, money(row.direct)),
      el('td', { class: 'align-end' }, money(row.contribution)),
      el('td', { class: 'align-end' }, money(row.allocated)),
      el('td', { class: 'align-end' }, el('strong', {}, money(row.net)))));
  }
  tbody.appendChild(el('tr', { class: 'table__total' },
    el('td', {}, t('reports.income.company')),
    el('td', { class: 'align-end' }, money(profit.netSalesTotal)),
    el('td', { class: 'align-end' }, money(-profit.cogsTotal)),
    el('td', { class: 'align-end' }, money(profit.grossProfitTotal)),
    el('td', { class: 'align-end' }, money(-profit.directExpensesTotal)),
    el('td', { class: 'align-end' }, money(profit.contributionTotal)),
    el('td', { class: 'align-end' }, money(-profit.allocatedTotal)),
    el('td', { class: 'align-end' }, el('strong', {}, money(profit.companyNetProfit)))));
  table.appendChild(tbody);
  node.appendChild(table);
  if (profit.unallocatedShared > 0) {
    node.appendChild(el('p', { class: 'banner banner--warning' }, t('reports.unallocatedNote', { amount: money(profit.unallocatedShared) })));
  }
  node.appendChild(el('p', { class: 'muted' }, t('reports.basis.accrual')));
  return { id: 'incomeStatement', columns: [], rows: [], totals: {}, node, profit };
}

function exportCsv(report, filename) {
  if (!report.columns || !report.rows) {
    toast(t('reports.noExport'), { tone: 'warning' });
    return;
  }
  const header = report.columns.map((column) => t(column.labelKey));
  const lines = [header.join(',')];
  for (const row of report.rows) {
    lines.push(report.columns.map((column) => {
      const value = row[column.key];
      if (value === null || value === undefined) return '';
      const text = String(value).replace(/"/g, '""');
      return `"${text}"`;
    }).join(','));
  }
  const csv = `\uFEFF${lines.join('\r\n')}`;
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  toast(t('reports.exported'), { tone: 'success' });
}

function printReport(report, title, range) {
  const wrapper = el('div', { class: 'print-sheet' });
  wrapper.appendChild(el('h2', { class: 'print-sheet__title' }, title));
  wrapper.appendChild(el('p', {}, `${fmtDate(range.from)} - ${fmtDate(range.to)}`));
  if (report.columns && report.columns.length) {
    const table = el('table', { class: 'print-table' });
    table.appendChild(el('thead', {}, el('tr', {}, report.columns.map((column) => el('th', {}, t(column.labelKey))))));
    const tbody = el('tbody');
    for (const row of report.rows) {
      tbody.appendChild(el('tr', {}, report.columns.map((column) => {
        const value = row[column.key];
        if (column.type === 'money') return el('td', {}, money(value || 0));
        if (column.type === 'qty') return el('td', {}, qty(value || 0));
        if (column.type === 'date') return el('td', {}, value ? fmtDate(value) : '');
        return el('td', {}, value === null || value === undefined ? '' : String(value));
      })));
    }
    table.appendChild(tbody);
    wrapper.appendChild(table);
  }
  printBlock(wrapper, title);
}
