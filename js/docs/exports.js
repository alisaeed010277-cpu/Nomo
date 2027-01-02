// One place that turns a screen's rows into an .xlsx: the same columns, the same numbers,
// with the company title block on top. Lists export what the screen shows, in full.

import { t } from '../i18n/ar.js';
import { buildWorkbook, excelDate, excelDateTime } from './xlsx.js';
import { csvCell, csvText } from './csv.js';
import { downloadBytes } from './canvas.js';
import { toast } from '../ui/toast.js';

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/**
 * options: { fileName, title, period, columns, rows, totals }
 * columns: [{ label, width, type: 'text'|'number'|'money'|'date'|'qty' }]
 * rows: array of arrays, cell = value or { value, type }
 */
/** One cell, converted the same way in the body and in the totals row. */
function toCell(cell, column = {}) {
  const value = cell && typeof cell === 'object' && 'value' in cell ? cell : { value: cell };
  // an empty cell stays empty: it must not become a zero in the spreadsheet
  if (value.value === '' || value.value === null || value.value === undefined) return { value: '', type: 'text' };
  // H17: a non-numeric string (the «الإجمالي» label in a date/money column) is
  // text, whatever type was claimed for it — never a numeric <v>, never a
  // silent 0. Date/datetime strings still convert below when untyped.
  if (typeof value.value === 'string'
    && (value.type === 'number' || value.type === 'date' || value.type === 'datetime'
      || ((column.type === 'money' || column.type === 'number' || column.type === 'qty')
        && !Number.isFinite(Number(value.value))))) {
    return { value: value.value, type: 'text' };
  }
  if (value.type) return value;
  // money arrives in piasters like everywhere else in the app and leaves as pounds
  if (column.type === 'money') return { value: Number(value.value || 0) / 100, type: 'number' };
  if (column.type === 'number') return { value: Number(value.value || 0), type: 'number' };
  if (column.type === 'qty') return { value: Number(value.value || 0) / 1000, type: 'number' };
  if (column.type === 'date' && value.value) {
    const serial = typeof value.value === 'number' ? value.value : excelDate(value.value);
    return serial === null ? { value: String(value.value), type: 'text' } : { value: serial, type: 'date' };
  }
  if (column.type === 'datetime' && value.value) {
    // Local date AND time, matching the screen (audit log export).
    const serial = typeof value.value === 'number' ? value.value : excelDateTime(value.value);
    return serial === null ? { value: String(value.value), type: 'text' } : { value: serial, type: 'datetime' };
  }
  return { value: value.value === null || value.value === undefined ? '' : String(value.value), type: 'text' };
}

/**
 * One «تاريخ الصنف» summary line (إجمالي المشتريات / المبيعات / المتبقي…) as a
 * spreadsheet row. The quantity and the money are real numbers — base units
 * and pounds — so the client can sum and check them like every other figure;
 * the unit rides in the label, since a bare number would not say شيكارة or
 * عبوة. A line with no quantity (إشعار خصم) or no money (المتبقي) leaves that
 * cell empty, never zero.
 */
function summaryLabel(line, label) {
  return line && line.qty3 !== null && line.qty3 !== undefined && line.unit
    ? `${label} (${line.unit})`
    : label;
}

export function summaryExcelRow(columns, line, label) {
  const cells = (columns || []).map(() => '');
  const qtyIndex = (columns || []).findIndex((column) => column.key === 'qty3');
  const totalIndex = (columns || []).findIndex((column) => column.key === 'total');
  // The label sits in the date column: force text, or the workbook writes it
  // as a date serial and Excel cannot open the file.
  if (cells.length) cells[0] = { value: summaryLabel(line, label), type: 'text' };
  if (qtyIndex >= 0 && line.qty3 !== null && line.qty3 !== undefined) {
    cells[qtyIndex] = { value: Number(line.qty3) / 1000, type: 'number' };
  }
  if (totalIndex >= 0 && line.money !== null && line.money !== undefined) {
    cells[totalIndex] = { value: Number(line.money) / 100, type: 'number' };
  }
  return cells;
}

/** The same summary line for CSV: unquoted numbers Excel reads as numbers. */
export function summaryCsvRow(columns, line, label) {
  const cells = (columns || []).map(() => '');
  const qtyIndex = (columns || []).findIndex((column) => column.key === 'qty3');
  const totalIndex = (columns || []).findIndex((column) => column.key === 'total');
  if (cells.length) cells[0] = csvText(summaryLabel(line, label));
  if (qtyIndex >= 0 && line.qty3 !== null && line.qty3 !== undefined) {
    cells[qtyIndex] = csvCell({ type: 'qty' }, line.qty3);
  }
  if (totalIndex >= 0 && line.money !== null && line.money !== undefined) {
    cells[totalIndex] = csvCell({ type: 'money' }, line.money);
  }
  return cells;
}

/**
 * Invoice-list export guard: a displayed «المتبقي» never goes below zero.
 * A linked return on a paid invoice left remaining -4,000 (and «المسدد»
 * 14,000 on a 10,000 invoice) in Excel, and the totals row netted that
 * customer's credit against another customer's 4,000 debt. Rows clamp at
 * zero, settled caps at the invoice total, and the totals are re-summed
 * from the clamped rows. Other exports (a party's credit balance) keep
 * their negatives: only a column actually labelled «المتبقي» is touched.
 */
export function clampRemainingExport(columns, rows, totals) {
  const remainingAt = (columns || []).findIndex((column) => column
    && (column.key === 'remaining' || column.label === t('documents.remaining')));
  if (remainingAt < 0) return { rows, totals };
  const settledAt = columns.findIndex((column) => column
    && (column.key === 'settled' || column.label === t('documents.settled')));
  const totalAt = columns.findIndex((column) => column
    && (column.key === 'total' || column.label === t('common.total')));
  const numeric = (value) => (value && typeof value === 'object' && 'value' in value
    ? Number(value.value) : Number(value));
  const clampedRows = (rows || []).map((row) => {
    const next = [...row];
    const remaining = numeric(next[remainingAt]);
    if (Number.isFinite(remaining)) next[remainingAt] = Math.max(0, remaining);
    if (settledAt >= 0 && totalAt >= 0) {
      const settled = numeric(next[settledAt]);
      const total = numeric(next[totalAt]);
      if (Number.isFinite(settled) && Number.isFinite(total)) {
        next[settledAt] = Math.min(settled, Math.max(0, total));
      }
    }
    return next;
  });
  let clampedTotals = totals;
  if (totals) {
    clampedTotals = [...totals];
    clampedTotals[remainingAt] = clampedRows
      .reduce((sum, row) => sum + (Number.isFinite(numeric(row[remainingAt])) ? numeric(row[remainingAt]) : 0), 0);
    if (settledAt >= 0) {
      clampedTotals[settledAt] = clampedRows
        .reduce((sum, row) => sum + (Number.isFinite(numeric(row[settledAt])) ? numeric(row[settledAt]) : 0), 0);
    }
  }
  return { rows: clampedRows, totals: clampedTotals };
}

export function exportExcel({ fileName, title, period, columns, rows, totals, settings }) {
  ({ rows, totals } = clampRemainingExport(columns, rows, totals));
  const sheet = {
    name: (title || t('reports.document')).slice(0, 31),
    titleBlock: {
      company: (settings && settings.public && settings.public.businessName) || 'المستقبل للدواجن والأعلاف',
      title,
      period,
      generated: new Date().toLocaleDateString('en-GB'),
    },
    columns: columns.map((column) => ({
      label: column.label,
      width: column.width || (column.type === 'text' ? 24 : 15),
      type: column.type === 'money' || column.type === 'number' || column.type === 'qty' ? 'number'
        : column.type === 'date' ? 'date' : column.type === 'datetime' ? 'datetime' : 'text',
    })),
    rows: rows.map((row) => row.map((cell, index) => toCell(cell, columns[index]))),
    totals: totals ? totals.map((cell, index) => toCell(cell, columns[index])) : null,
  };
  const bytes = buildWorkbook({ sheets: [sheet], title });
  downloadBytes(bytes, fileName, XLSX_MIME);
  toast(t('documents.downloaded'), { tone: 'success' });
  return bytes;
}
