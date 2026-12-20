// Reports: an accordion of reports with a period filter, CSV export and print.

import {
  salesAndPurchasesReport, itemProfitabilityReport, partyProfitabilityReport, agingReport, partySummaryReport,
  supplierDuesReport, treasuryMovementReport, expensesByCategoryReport, stockValuationReport,
  slowMovingReport, nearExpiryReport, itemsWithoutCostReport, auditReport,
  chequesReport, incomeStatementReport as buildIncomeStatement, todaySummaryReport,
} from '../../domain/reports.js';
import { can } from '../../auth/permissions.js';
import { t } from '../../i18n/ar.js';
import { buildLinesPlan } from '../../docs/documents.js';
import { openDocumentPreview } from '../../docs/preview.js';
import { reportFileName } from '../../docs/files.js';
import { buildWorkbook } from '../../docs/xlsx.js';
import { money, qty, date as fmtDate, dateTime, digits, today, startOfMonth, endOfMonth, monthLabel } from '../format.js';
import { el, frag, clear, pageHeader, card, button, field, textInput, emptyState, accordion, dataTable, periodRange, printBlock, segmented, dateInput } from '../components.js';
import { toast } from '../toast.js';

const REPORT_LIST = [
  { id: 'todaySummary', titleKey: 'reports.titles.todaySummary', needsCost: false },
  { id: 'sales', titleKey: 'reports.titles.sales', needsCost: false },
  { id: 'purchases', titleKey: 'reports.titles.purchases', needsCost: false },
  { id: 'itemProfitability', titleKey: 'reports.titles.itemProfitability', needsCost: true },
  { id: 'customerProfitability', titleKey: 'reports.titles.customerProfitability', needsCost: true },
  { id: 'supplierProfitability', titleKey: 'reports.titles.supplierProfitability', needsCost: true },
  { id: 'customerSummary', titleKey: 'reports.titles.customerSummary', needsCost: false },
  { id: 'supplierSummary', titleKey: 'reports.titles.supplierSummary', needsCost: false },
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
  { id: 'cheques', titleKey: 'reports.titles.cheques', needsCost: false },
  { id: 'audit', titleKey: 'reports.titles.audit', needsCost: false, ownerOnly: true },
];

export async function render(ctx) {
  const { store, route, container } = ctx;
  const division = route.division;
  const dataset = await store.loadDataset();
  const derived = await store.derived();
  const settings = await store.settings();
  const chequeOptions = { chequeBalanceAt: settings.private.chequeBalanceAt };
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
      case 'customerSummary':
        return partySummaryReport({ parties: dataset.parties, documents: dataset.documents, payments: dataset.payments, openingBalances: dataset.openingBalances, range: r, division, role: 'customer', options: chequeOptions });
      case 'supplierSummary':
        return partySummaryReport({ parties: dataset.parties, documents: dataset.documents, payments: dataset.payments, openingBalances: dataset.openingBalances, range: r, division, role: 'supplier', options: chequeOptions });
      case 'customerAging':
        return agingReport({ parties: dataset.parties, documents: dataset.documents, payments: dataset.payments, openingBalances: dataset.openingBalances, role: 'customer', asOf, division, options: chequeOptions });
      case 'supplierAging':
        return agingReport({ parties: dataset.parties, documents: dataset.documents, payments: dataset.payments, openingBalances: dataset.openingBalances, role: 'supplier', asOf, division, options: chequeOptions });
      case 'supplierDues':
        return supplierDuesReport({ parties: dataset.parties, documents: dataset.documents, payments: dataset.payments, openingBalances: dataset.openingBalances, asOf, division, options: chequeOptions });
      case 'treasury':
        return treasuryMovementReport({ accounts: dataset.accounts, accountBalances: derived.accountBalances.accounts, range: r, division });
      case 'expenses':
        return expensesByCategoryReport({ expenses: dataset.expenses, range: r, division });
      case 'stockValuation':
        return stockValuationReport({ items: dataset.items, itemState: derived.stock.itemState, division, includeCost: canSeeCost });
      case 'slowMoving':
        return slowMovingReport({ items: dataset.items, documents: dataset.documents, itemState: derived.stock.itemState, division, asOf, days: 60 });
      case 'nearExpiry':
        return nearExpiryReport({ items: dataset.items, expiry: derived.stock.expiry, asOf, division, thresholds: settings.private.nearExpiryThresholds });
      case 'cheques':
        return chequesReport({ payments: dataset.payments, parties: dataset.parties, division });
      case 'todaySummary':
        // «ملخص اليوم» reports today whatever the period selector says.
        return todaySummaryReport({
          documents: dataset.documents,
          payments: dataset.payments,
          accounts: dataset.accounts,
          accountBalances: derived.accountBalances,
          asOf: today(),
          division,
        });
      case 'itemsWithoutCost':
        return itemsWithoutCostReport({ items: dataset.items, division });
      case 'incomeStatement':
        return buildIncomeStatement({ documents: dataset.documents, docCosts: derived.stock.docCosts, expenses: dataset.expenses, range: r, division });
      case 'audit':
        return auditReport({
          auditLog: dataset.auditLog, range: r, division, userNames: settings.private.userNames || {},
        });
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
      .filter((report) => report.id !== 'treasury' || division === 'consolidated')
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
        renderPeriodControl();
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
    {
      const totalsAsRow = Boolean(report.totalsRow) && report.totals && Object.keys(report.totals).length;
      // A summary report keeps a real table on every screen: header row, one row per party,
      // totals as the last row, scrolling sideways on a phone. Every other report keeps the
      // app's phone cards, so the columns on screen match the printed page here only.
      const grid = totalsAsRow;
      const screenColumns = report.columns
        .filter((column) => !(grid && column.key === 'scope'))
        .map((column) => ({
          key: column.key,
          label: t(column.labelKey),
          align: column.type === 'money' || column.type === 'qty' || column.type === 'number' || column.type === 'percent' ? 'end' : null,
        }));
      const columns = grid ? screenColumns : report.columns.map((column) => ({ key: column.key, label: t(column.labelKey), align: column.type === 'money' || column.type === 'qty' || column.type === 'number' || column.type === 'percent' ? 'end' : null }));
      const rows = report.rows;
      wrapper.appendChild(rows.length
        ? dataTable({
          columns,
          rows,
          grid,
          footer: totalsAsRow
            ? columns.map((column, index) => ({
              key: column.key,
              content: index === 0
                ? el('strong', {}, t('common.total'))
                : (column.key === 'scope'
                  ? ''
                  : (report.totals[column.key] !== undefined ? el('strong', {}, formatCell(report.totals[column.key], 'money')) : '')),
            }))
            : null,
          renderCell: (row, column) => {
            if (grid && column.key === 'name') {
              return el('div', { class: 'cell-stack' },
                el('span', {}, row.name || ''),
                row.scope ? el('span', { class: 'muted' }, t(`divisions.${row.scope}`)) : null);
            }
            if (column.key === 'scope' && row.scope) return t(`divisions.${row.scope}`);
            const source = report.columns.find((entry) => entry.key === column.key);
            return formatCell(row[column.key], source ? source.type : 'text', row, source);
          },
        })
        : emptyState({ title: t('common.noData'), hint: t('reports.emptyHint') }));
      if (!totalsAsRow && report.totals && Object.keys(report.totals).length) {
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
        label: t('reports.document'),
        tone: 'ghost',
        onClick: () => openReportDocument(id, report),
      })));
    return wrapper;
  }

  /**
   * Any report as a document: the same lines the screen shows, on A4, ready to print,
   * share or send on WhatsApp. Values are formatted exactly as the table formats them.
   */
  function openReportDocument(id, report) {
    const title = t(`reports.titles.${id === 'incomeStatement' ? 'incomeStatement' : id}`);
    const columns = report.columns.map((column) => ({
      key: column.key,
      // a printed header is one line inside a fixed column, so a wide report can carry a
      // shorter label there without changing what the screen shows
      label: t(column.printLabelKey || column.labelKey),
      width: column.printWidth || (column.type === 'money' || column.type === 'number' || column.type === 'qty' ? 1.6 : 2.4),
      align: column.type === 'text' ? 'left' : 'right',
    }));
    const rows = report.rows.map((row) => {
      const cells = {};
      for (const column of report.columns) {
        cells[column.key] = column.key === 'scope' && row.scope
          ? t(`divisions.${row.scope}`)
          : formatCell(row[column.key], column.type, row, column);
      }
      return cells;
    });
    if (report.totalsRow && report.totals && Object.keys(report.totals).length) {
      const totalsCells = {};
      report.columns.forEach((column, index) => {
        if (index === 0) totalsCells[column.key] = t('common.total');
        else if (column.total) totalsCells[column.key] = formatCell(report.totals[column.key], column.type);
        else totalsCells[column.key] = '';
      });
      rows.push(totalsCells);
    }
    const plan = buildLinesPlan({
      settings,
      title,
      subtitle: `${division === 'consolidated' ? t('common.allDivisions') : t(`divisions.${division}`)} · ${range().from} - ${range().to}`,
      columns,
      rows,
      notes: report.meta && report.meta.basis ? [t(`reports.basis.${report.meta.basis}`)] : [],
    });
    return openDocumentPreview({
      plan,
      fileName: reportFileName(id, range().from, range().to, 'pdf'),
      xlsxName: reportFileName(id, range().from, range().to, 'xlsx'),
      title,
      pdfOptions: { title, author: settings.public.businessName || 'Nomo' },
      shareText: `${title} · ${range().from} - ${range().to}`,
      xlsx: () => {
        const sheet = {
          name: (title || t('reports.document')).slice(0, 31),
          titleBlock: {
            company: settings.public.businessName || t('app.name'),
            title,
            period: `${range().from} - ${range().to}`,
            generated: fmtDate(today()),
          },
          columns: report.columns.map((column) => ({
            label: t(column.labelKey),
            width: column.type === 'money' || column.type === 'number' || column.type === 'qty' ? 15 : 24,
            type: column.type === 'money' || column.type === 'number' || column.type === 'qty' ? 'number' : 'text',
          })),
          rows: report.rows.map((row) => report.columns.map((column) => {
            const value = row[column.key];
            // Money is stored in piasters, quantities in thousandths and percent
            // in basis points: Excel gets pounds / units / percent, not raw store.
            if (column.type === 'money') return { value: Number(value || 0) / 100, type: 'number' };
            if (column.type === 'number') return { value: Number(value || 0), type: 'number' };
            if (column.type === 'qty') return { value: Number(value || 0) / 1000, type: 'number' };
            if (column.type === 'percent') return { value: Number(value || 0) / 100, type: 'number' };
            return { value: exportText(column, value, row), type: 'text' };
          })),
          totals: report.totals && Object.keys(report.totals).length
            ? report.columns.map((column, index) => {
              if (index === 0) return t('common.total');
              if (!column.total) return '';
              const value = report.totals[column.key];
              if (column.type === 'money') return { value: Number(value || 0) / 100, type: 'number' };
              if (column.type === 'qty') return { value: Number(value || 0) / 1000, type: 'number' };
              if (column.type === 'percent') return { value: Number(value || 0) / 100, type: 'number' };
              return { value: Number(value || 0), type: 'number' };
            })
            : null,
        };
        return buildWorkbook({ sheets: [sheet], title });
      },
    });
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
      case 'month':
        return value ? digits(`${String(value).slice(5, 7)}/${String(value).slice(0, 4)}`) : '—';
      default:
        if (column && (column.key === 'status' || column.key === 'group' || column.key === 'label') && String(value).indexOf('.') !== -1) {
          return t(String(value));
        }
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
    if (state.openId === 'todaySummary') {
      periodSelector.appendChild(el('p', { class: 'muted' }, t('reports.todayOnly')));
      return;
    }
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

/** A CSV text cell: quoted, so a comma or a quote in the value cannot break the row. */
function csvText(value) {
  // A leading = + - @ would be read by Excel as a formula even inside quotes.
  const text = /^[=+\-@]/.test(String(value)) ? `'${value}` : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

/** Keyed values (scope/status/group/label) export as their Arabic label. */
export function exportText(column, value, row) {
  if (value === null || value === undefined) return '';
  if (column && column.key === 'scope' && value) return t(`divisions.${value}`);
  if (column && ['status', 'group', 'label'].includes(column.key) && String(value).includes('.')) {
    return t(String(value));
  }
  if (column && column.key === 'user' && value === 'local-owner') return t('users.owner');
  return String(value);
}

/**
 * A CSV value cell. A money column is written in pounds with two decimals and no thousands
 * separator and no currency sign: `-199742.18`. That is the one shape Excel reads as a real
 * number in every locale, so the client can still sum the column — a comma there would turn
 * the cell into text. Every other type keeps its stored value, exactly as before.
 */
export function csvCell(column, value, row) {
  if (value === null || value === undefined) return '';
  if (column && column.type === 'money') {
    const pounds = Number(value) / 100;
    return Number.isFinite(pounds) ? pounds.toFixed(2) : '';
  }
  if (column && column.type === 'qty') return String(Number(value) / 1000);
  if (column && column.type === 'percent') return (Number(value) / 100).toFixed(2);
  if (column && column.type === 'number') return String(Number(value));
  return csvText(exportText(column, value, row));
}

function exportCsv(report, filename) {
  if (!report.columns || !report.rows) {
    toast(t('reports.noExport'), { tone: 'warning' });
    return;
  }
  const header = report.columns.map((column) => t(column.labelKey));
  const lines = [header.join(',')];
  for (const row of report.rows) {
    lines.push(report.columns.map((column) => csvCell(column, row[column.key], row)).join(','));
  }
  // The two summary reports carry a totals row on screen, in print and in Excel, so the CSV
  // ends with the same row under the same label.
  if (report.totalsRow && report.totals) {
    lines.push(report.columns.map((column, index) => {
      if (index === 0) return csvText(t('common.total'));
      if (!column.total) return '';
      return csvCell(column, report.totals[column.key]);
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
