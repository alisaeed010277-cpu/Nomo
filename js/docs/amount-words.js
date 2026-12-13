// Amounts in Arabic words: 1234.50 -> 'ألف ومئتان وأربعة وثلاثون جنيهاً وخمسون قرشاً'.
// Pure and dependency free: used by the receipt document and tested in node.

const ONES = ['', 'واحد', 'اثنان', 'ثلاثة', 'أربعة', 'خمسة', 'ستة', 'سبعة', 'ثمانية', 'تسعة'];
const TEENS = ['عشرة', 'أحد عشر', 'اثنا عشر', 'ثلاثة عشر', 'أربعة عشر', 'خمسة عشر', 'ستة عشر', 'سبعة عشر', 'ثمانية عشر', 'تسعة عشر'];
const TENS = ['', 'عشرة', 'عشرون', 'ثلاثون', 'أربعون', 'خمسون', 'ستون', 'سبعون', 'ثمانون', 'تسعون'];
const HUNDREDS = ['', 'مئة', 'مئتان', 'ثلاثمئة', 'أربعمئة', 'خمسمئة', 'ستمئة', 'سبعمئة', 'ثمانمئة', 'تسعمئة'];

function under1000(value) {
  const parts = [];
  const hundreds = Math.floor(value / 100);
  const rest = value % 100;
  if (hundreds) parts.push(HUNDREDS[hundreds]);
  if (rest >= 10 && rest < 20) {
    parts.push(TEENS[rest - 10]);
  } else {
    const ones = rest % 10;
    const tens = Math.floor(rest / 10);
    if (ones) parts.push(ONES[ones]);
    if (tens) parts.push(TENS[tens]);
  }
  return parts.filter(Boolean).join(' و');
}

/** Words for a non-negative integer, in the scale of thousands/millions/billions. */
export function integerWords(value) {
  const number = Math.trunc(Math.abs(Number(value) || 0));
  if (number === 0) return 'صفر';
  const groups = [];
  let rest = number;
  const scales = [
    { size: 1000000000, one: 'مليار', two: 'ملياران', many: 'مليارات' },
    { size: 1000000, one: 'مليون', two: 'مليونان', many: 'ملايين' },
    { size: 1000, one: 'ألف', two: 'ألفان', many: 'آلاف' },
  ];
  for (const scale of scales) {
    const count = Math.floor(rest / scale.size);
    rest -= count * scale.size;
    if (!count) continue;
    if (count === 1) groups.push(scale.one);
    else if (count === 2) groups.push(scale.two);
    else if (count <= 10) groups.push(`${under1000(count)} ${scale.many}`);
    else groups.push(`${under1000(count)} ${scale.one}`);
  }
  if (rest) groups.push(under1000(rest));
  return groups.join(' و');
}

/**
 * Piasters -> Arabic words. Pounds use the plural rules of the client's language:
 * 1 جنيه، 2 جنيهاً، 3-10 جنيهات، 11+ جنيهاً; piasters: 1 قرش، 2 قرشاً، 3-10 قروش، 11+ قرشاً.
 */
export function amountInWords(piasters) {
  const value = Math.trunc(Number(piasters) || 0);
  const negative = value < 0;
  const abs = Math.abs(value);
  const pounds = Math.floor(abs / 100);
  const cents = abs % 100;
  const parts = [];
  if (pounds > 0 || cents === 0) {
    if (pounds === 1) parts.push('جنيه واحد');
    else if (pounds === 2) parts.push('جنيهان');
    else if (pounds >= 3 && pounds <= 10) parts.push(`${integerWords(pounds)} جنيهات`);
    else parts.push(`${integerWords(pounds)} جنيهاً`);
  }
  if (cents > 0) {
    if (cents === 1) parts.push('قرش واحد');
    else if (cents === 2) parts.push('قرشان');
    else if (cents >= 3 && cents <= 10) parts.push(`${integerWords(cents)} قروش`);
    else parts.push(`${integerWords(cents)} قرشاً`);
  }
  const text = parts.join(' و');
  return negative ? `سالب ${text}` : text;
}
