import { formatMoney, toArabicIndic } from '../domain/money.js';
import { formatQty } from '../domain/qty.js';
import { ar } from '../i18n/ar.js';

let digitStyle = 'western';
export function setDigitStyle(s) { digitStyle = s; }
const conv = (s) => (digitStyle === 'arabic' ? toArabicIndic(s) : s);
export function money(piasters) { return conv(formatMoney(piasters || 0)); }
export function moneyEgp(piasters) { return `${money(piasters)} ${ar.egp}`; }
export function qty(qty3) { return conv(formatQty(qty3 || 0)); }
export function dateAr(isoDate) {
  if (!isoDate) return '';
  const [y, m, d] = isoDate.slice(0, 10).split('-');
  return conv(`${d}/${m}/${y}`);
}
export function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
export function balanceLabel(balance, role) {
  // customer positive = عليه (owes us); supplier positive = له (we owe him)
  if (balance === 0) return `<span class="chip">${ar.settled}</span>`;
  if (role === 'customer') {
    return balance > 0
      ? `<span class="chip bad">${ar.owesUs} <span class="num">${money(balance)}</span></span>`
      : `<span class="chip">${ar.weOwe} <span class="num">${money(-balance)}</span></span>`;
  }
  return balance > 0
    ? `<span class="chip warn">${ar.weOwe} <span class="num">${money(balance)}</span></span>`
    : `<span class="chip">${ar.owesUs} <span class="num">${money(-balance)}</span></span>`;
}
export function deltaHtml(current, previous) {
  if (!previous) return '';
  const diff = current - previous;
  const pct = Math.round((diff / Math.abs(previous)) * 100);
  const cls = diff >= 0 ? 'positive' : 'negative';
  const arrow = diff >= 0 ? '▲' : '▼';
  return `<div class="delta ${cls}">${arrow} ${conv(String(Math.abs(pct)))}٪ ${ar.vsPrevious}</div>`;
}
export function periodRange(period, customFrom, customTo) {
  const now = new Date();
  const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const today = fmt(now);
  if (period === 'today') return { from: today, to: today };
  if (period === 'week') {
    const d = new Date(now.getTime() - 6 * 86400000);
    return { from: fmt(d), to: today };
  }
  if (period === 'custom' && customFrom && customTo) return { from: customFrom, to: customTo };
  const first = new Date(now.getFullYear(), now.getMonth(), 1);
  return { from: fmt(first), to: today };
}
export function previousRange(from, to) {
  const fromMs = Date.parse(from + 'T00:00:00Z');
  const toMs = Date.parse(to + 'T00:00:00Z');
  const len = toMs - fromMs;
  const fmt = (ms) => new Date(ms).toISOString().slice(0, 10);
  return { from: fmt(fromMs - len - 86400000), to: fmt(fromMs - 86400000) };
}
export function downloadCsv(filename, rows) {
  const csv = rows.map((r) => r.map((c) => {
    const s = String(c == null ? '' : c);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }).join(',')).join('\r\n');
  const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
