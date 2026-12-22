// One place that turns a screen's rows into an .xlsx: the same columns, the same numbers,
// with the company title block on top. Lists export what the screen shows, in full.

import { t } from '../i18n/ar.js';
import { buildWorkbook, excelDate } from './xlsx.js';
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
  if (value.type) return value;
  // an empty cell stays empty: it must not become a zero in the spreadsheet
  if (value.value === '' || value.value === null || value.value === undefined) return { value: '', type: 'text' };
  // money arrives in piasters like everywhere else in the app and leaves as pounds
  if (column.type === 'money') return { value: Number(value.value || 0) / 100, type: 'number' };
  if (column.type === 'number') return { value: Number(value.value || 0), type: 'number' };
  if (column.type === 'qty') return { value: Number(value.value || 0) / 1000, type: 'number' };
  if (column.type === 'date' && value.value) {
    const serial = typeof value.value === 'number' ? value.value : excelDate(value.value);
    return serial === null ? { value: String(value.value), type: 'text' } : { value: serial, type: 'date' };
  }
  return { value: value.value === null || value.value === undefined ? '' : String(value.value), type: 'text' };
}

export function exportExcel({ fileName, title, period, columns, rows, totals, settings }) {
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
      type: column.type === 'money' || column.type === 'number' || column.type === 'qty' ? 'number' : column.type === 'date' ? 'date' : 'text',
    })),
    rows: rows.map((row) => row.map((cell, index) => toCell(cell, columns[index]))),
    totals: totals ? totals.map((cell, index) => toCell(cell, columns[index])) : null,
  };
  const bytes = buildWorkbook({ sheets: [sheet], title });
  downloadBytes(bytes, fileName, XLSX_MIME);
  toast(t('documents.downloaded'), { tone: 'success' });
  return bytes;
}
