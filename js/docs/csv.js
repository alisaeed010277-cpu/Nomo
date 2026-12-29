// Report CSV cells: one definition for screen export and tests.

import { t } from '../i18n/ar.js';

/** A CSV text cell: quoted, so a comma or a quote in the value cannot break the row. */
export function csvText(value) {
  // A leading = + - @ (even after spaces/tabs, which Excel trims) would be read
  // by Excel as a formula even inside quotes.
  const text = /^[ \t\r\n]*[=+\-@]/.test(String(value)) ? `'${value}` : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

/** Keyed values (scope/status/group/label) export as their Arabic label. */
export function exportText(column, value, row) {
  if (value === null || value === undefined) return '';
  // Cheque direction (H2): 'in'/'out' — or a label key ending in .in/.out —
  // exports as وارد/صادر, never as the stored code. Arabic passes through.
  if (column && ['direction', 'directionLabel', 'chequeDirection'].includes(column.key)) {
    const text = String(value);
    if (text === 'in' || text === 'incoming' || text.endsWith('.in')) return 'وارد';
    if (text === 'out' || text === 'outgoing' || text.endsWith('.out')) return 'صادر';
    return text;
  }
  if (column && column.key === 'kind' && value) return t(`accounts.kinds.${value}`);
  if (column && column.key === 'scope' && value) return t(`divisions.${value}`);
  if (column && ['status', 'group', 'label', 'docType'].includes(column.key) && String(value).includes('.')) {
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
  if (column && column.type === 'datetime') {
    // Local date and time, as the screen and the Excel export read it —
    // never the raw UTC instant (previous day after midnight local).
    const instant = new Date(String(value));
    if (Number.isFinite(instant.getTime()) && /[T ]\d{2}:\d{2}/.test(String(value))) {
      const pad = (part) => String(part).padStart(2, '0');
      return csvText(`${pad(instant.getDate())}/${pad(instant.getMonth() + 1)}/${instant.getFullYear()} `
        + `${pad(instant.getHours())}:${pad(instant.getMinutes())}`);
    }
  }
  return csvText(exportText(column, value, row));
}

