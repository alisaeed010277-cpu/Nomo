// Money: integer piasters everywhere. No floats for money.
export function roundHalfUp(x) {
  return Math.floor(x + 0.5);
}
// Line total = round-half-up(qty3 * unitPricePiasters / 1000)
export function lineTotal(qty3, unitPrice) {
  return roundHalfUp((qty3 * unitPrice) / 1000);
}
const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const AR_DIGITS_EXT = '۰۱۲۳۴۵۶۷۸۹';
export function normalizeDigits(s) {
  if (s == null) return '';
  return String(s)
    .replace(/[٠-٩]/g, (d) => String(AR_DIGITS.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String(AR_DIGITS_EXT.indexOf(d)))
    .replace(/٫/g, '.') // Arabic decimal separator
    .replace(/٬/g, '') // Arabic thousands separator
    .replace(/,/g, '');
}
// Parse a money input (pounds, up to 2 decimals) -> integer piasters. Returns null if invalid/blank.
export function parseMoney(input) {
  const s = normalizeDigits(input).trim();
  if (s === '' || s === '-' || s === '.') return null;
  if (!/^-?\d*(\.\d{0,2})?$/.test(s)) return null;
  const neg = s.startsWith('-');
  const [intPart, decPart = ''] = s.replace('-', '').split('.');
  const piasters = (parseInt(intPart || '0', 10) * 100) + parseInt((decPart + '00').slice(0, 2) || '0', 10);
  return neg ? -piasters : piasters;
}
export function formatMoney(piasters, opts = {}) {
  const neg = piasters < 0;
  const abs = Math.abs(Math.round(piasters));
  const pounds = Math.floor(abs / 100);
  const p = abs % 100;
  const grouped = pounds.toLocaleString('en-US');
  const body = p === 0 && !opts.alwaysDecimals ? grouped : `${grouped}.${String(p).padStart(2, '0')}`;
  return (neg ? '-' : '') + body;
}
export function toArabicIndic(s) {
  return String(s).replace(/[0-9]/g, (d) => AR_DIGITS[Number(d)]);
}
