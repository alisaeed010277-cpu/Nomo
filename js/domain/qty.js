// Quantity: integer thousandths (qty3 = qty * 1000).
import { normalizeDigits, roundHalfUp } from './money.js';
export function parseQty(input) {
  const s = normalizeDigits(input).trim();
  if (s === '' || s === '-' || s === '.') return null;
  if (!/^-?\d*(\.\d{0,3})?$/.test(s)) return null;
  const neg = s.startsWith('-');
  const [intPart, decPart = ''] = s.replace('-', '').split('.');
  const v = parseInt(intPart || '0', 10) * 1000 + parseInt((decPart + '000').slice(0, 3) || '0', 10);
  return neg ? -v : v;
}
export function formatQty(qty3) {
  const neg = qty3 < 0;
  const abs = Math.abs(qty3);
  const whole = Math.floor(abs / 1000);
  const frac = abs % 1000;
  let body = whole.toLocaleString('en-US');
  if (frac) body += '.' + String(frac).padStart(3, '0').replace(/0+$/, '');
  return (neg ? '-' : '') + body;
}
// Convert qty expressed in an alt unit to base-unit qty3. factor = base units per alt unit.
export function altToBaseQty3(qty3InAlt, factor) {
  return roundHalfUp(qty3InAlt * factor);
}
