// Reports: an accordion of reports with a period filter, CSV export and print.

import {
  salesAndPurchasesReport, itemProfitabilityReport, partyProfitabilityReport, agingReport, partySummaryReport,
  supplierDuesReport, treasuryMovementReport, expensesByCategoryReport, stockValuationReport,
  slowMovingReport, nearExpiryReport, itemsWithoutCostReport, auditReport,
  chequesReport, incomeStatementReport as buildIncomeStatement, todaySummaryReport, itemHistoryReport,
  supplierPurchasesSummaryReport, supplierPurchasesDefaultRange,
} from '../../domain/reports.js';
import { can, canAny } from '../../auth/permissions.js';
import { t } from '../../i18n/ar.js';
import { buildLinesPlan } from '../../docs/documents.js';
import { openDocumentPreview } from '../../docs/preview.js';
import { ensureDocumentFonts } from '../../docs/canvas.js';
import { reportFileName, itemHistoryFileName } from '../../docs/files.js';
import { summaryExcelRow, summaryCsvRow } from '../../docs/exports.js';
import { buildWorkbook, excelDate, excelDateTime } from '../../docs/xlsx.js';
import { money, qty, date as fmtDate, dateTime, digits, today, startOfMonth, endOfMonth, monthLabel } from '../format.js';
import { el, frag, clear, pageHeader, card, button, field, textInput, emptyState, accordion, dataTable, periodRange, segmented, dateInput, searchSelect } from '../components.js';
import { itemDisplayName } from '../../config/divisions.js';
import { toast } from '../toast.js';
import { navigate } from '../../router.js';
import { csvCell, csvText, exportText } from '../../docs/csv.js';

export { csvCell, exportText };

const REPORT_LIST = [
  { id: 'todaySummary', titleKey: 'reports.titles.todaySummary', needsCost: false },
  { id: 'sales', titleKey: 'reports.titles.sales', needsCost: false },
  { id: 'purchases', titleKey: 'reports.titles.purchases', needsCost: false },
  { id: 'supplierPurchases', titleKey: 'reports.titles.supplierPurchases', needsCost: false },
  { id: 'itemProfitability', titleKey: 'reports.titles.itemProfitability', needsCost: true },
  { id: 'itemHistory', titleKey: 'reports.titles.itemHistory', needsCost: false },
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

/**
 * H2 — cheques report direction + split totals, old shape and new shape.
 *
 * The old domain report had no direction column and one combined total
 * (incoming 10,000 + outgoing 8,000 printed «الإجمالي 18,000»); the direction
 * lived only on the payment each row points at (paymentId). The new domain
 * shape may carry a direction column/row value and split totals
 * (amountIn/amountOut, in/out, totalsByDirection, …). Either way the screen,
 * print, CSV and Excel show وارد/صادر per row and «إجمالي الوارد» /
 * «إجمالي الصادر» separately — never the combined figure.
 */
const DIRECTION_KEYS = ['direction', 'directionLabel', 'chequeDirection'];

function canonicalDirection(value) {
  if (value === null || value === undefined || value === '') return '';
  const text = String(value).trim();
  if (text === 'in' || text === 'incoming' || text === t('round61.in') || text.endsWith('.in')) return 'in';
  if (text === 'out' || text === 'outgoing' || text === t('round61.out') || text.endsWith('.out')) return 'out';
  return '';
}

function splitTotalValue(source, keys) {
  if (!source || typeof source !== 'object') return undefined;
  for (const key of keys) {
    const raw = source[key];
    if (raw === null || raw === undefined) continue;
    const value = typeof raw === 'object'
      ? (raw.amount !== undefined ? raw.amount : raw.total !== undefined ? raw.total : raw.value)
      : raw;
    if (value !== null && value !== undefined && Number.isFinite(Number(value))) return Number(value);
  }
  return undefined;
}

export function normalizeChequesReport(report, payments = []) {
  if (!report || report.id !== 'cheques') return report;
  const paymentById = new Map((payments || []).map((payment) => [payment.id, payment]));
  const columns = (report.columns || []).map((column) => ({ ...column }));
  let directionColumn = columns.find((column) => DIRECTION_KEYS.includes(column.key));
  const rows = (report.rows || []).map((row) => {
    const payment = paymentById.get(row.paymentId);
    const direction = canonicalDirection(row.direction)
      || canonicalDirection(row.directionLabel)
      || canonicalDirection(row.chequeDirection)
      || canonicalDirection(payment && payment.direction)
      || (row.role === 'supplier' || (payment && payment.role === 'supplier') ? 'out'
        : row.role === 'customer' || (payment && payment.role === 'customer') ? 'in' : '');
    const next = { ...row, direction };
    if (directionColumn) next[directionColumn.key] = direction;
    return next;
  });
  if (!directionColumn && rows.some((row) => row.direction)) {
    directionColumn = { key: 'direction', labelKey: 'payments.direction', type: 'text' };
    const partyAt = columns.findIndex((column) => column.key === 'party');
    columns.splice(partyAt >= 0 ? partyAt + 1 : Math.min(1, columns.length), 0, directionColumn);
  }
  if (directionColumn
    && (!directionColumn.labelKey || t(directionColumn.labelKey) === directionColumn.labelKey)) {
    directionColumn.labelKey = 'payments.direction';
  }
  // Split totals: the domain's own split wins when it sends one; otherwise
  // sum the live rows per direction (bounced/cancelled print for the record
  // but are not money in hand or owed — the domain's one-total rule).
  const totals = { ...(report.totals || {}) };
  const nested = [totals.totalsByDirection, report.meta && report.meta.totalsByDirection,
    report.meta && report.meta.totals];
  let amountIn = splitTotalValue(totals, ['amountIn', 'inAmount', 'inflow', 'incoming', 'received', 'in']);
  let amountOut = splitTotalValue(totals, ['amountOut', 'outAmount', 'outflow', 'outgoing', 'issued', 'out']);
  for (const source of nested) {
    if (amountIn === undefined) amountIn = splitTotalValue(source, ['amountIn', 'inAmount', 'inflow', 'incoming', 'received', 'in']);
    if (amountOut === undefined) amountOut = splitTotalValue(source, ['amountOut', 'outAmount', 'outflow', 'outgoing', 'issued', 'out']);
  }
  if ((amountIn === undefined || amountOut === undefined) && rows.some((row) => row.direction)) {
    let computedIn = 0;
    let computedOut = 0;
    for (const row of rows) {
      const status = String(row.status || '');
      if (status === 'bounced' || status === 'cancelled'
        || status.endsWith('.bounced') || status.endsWith('.cancelled')) continue;
      if (row.direction === 'in') computedIn += Math.trunc(row.amount || 0);
      else if (row.direction === 'out') computedOut += Math.trunc(row.amount || 0);
    }
    if (amountIn === undefined) amountIn = computedIn;
    if (amountOut === undefined) amountOut = computedOut;
  }
  if (amountIn !== undefined && amountOut !== undefined) {
    totals.amountIn = amountIn;
    totals.amountOut = amountOut;
  }
  return { ...report, columns, rows, totals };
}

/** The split cheque totals when present: [{ label, amount }] وارد then صادر. */
function chequeSplitTotals(report) {
  const totals = report && report.totals;
  if (!totals || totals.amountIn === undefined || totals.amountOut === undefined) return null;
  return [
    { label: t('round61.totalIn'), direction: t('round61.in'), code: 'in', amount: totals.amountIn },
    { label: t('round61.totalOut'), direction: t('round61.out'), code: 'out', amount: totals.amountOut },
  ];
}

/** Split cheque totals as Excel footer cells: وارد lands in the inflow
 * column and صادر in the outflow column, never a copy in «المبلغ» that a
 * column sum would count twice. Amounts leave as pounds, like every cell. */
export function chequeSplitExportCells(report) {
  const split = chequeSplitTotals(report);
  if (!split) return null;
  return split.map((line) => report.columns.map((column, index) => {
    if (index === 0) return { value: line.label, type: 'text' };
    if (DIRECTION_KEYS.includes(column.key)) return { value: line.direction, type: 'text' };
    if (column.key === 'inflow' && line.code === 'in') return { value: Number(line.amount || 0) / 100, type: 'number' };
    if (column.key === 'outflow' && line.code === 'out') return { value: Number(line.amount || 0) / 100, type: 'number' };
    // An old-shape report has no inflow/outflow columns: «المبلغ» is the
    // only money column there, so the split total has nowhere else to go.
    if (column.key === 'amount'
      && !report.columns.some((entry) => entry.key === 'inflow' || entry.key === 'outflow')) {
      return { value: Number(line.amount || 0) / 100, type: 'number' };
    }
    return '';
  }));
}

export async function render(ctx) {
  const { store, route, container } = ctx;
  const division = route.division;
  const dataset = await store.loadDataset();
  const derived = await store.derived();
  const settings = await store.settings();
  const chequeOptions = { chequeBalanceAt: settings.private.chequeBalanceAt };
  const state = { openId: null, period: 'month', from: '', to: '', itemHistoryItemId: '', supplierPurchasesId: '', supplierFrom: '', supplierTo: '' };
  const bodyNode = el('div', { class: 'stack' });

  // In المجمّع the cost columns show when the user may see cost in any division,
  // not only in chicks.
  const canSeeCost = division === 'consolidated'
    ? canAny('viewCostProfit')
    : can('viewCostProfit', division);
  // userNames lives in meta now; a legacy settings copy still counts underneath it
  const userNames = {
    ...(settings.private.userNames || {}),
    ...((await store.getMeta('userNames', null)) || {}),
  };

  function range() {
    return periodRange(state.period, state.from, state.to);
  }

  function supplierPool() {
    return dataset.parties
      .filter((party) => party.isSupplier && !party.deletedAt)
      .filter((party) => division === 'consolidated' || party.division === division
        || dataset.documents.some((document) => document.partyId === party.id
          && document.type === 'purchase' && document.division === division))
      .slice()
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  function currentSupplier() {
    const pool = supplierPool();
    return pool.find((party) => party.id === state.supplierPurchasesId) || pool[0] || null;
  }

  // Default period: from the first purchase from this supplier to today;
  // the two date fields in the report body let him narrow it freely.
  function supplierRange() {
    const supplier = currentSupplier();
    const fallback = supplierPurchasesDefaultRange({
      documents: dataset.documents, supplierId: supplier ? supplier.id : '', division, today: today(),
    });
    return { from: state.supplierFrom || fallback.from, to: state.supplierTo || fallback.to };
  }

  // The period a report actually covers, for its subtitle/filename/Excel title:
  // today summary is today, aging/dues/expiry are as-of, snapshots are now.
  function effectivePeriod(id) {
    const r = range();
    if (id === 'todaySummary') return { from: today(), to: today(), label: fmtDate(today()) };
    if (['customerAging', 'supplierAging', 'supplierDues', 'slowMoving', 'nearExpiry'].includes(id)) {
      const asOf = r.to && r.to < today() ? r.to : today();
      return { from: r.from, to: asOf, label: t('reports.asOfSummary', { to: fmtDate(asOf) }) };
    }
    if (id === 'itemHistory') {
      return { from: '', to: today(), label: t('reports.itemHistoryAll') };
    }
    if (id === 'supplierPurchases') {
      const r2 = supplierRange();
      return { from: r2.from, to: r2.to, label: t('reports.rangeSummary', { from: fmtDate(r2.from), to: fmtDate(r2.to) }) };
    }
    if (['stockValuation', 'itemsWithoutCost', 'cheques'].includes(id)) {
      return { from: r.from, to: r.to, label: t('reports.snapshotNow') };
    }
    return { from: r.from, to: r.to, label: t('reports.rangeSummary', { from: fmtDate(r.from), to: fmtDate(r.to) }) };
  }

  function buildReport(id) {
    const r = range();
    // «حتى» for aging/dues/expiry is today, never the period end: with the month
    // filter r.to is month-end, which made a due date 29 days away read as 19.
    // A past custom range still reports as of its own end.
    const asOf = r.to && r.to < today() ? r.to : today();
    switch (id) {
      case 'sales':
        return salesAndPurchasesReport({ documents: dataset.documents, range: r, division, type: 'sale', parties: dataset.parties, mixedDivisions: division === 'consolidated' });
      case 'purchases':
        return salesAndPurchasesReport({ documents: dataset.documents, range: r, division, type: 'purchase', parties: dataset.parties, mixedDivisions: division === 'consolidated' });
      case 'supplierPurchases':
        return supplierPurchasesSummaryReport({
          supplier: currentSupplier(), items: dataset.items, documents: dataset.documents,
          range: supplierRange(), division,
        });
      case 'itemProfitability':
        return itemProfitabilityReport({ items: dataset.items, documents: dataset.documents, docCosts: derived.stock.docCosts, range: r, division });
      case 'itemHistory': {
        const pool = dataset.items.filter((item) => division === 'consolidated' || item.division === division).slice().sort((a, b) => itemDisplayName(a).localeCompare(itemDisplayName(b)));
        const item = pool.find((entry) => entry.id === state.itemHistoryItemId) || pool[0] || null;
        return itemHistoryReport({ item, documents: dataset.documents, parties: dataset.parties, docCosts: derived.stock.docCosts });
      }
      case 'customerProfitability':
        return partyProfitabilityReport({ parties: dataset.parties, documents: dataset.documents, docCosts: derived.stock.docCosts, items: dataset.items, range: r, division, role: 'customer' });
      case 'supplierProfitability':
        return partyProfitabilityReport({ parties: dataset.parties, documents: dataset.documents, docCosts: derived.stock.docCosts, items: dataset.items, range: r, division, role: 'supplier' });
      case 'customerSummary':
        return partySummaryReport({ parties: dataset.parties, documents: dataset.documents, payments: dataset.payments, openingBalances: dataset.openingBalances, items: dataset.items, range: r, division, role: 'customer', options: chequeOptions });
      case 'supplierSummary':
        return partySummaryReport({ parties: dataset.parties, documents: dataset.documents, payments: dataset.payments, openingBalances: dataset.openingBalances, items: dataset.items, range: r, division, role: 'supplier', options: chequeOptions });
      case 'customerAging':
        return agingReport({ parties: dataset.parties, documents: dataset.documents, payments: dataset.payments, openingBalances: dataset.openingBalances, items: dataset.items, role: 'customer', asOf, division, options: chequeOptions });
      case 'supplierAging':
        return agingReport({ parties: dataset.parties, documents: dataset.documents, payments: dataset.payments, openingBalances: dataset.openingBalances, items: dataset.items, role: 'supplier', asOf, division, options: chequeOptions });
      case 'supplierDues':
        return supplierDuesReport({ parties: dataset.parties, documents: dataset.documents, payments: dataset.payments, openingBalances: dataset.openingBalances, items: dataset.items, asOf, division, options: chequeOptions });
      case 'treasury':
        return treasuryMovementReport({ accounts: dataset.accounts, accountBalances: derived.accountBalances.accounts, range: r, division });
      case 'expenses':
        return expensesByCategoryReport({ expenses: dataset.expenses, range: r, division });
      case 'stockValuation':
        return stockValuationReport({ items: dataset.items, itemState: derived.stock.itemState, division, includeCost: canSeeCost });
      case 'slowMoving':
        return slowMovingReport({ items: dataset.items, documents: dataset.documents, itemState: derived.stock.itemState, division, asOf, days: 60 });
      case 'nearExpiry':
        return nearExpiryReport({ items: dataset.items, documents: dataset.documents, expiry: derived.stock.expiry, asOf, division, thresholds: settings.private.nearExpiryThresholds });
      case 'cheques':
        return normalizeChequesReport(chequesReport({ payments: dataset.payments, parties: dataset.parties, division }), dataset.payments);
      case 'todaySummary':
        // «ملخص اليوم» reports today whatever the period selector says.
        return todaySummaryReport({
          items: dataset.items,
          documents: dataset.documents,
          payments: dataset.payments,
          accounts: dataset.accounts,
          accountBalances: derived.accountBalances,
          asOf: today(),
          division,
        });
      case 'itemsWithoutCost':
        return itemsWithoutCostReport({ items: dataset.items, division, itemState: derived.stock.itemState });
      case 'incomeStatement':
        return buildIncomeStatement({ documents: dataset.documents, docCosts: derived.stock.docCosts, expenses: dataset.expenses, items: dataset.items, range: r, division });
      case 'audit':
        return auditReport({
          auditLog: dataset.auditLog, range: r, division, userNames,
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
    if (id === 'itemHistory') {
      const pool = dataset.items
        .filter((item) => division === 'consolidated' || item.division === division)
        .slice()
        .sort((a, b) => itemDisplayName(a).localeCompare(itemDisplayName(b)));
      if (pool.length) {
        const current = pool.find((entry) => entry.id === state.itemHistoryItemId) || pool[0];
        wrapper.appendChild(field({
          label: t('reports.itemHistoryPick'),
          // Searchable picker, same pool and same default sort as the old
          // <select>: with hundreds of items a native dropdown is unusable
          // on the phone (F-21).
          control: searchSelect({
            items: pool.map((item) => ({
              value: item.id,
              label: itemDisplayName(item),
              sub: division === 'consolidated' ? t(`divisions.${item.division}`) : '',
            })),
            value: current.id,
            placeholder: t('documents.chooseItem'),
            title: t('reports.itemHistoryPick'),
            searchPlaceholder: t('items.searchPlaceholder'),
            onSelect: (value) => { state.itemHistoryItemId = value; renderBody(); },
          }).node,
        }));
      }
    }
    if (id === 'supplierPurchases') {
      const pool = supplierPool();
      const current = currentSupplier();
      if (pool.length && current) {
        wrapper.appendChild(field({
          label: t('reports.supplierPurchasesPick'),
          control: searchSelect({
            items: pool.map((party) => ({
              value: party.id,
              label: party.name,
              sub: division === 'consolidated' && party.division ? t(`divisions.${party.division}`) : '',
            })),
            value: current.id,
            placeholder: t('reports.supplierPurchasesPick'),
            title: t('reports.supplierPurchasesPick'),
            searchPlaceholder: t('items.searchPlaceholder'),
            onSelect: (value) => {
              state.supplierPurchasesId = value;
              state.supplierFrom = '';
              state.supplierTo = '';
              renderBody();
            },
          }).node,
        }));
        const r2 = supplierRange();
        wrapper.appendChild(el('div', { class: 'period-bar__row period-bar__row--dates' },
          field({
            label: t('common.from'),
            control: dateInput({
              value: r2.from, allowClear: true,
              onChange: (value, meta) => {
                if (meta && (meta.partial || (meta.cleared && !meta.blur && !meta.picker))) return; // still typing/clearing: never rebuild the field
                state.supplierFrom = value || ''; renderBody();
              },
            }),
          }),
          field({
            label: t('common.to'),
            control: dateInput({
              value: r2.to, allowClear: true,
              onChange: (value, meta) => {
                if (meta && (meta.partial || (meta.cleared && !meta.blur && !meta.picker))) return;
                state.supplierTo = value || ''; renderBody();
              },
            }),
          })));
      }
      wrapper.appendChild(el('p', { class: 'muted' }, t('reports.supplierPurchasesNote')));
    }
    if (report.meta && report.meta.basis) {
      wrapper.appendChild(el('p', { class: 'muted' }, t(`reports.basis.${report.meta.basis}`)));
    }
    if (report.meta && report.meta.opening !== undefined) {
      wrapper.appendChild(el('p', { class: 'muted' },
        t('reports.treasuryOpeningClosing', { opening: money(report.meta.opening), closing: money(report.meta.closing) })));
    }
    if (report.meta && report.meta.unallocatedCredit) {
      wrapper.appendChild(el('p', { class: 'muted' },
        t('reports.duesNetNote', { gross: money(report.meta.grossDue), credit: money(report.meta.unallocatedCredit) })));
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
          compact: id === 'itemHistory',
          tableClass: id === 'itemHistory' ? 'table--item-history' : null,
          footer: totalsAsRow
            ? columns.map((column, index) => ({
              key: column.key,
              content: index === 0
                ? el('strong', {}, t('common.total'))
                : (column.key === 'scope'
                  ? ''
                  // H2: never one combined cheque total in the footer either
                  : (column.key === 'amount' && chequeSplitTotals(report)
                    ? el('strong', {}, chequeSplitTotals(report)
                      .map((split) => `${split.label}: ${money(split.amount)}`).join(' · '))
                    : (report.totals[column.key] !== undefined
                      ? el('strong', {}, formatCell(
                        report.totals[column.key],
                        (report.columns.find((entry) => entry.key === column.key) || {}).type || 'money',
                      ))
                      : ''))),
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
        const split = chequeSplitTotals(report);
        for (const column of report.columns.filter((entry) => entry.total)) {
          // H2: the cheques amount total is two totals, وارد and صادر
          if (split && column.key === 'amount') {
            for (const line of split) {
              totalsRow.appendChild(el('div', { class: 'summary-row' },
                el('span', {}, line.label),
                el('strong', {}, money(line.amount))));
            }
            continue;
          }
          totalsRow.appendChild(el('div', { class: 'summary-row' },
            el('span', {}, t(column.labelKey)),
            el('strong', {}, formatCell(report.totals[column.key], column.type))));
        }
        wrapper.appendChild(totalsRow);
      }
    }
    if (report.meta && report.meta.summary && report.meta.summary.length) {
      const summaryBox = el('div', { class: 'totals-summary' });
      for (const line of report.meta.summary) {
        summaryBox.appendChild(el('div', { class: 'summary-row' },
          el('span', {}, t(line.labelKey)),
          el('strong', {}, line.money === null || line.money === undefined
            ? qty(line.qty3, line.unit)
            : `${qty(line.qty3, line.unit)} · ${money(line.money)}`)));
      }
      wrapper.appendChild(summaryBox);
    }
    wrapper.appendChild(el('div', { class: 'row-actions' },
      button({
        label: t('reports.exportCsv'),
        tone: 'ghost',
        onClick: () => exportCsv(report, id === 'itemHistory'
          ? itemHistoryFileName(report.meta && report.meta.itemName, today(), 'csv')
          : `${id}-${effectivePeriod(id).from}-${effectivePeriod(id).to}.csv`,
          report.meta && (report.meta.subjectName || report.meta.itemName) ? `${t(`reports.titles.${id}`)} — ${report.meta.subjectName || report.meta.itemName}` : ''),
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
  async function openReportDocument(id, report) {
    // The plan measures text with the real Cairo font; building it before the
    // font loads would measure with a fallback and wrap/overlap wrongly.
    await ensureDocumentFonts().catch(() => {});
    const title = t(`reports.titles.${id === 'incomeStatement' ? 'incomeStatement' : id}`);
    // Print-hidden columns (the cheques report's duplicated «المبلغ»,
    // CB-33) stay on screen/Excel/CSV and leave the A4 table, whose
    // remaining columns are sized to fit without overlapping.
    const printColumns = report.columns.filter((column) => !column.printHidden);
    const columns = printColumns.map((column) => ({
      key: column.key,
      // a printed header is one line inside a fixed column, so a wide report can carry a
      // shorter label there without changing what the screen shows
      label: t(column.printLabelKey || column.labelKey),
      width: column.printWidth || (column.type === 'money' || column.type === 'number' || column.type === 'qty' ? 1.6 : 2.4),
      align: column.printAlign || (column.type === 'text' ? 'left' : 'right'),
    }));
    const rows = report.rows.map((row) => {
      const cells = {};
      for (const column of printColumns) {
        cells[column.key] = column.key === 'scope' && row.scope
          ? t(`divisions.${row.scope}`)
          : formatCell(row[column.key], column.type, row, column);
      }
      return cells;
    });
    if (report.totals && Object.keys(report.totals).length) {
      const split = chequeSplitTotals(report);
      if (split) {
        // H2: two printed totals rows, وارد and صادر — never their sum
        for (const line of split) {
          const cells = {};
          printColumns.forEach((column, index) => {
            if (index === 0) cells[column.key] = line.label;
            else if (DIRECTION_KEYS.includes(column.key)) cells[column.key] = line.direction;
            else if (column.key === 'amount') cells[column.key] = money(line.amount);
            // «المبلغ» is print-hidden on the cheques report: the split
            // total lands in its own وارد/صادر column instead.
            else if (column.key === 'inflow' && line.direction === t('round61.in')) cells[column.key] = money(line.amount);
            else if (column.key === 'outflow' && line.direction === t('round61.out')) cells[column.key] = money(line.amount);
            else cells[column.key] = '';
          });
          rows.push(cells);
        }
      } else {
        const totalsCells = {};
        printColumns.forEach((column, index) => {
          if (index === 0) totalsCells[column.key] = t('common.total');
          else if (column.total) totalsCells[column.key] = formatCell(report.totals[column.key], column.type);
          else totalsCells[column.key] = '';
        });
        rows.push(totalsCells);
      }
    }
    const period = effectivePeriod(id);
    const notes = [];
    // Item history's subtitle (item + division + «كل الحركات…») is too long for
    // the header meta box and would run under the company name: the item and
    // division stay in the subtitle, the scope line moves to the notes.
    if (id === 'itemHistory') notes.push(period.label);
    if (report.meta && report.meta.basis) notes.push(t(`reports.basis.${report.meta.basis}`));
    if (report.meta && report.meta.opening !== undefined) {
      notes.push(t('reports.treasuryOpeningClosing', { opening: money(report.meta.opening), closing: money(report.meta.closing) }));
    }
    if (report.meta && report.meta.unallocatedCredit) {
      notes.push(t('reports.duesNetNote', { gross: money(report.meta.grossDue), credit: money(report.meta.unallocatedCredit) }));
    }
    if (report.meta && report.meta.summary) {
      for (const line of report.meta.summary) {
        notes.push(`${t(line.labelKey)}: ${qty(line.qty3, line.unit)}`
          + (line.money === null || line.money === undefined ? '' : ` · ${money(line.money)}`));
      }
    }
    const plan = buildLinesPlan({
      settings,
      // «تاريخ الصنف» carries nine columns: a slightly smaller print font and
      // tighter padding keep every column — expiry and stock balance last —
      // on the transaction's single line, inside the row.
      tableOptions: id === 'itemHistory'
        ? { size: 23, headerSize: 23, padding: 10, minRowHeight: 52, indexWidth: 0.4 }
        : id === 'cheques'
          // Ten printed columns incl. «م»: smaller font/padding so every
          // money column holds its amount on one line (CB-33).
          ? { size: 24, headerSize: 24, padding: 10, minRowHeight: 52, indexWidth: 0.45 }
          : null,
      title,
      subtitle: id === 'itemHistory'
        ? `${report.meta && report.meta.itemName ? `${report.meta.itemName} · ` : ''}${division === 'consolidated' ? t('common.allDivisions') : t(`divisions.${division}`)}`
        : `${report.meta && (report.meta.subjectName || report.meta.itemName) ? `${report.meta.subjectName || report.meta.itemName} · ` : ''}${division === 'consolidated' ? t('common.allDivisions') : t(`divisions.${division}`)} · ${period.label}`,
      columns,
      rows,
      notes,
    });
    return openDocumentPreview({
      plan,
      fileName: id === 'itemHistory'
        ? itemHistoryFileName(report.meta && report.meta.itemName, today(), 'pdf')
        : reportFileName(id, period.from, period.to, 'pdf'),
      xlsxName: id === 'itemHistory'
        ? itemHistoryFileName(report.meta && report.meta.itemName, today(), 'xlsx')
        : reportFileName(id, period.from, period.to, 'xlsx'),
      title,
      pdfOptions: { title, author: settings.public.businessName || t('app.printBrand') },
      shareText: `${title} · ${period.label}`,
      xlsx: () => {
        const sheet = {
          name: (title || t('reports.document')).slice(0, 31),
          titleBlock: {
            company: settings.public.businessName || t('app.printBrand'),
            title: report.meta && (report.meta.subjectName || report.meta.itemName) ? `${title} — ${report.meta.subjectName || report.meta.itemName}` : title,
            period: period.label,
            generated: fmtDate(today()),
          },
          columns: report.columns.map((column) => ({
            label: t(column.labelKey),
            width: column.type === 'money' || column.type === 'number' || column.type === 'qty' ? 15 : 24,
            type: column.type === 'money' || column.type === 'number' || column.type === 'qty' || column.type === 'percent'
              ? 'number'
              : (column.type === 'date' ? 'date' : column.type === 'datetime' ? 'datetime' : 'text'),
          })),
          rows: report.rows.map((row) => report.columns.map((column) => {
            const value = row[column.key];
            // a null figure (never sold, mixed-unit total) is '—', never 0
            if (value === null || value === undefined) return { value: '—', type: 'text' };
            // Money is stored in piasters, quantities in thousandths and percent
            // in basis points: Excel gets pounds / units / percent, not raw store.
            if (column.type === 'money') return { value: Number(value || 0) / 100, type: 'number' };
            if (column.type === 'number') return { value: Number(value || 0), type: 'number' };
            if (column.type === 'qty') {
              // Item history mixes طن/كيلو/شيكارة in one column and the balance
              // is a running figure: both print as text with their unit, so a
              // hand sum of the column can never mix units or double-count.
              if (report.id === 'item-history') {
                return { value: qty(value, column.unitKey ? row[column.unitKey] : row.unit), type: 'text' };
              }
              return { value: Number(value || 0) / 1000, type: 'number' };
            }
            if (column.type === 'percent') return { value: Number(value || 0) / 100, type: 'number' };
            // a real Excel date, not text that merely looks like one; a
            // datetime (audit log) keeps its LOCAL time beside the date,
            // exactly as the screen shows it — never the UTC day before.
            if (column.type === 'date') {
              return { value: value ? excelDate(value) : '', type: 'date' };
            }
            if (column.type === 'datetime') {
              return { value: value ? excelDateTime(value) : '', type: 'datetime' };
            }
            if (column.type === 'bool') {
              return { value: value === null || value === undefined ? '' : t(value ? 'common.yes' : 'common.no'), type: 'text' };
            }
            // the person's name, never a raw user id (audit rows already carry the
            // name from userNames; local-owner is named by exportText)
            if (column.key === 'user') {
              return { value: userNames[value] || exportText(column, value, row), type: 'text' };
            }
            return { value: exportText(column, value, row), type: 'text' };
          })),
          // H2: split cheque totals are appended as two rows below; the one
          // totals row would have to carry their combined sum.
          totals: report.totals && Object.keys(report.totals).length && !chequeSplitTotals(report)
            ? report.columns.map((column, index) => {
              // H17: the label is text even when column 0 is a date column
              if (index === 0) return { value: t('common.total'), type: 'text' };
              if (!column.total) return '';
              const value = report.totals[column.key];
              if (value === null || value === undefined) return '';
              if (column.type === 'money') return { value: Number(value || 0) / 100, type: 'number' };
              if (column.type === 'qty') return { value: Number(value || 0) / 1000, type: 'number' };
              if (column.type === 'percent') return { value: Number(value || 0) / 100, type: 'number' };
              return { value: Number(value || 0), type: 'number' };
            })
            : null,
        };
        // Totals/summary live in footerRows, BELOW the autoFilter range:
        // pushed into sheet.rows they were filtered and summed as if they
        // were data, counting every cheque/item movement twice.
        sheet.footerRows = [];
        // Item-history summary under the rows: the label (with the base unit)
        // in the date column, then the quantity and the money as real
        // numbers the client can sum and check, like every other figure.
        if (report.meta && report.meta.summary) {
          for (const line of report.meta.summary) {
            sheet.footerRows.push(summaryExcelRow(report.columns, line, t(line.labelKey)));
          }
        }
        // H2: «إجمالي الوارد» / «إجمالي الصادر» as their own footer rows,
        // each in its inflow/outflow column.
        const splitCells = chequeSplitExportCells(report);
        if (splitCells) sheet.footerRows.push(...splitCells);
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
        return qty(value, row && (column && column.unitKey ? row[column.unitKey] : row.unit));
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
        // H2: cheque direction reads وارد/صادر on screen and on paper
        if (column && DIRECTION_KEYS.includes(column.key)) {
          const direction = canonicalDirection(value);
          if (direction) return direction === 'in' ? t('round61.in') : t('round61.out');
        }
        if (column && ['status', 'group', 'label', 'docType'].includes(column.key) && String(value).indexOf('.') !== -1) {
          return t(String(value));
        }
        if (column && column.key === 'user') {
          return value === 'local-owner' ? t('users.owner') : String(value);
        }
        if (column && column.key === 'kind' && value) return t(`accounts.kinds.${value}`);
        if (column && column.key === 'party' && row && row.partyId) {
          return row.party || value;
        }
        return String(value);
    }
  }

  const periodSelector = el('div', { class: 'period-bar' });
  let periodSummaryNode = null;
  const SNAPSHOT_REPORTS = ['stockValuation', 'itemsWithoutCost', 'cheques', 'itemHistory', 'supplierPurchases'];

  function refreshPeriodSummary() {
    if (!periodSummaryNode) return;
    // an as-of report says «حتى تاريخ …», not a period it does not cover
    if (state.openId) {
      periodSummaryNode.textContent = effectivePeriod(state.openId).label;
      return;
    }
    const current = range();
    periodSummaryNode.textContent = t('reports.rangeSummary', { from: fmtDate(current.from), to: fmtDate(current.to) });
  }

  function renderPeriodControl() {
    const current = range();
    clear(periodSelector);
    if (state.openId === 'todaySummary') {
      periodSelector.appendChild(el('p', { class: 'muted' }, t('reports.todayOnly')));
      return;
    }
    // A snapshot report (stock valuation, items without cost, cheques) is a picture
    // of now: a period selector above it would promise a filter it does not apply.
    if (SNAPSHOT_REPORTS.includes(state.openId)) {
      periodSelector.appendChild(el('p', { class: 'muted' },
        state.openId === 'itemHistory' ? t('reports.itemHistoryAll')
          : state.openId === 'supplierPurchases' ? effectivePeriod('supplierPurchases').label
            : t('reports.snapshotNow')));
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
            onChange: (value, meta) => {
              if (meta && (meta.partial || (meta.cleared && !meta.blur && !meta.picker))) return;
              state.from = value || '';
              refreshPeriodSummary();
              renderBody();
            },
          }),
        }),
        field({
          label: t('common.to'),
          control: dateInput({
            value: state.to,
            allowClear: true,
            onChange: (value, meta) => {
              if (meta && (meta.partial || (meta.cleared && !meta.blur && !meta.picker))) return;
              state.to = value || '';
              refreshPeriodSummary();
              renderBody();
            },
          }),
        })));
    }
    periodSummaryNode = el('p', { class: 'period-bar__summary muted' },
      state.openId
        ? effectivePeriod(state.openId).label
        : t('reports.rangeSummary', { from: fmtDate(current.from), to: fmtDate(current.to) }));
    periodSelector.appendChild(periodSummaryNode);
  }

  container.appendChild(pageHeader({
    title: t('nav.reports'),
    subtitle: division === 'consolidated' ? t('common.allDivisions') : t(`divisions.${division}`),
    actions: can('manageSettings')
      ? button({ label: t('integrity.title'), tone: 'ghost', onClick: () => navigate(division, 'integrity') })
      : null,
  }));
  renderPeriodControl();
  container.appendChild(periodSelector);
  container.appendChild(bodyNode);
  renderBody();
}

function exportCsv(report, filename, heading = '') {
  if (!report.columns || !report.rows) {
    toast(t('reports.noExport'), { tone: 'warning' });
    return;
  }
  const header = report.columns.map((column) => csvText(t(column.labelKey)));
  const lines = heading ? [csvText(heading), header.join(',')] : [header.join(',')];
  for (const row of report.rows) {
    lines.push(report.columns.map((column) => {
      // Item history: quantity and stock balance carry their unit as text
      // (طن/كيلو/شيكارة), exactly as on screen and in Excel.
      if (report.id === 'item-history' && column.type === 'qty'
        && row[column.key] !== null && row[column.key] !== undefined) {
        return csvText(qty(row[column.key], column.unitKey ? row[column.unitKey] : row.unit));
      }
      return column.type === 'bool'
        ? csvText(row[column.key] === null || row[column.key] === undefined ? '' : t(row[column.key] ? 'common.yes' : 'common.no'))
        : csvCell(column, row[column.key], row);
    }).join(','));
  }
  // Every report with totals on screen ends its CSV with the same totals row,
  // under the same label as print and Excel. H2: cheques end with two rows,
  // «إجمالي الوارد» and «إجمالي الصادر», never their combined sum.
  const split = chequeSplitTotals(report);
  const hasSummary = Boolean(report.meta && report.meta.summary && report.meta.summary.length);
  if (split || hasSummary || (report.totals && Object.keys(report.totals).length)) {
    // A blank line ends the data block: opened in Excel, the totals below
    // are not swept into the filter/sum range of the rows above them.
    lines.push('');
  }
  if (split) {
    for (const line of split) {
      lines.push(report.columns.map((column, index) => {
        if (index === 0) return csvText(line.label);
        if (DIRECTION_KEYS.includes(column.key)) return csvText(line.direction);
        if (column.key === 'inflow' && line.direction === t('round61.in')) return csvCell(column, line.amount);
        if (column.key === 'outflow' && line.direction === t('round61.out')) return csvCell(column, line.amount);
        if (column.key === 'amount'
          && !report.columns.some((entry) => entry.key === 'inflow' || entry.key === 'outflow')) {
          return csvCell(column, line.amount);
        }
        return '';
      }).join(','));
    }
  } else if (report.totals && Object.keys(report.totals).length) {
    lines.push(report.columns.map((column, index) => {
      if (index === 0) return csvText(t('common.total'));
      if (!column.total) return '';
      return csvCell(column, report.totals[column.key]);
    }).join(','));
  }
  if (report.meta && report.meta.summary) {
    // Summary lines carry real numbers, like Excel: the unit rides in the
    // label and the quantity/money cells stay summable.
    for (const line of report.meta.summary) {
      lines.push(summaryCsvRow(report.columns, line, t(line.labelKey)).join(','));
    }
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

