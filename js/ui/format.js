// Formatting for display only. Storage stays integer piasters and qty3.

import { formatMoney, toArabicDigits, toWesternDigits } from '../domain/money.js';
import { formatQty, qty3ToPlain } from '../domain/qty.js';
import { t, messages } from '../i18n/ar.js';

let digitStyle = 'western';

export function setDigitStyle(style) {
  digitStyle = style === 'arabic' ? 'arabic' : 'western';
}

export function getDigitStyle() {
  return digitStyle;
}

export function digits(text) {
  return digitStyle === 'arabic' ? toArabicDigits(String(text)) : String(text);
}

export function money(piasters, options = {}) {
  return formatMoney(piasters, { digits: digitStyle, ...options });
}

export function moneyWithSymbol(piasters) {
  return `${money(piasters)} ${digits(t('common.currency'))}`;
}

export function qty(qty3, unit) {
  return formatQty(qty3, { digits: digitStyle, unit: unit || '' }).trim();
}

export function qtyPlain(qty3) {
  return digits(qty3ToPlain(qty3));
}

export function percent(basisPoints) {
  if (!basisPoints && basisPoints !== 0) return digits('0%');
  const value = basisPoints / 100;
  const text = Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  return digits(`${text}%`);
}

export function date(iso) {
  const text = String(iso || '').slice(0, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return text ? digits(text) : '';
  return digits(`${match[3]}/${match[2]}/${match[1]}`);
}

export function dateTime(iso) {
  const text = String(iso || '');
  if (!text) return '';
  const day = date(text.slice(0, 10));
  const time = text.length > 11 ? digits(text.slice(11, 16)) : '';
  return time ? `${day} ${time}` : day;
}

export function monthLabel(monthKey) {
  const names = messages.months;
  const [year, month] = String(monthKey || '').split('-');
  const index = Number(month) - 1;
  if (!names[index]) return digits(monthKey || '');
  return `${names[index]} ${digits(year)}`;
}

export function number(value) {
  return digits(String(value));
}

/** dd/mm/yyyy for a date field, in the digit style the owner chose. */
export function dateTextFromIso(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!match) return '';
  return digits(`${match[3]}/${match[2]}/${match[1]}`);
}

/** '13/12/2026' or '١٣/١٢/٢٠٢٦' -> '2026-12-13'; null when the date is not real. */
export function parseDateText(text) {
  const clean = toWesternDigits(String(text || '')).replace(/[^0-9]/g, '');
  if (clean.length !== 8) return null;
  const day = Number(clean.slice(0, 2));
  const month = Number(clean.slice(2, 4));
  const year = Number(clean.slice(4, 8));
  if (day < 1 || month < 1 || month > 12 || year < 1900 || year > 2200) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Groups typed digits into dd/mm/yyyy as far as they go. */
export function groupDateDigits(clean) {
  if (clean.length <= 2) return clean;
  if (clean.length <= 4) return `${clean.slice(0, 2)}/${clean.slice(2)}`;
  return `${clean.slice(0, 2)}/${clean.slice(2, 4)}/${clean.slice(4, 8)}`;
}

export function today() {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

export function addDays(isoDate, days) {
  const base = new Date(`${isoDate}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

export function startOfMonth(isoDate) {
  return `${String(isoDate).slice(0, 7)}-01`;
}

export function endOfMonth(isoDate) {
  const [year, month] = String(isoDate).split('-').map(Number);
  const last = new Date(Date.UTC(year, month, 0));
  return last.toISOString().slice(0, 10);
}

export function balanceWords(amount, role) {
  const value = Math.trunc(amount || 0);
  if (value === 0) return { key: 'common.balanced', tone: 'neutral', amount: 0 };
  if (role === 'supplier') {
    return value > 0 ? { key: 'common.weOwe', tone: 'negative', amount: value } : { key: 'common.theyOwe', tone: 'positive', amount: -value };
  }
  return value > 0 ? { key: 'common.theyOwe', tone: 'negative', amount: value } : { key: 'common.weOwe', tone: 'positive', amount: -value };
}
