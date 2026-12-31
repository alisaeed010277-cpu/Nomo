// Money is integer piasters (1 EGP = 100 piasters). No floats are ever stored.
// Quantity is integer thousandths of a base unit (qty3 = qty * 1000).
// This module is pure: it is imported by views, stores and node tests alike.

export const PI_PER_EGP = 100;

const ARABIC_INDIC = '٠١٢٣٤٥٦٧٨٩';
const EXTENDED_INDIC = '۰۱۲۳۴۵۶۷۸۹';

function toBigInt(value) {
  if (typeof value === 'bigint') return value;
  if (!Number.isFinite(value)) throw new TypeError('divRoundHalfUp needs finite numbers');
  return BigInt(Math.trunc(value));
}

/**
 * Integer division rounded half up (away from zero), computed in BigInt:
 * a huge shelf (100,000,000 EGP = 1e10 piasters, times 1e6 for milli-cost)
 * overflowed Number.MAX_SAFE_INTEGER in `2 * n` and silently lost piasters.
 * Accepts Number or BigInt; the result must still fit a safe Number.
 */
export function divRoundHalfUp(numerator, denominator) {
  const n = toBigInt(numerator);
  const d = toBigInt(denominator);
  if (d === 0n) throw new RangeError('divRoundHalfUp: division by zero');
  const sign = (n < 0n) !== (d < 0n) ? -1n : 1n;
  const absN = n < 0n ? -n : n;
  const absD = d < 0n ? -d : d;
  const result = sign * ((2n * absN + absD) / (2n * absD));
  if (result > BigInt(Number.MAX_SAFE_INTEGER) || result < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new RangeError('divRoundHalfUp: result exceeds safe integer range');
  }
  return Number(result);
}

/**
 * round(a * b / denominator) with the product formed in BigInt, so callers
 * never lose digits multiplying two safe integers into an unsafe one first.
 */
export function mulDivRoundHalfUp(a, b, denominator) {
  return divRoundHalfUp(toBigInt(a) * toBigInt(b), denominator);
}

/** Line total in piasters: qty3 (thousandths of the line unit) * unit price in piasters. */
export function lineTotal(qty3, unitPrice) {
  return mulDivRoundHalfUp(qty3, unitPrice, 1000);
}

/** Cost in piasters for qty3 base units at a cost of costMilli (milli-piasters per base unit). */
export function costFor(qty3, costMilli) {
  return mulDivRoundHalfUp(qty3, costMilli, 1000000);
}

/** Percent in basis points (500 = 5%) applied to an amount in piasters. */
export function applyBasisPoints(amount, basisPoints) {
  return mulDivRoundHalfUp(amount, basisPoints, 10000);
}

export function toArabicDigits(text) {
  return String(text).replace(/[0-9]/g, (d) => ARABIC_INDIC[Number(d)]);
}

export function toWesternDigits(text) {
  return String(text)
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

/**
 * One reading of the latin comma, shared by parsing and by what the field
 * shows while typing. A keyboard whose decimal key produces a comma used
 * to inflate 12,50 into 1,250 (the comma was always deleted as a thousands
 * mark). Now a single comma followed by 1–2 digits — or by 3+ digits that
 * cannot be a thousands group (0,125, 1234,500) — is the decimal point,
 * while a comma in a valid thousands grouping (1,500, 1,234,567,
 * 1,234.56) stays a thousands mark, so the grouped text the field itself
 * displays always round-trips to the same value. With both separators
 * present the last one is the decimal point (1.234,56 and 1,234.56 alike).
 * Arabic marks are unambiguous and keep their meaning (٫ decimal, ٬
 * thousands). Returns text with '.' as the only decimal separator and no
 * thousands marks; a trailing decimal separator is preserved for typing.
 */
export function normalizeNumericText(input, scale) {
  let text = toWesternDigits(String(input === null || input === undefined ? '' : input))
    .replace(/٫/g, '.')
    .replace(/[٬\u066c\u00a0\s_]/g, '')
    .replace(/[−–—]/g, '-');
  const sign = text.startsWith('-') ? '-' : '';
  const body = sign ? text.slice(1) : text;
  if (!/^[\d.,]*$/.test(body) || !body.includes(',')) return text;
  const decimalComma = (whole, fraction) => {
    if (fraction.length === 0) return true; // «12,» is a point being typed
    if (fraction.length <= 2) return true;
    if (fraction.length > 3) return true;
    // Exactly three digits after the comma: a thousands group only when
    // the part before it can head a grouping (1–3 digits, no leading
    // zero). «,234» is what deleting the first digit of 1,234 leaves, so
    // an empty head is thousands too, never 0.234.
    return whole.length > 3 || (whole.length > 0 && whole.startsWith('0'));
  };
  const lastComma = body.lastIndexOf(',');
  const lastDot = body.lastIndexOf('.');
  let normalized;
  if (lastDot !== -1 && lastDot > lastComma) {
    normalized = body.replace(/,/g, ''); // 1,234.56
  } else if (lastDot !== -1) {
    normalized = body.replace(/\./g, '').replace(/,(?=[^,]*$)/, '.').replace(/,/g, '');
  } else {
    const parts = body.split(',');
    if (parts.length === 2) {
      const [whole, fraction] = parts;
      normalized = decimalComma(whole, fraction)
        ? `${whole}.${fraction}` : `${whole}${fraction}`;
    } else if (parts.every((part, index) => (index === 0
      ? part.length >= 1 && part.length <= 3 : part.length === 3))) {
      normalized = parts.join(''); // 1,234,567
    } else {
      const fraction = parts[parts.length - 1];
      const whole = parts.slice(0, -1).join('');
      normalized = decimalComma(whole, fraction) || fraction.length <= 2
        ? `${whole}.${fraction}` : parts.join('');
    }
  }
  void scale;
  return sign + normalized;
}

/**
 * Parses user input into a scaled integer.
 * Accepts Arabic-Indic digits, Arabic decimal separator (٫), Arabic thousands (٬),
 * a latin decimal comma (12,50) or thousands comma (1,500), space thousands
 * and a leading minus sign.
 * Returns null for empty or unusable input. Rounds half up at the given scale.
 */
export function parseScaled(input, scale) {
  if (input === null || input === undefined) return null;
  let text = toWesternDigits(String(input)).trim();
  if (text === '') return null;
  text = normalizeNumericText(text, scale);
  if (text === '-' || text === '.' || text === '-.') return null;
  const match = /^(-)?(\d*)(?:\.(\d*))?$/.exec(text);
  if (!match) return null;
  const negative = Boolean(match[1]);
  const whole = match[2] || '0';
  let fraction = match[3] || '';
  // The scaled result must stay a safe integer: at most 15 - scale
  // significant whole digits (leading zeros do not count).
  if (whole.replace(/^0+/, '').length > 15 - scale) return null;
  const pad = fraction.length > scale ? fraction.slice(scale) : '';
  let digits = whole + fraction.slice(0, scale).padEnd(scale, '0');
  let value = Number(digits);
  if (!Number.isFinite(value)) return null;
  if (pad !== '' && Number(pad[0]) >= 5) value += 1;
  return negative ? -value : value;
}

/** Input -> integer piasters. */
export function parseMoney(input) {
  return parseScaled(input, 2);
}

/** Integer piasters -> plain decimal string, always two decimals: '1234.50' */
export function piastersToPlain(piasters) {
  const value = Math.trunc(Number(piasters) || 0);
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  const whole = Math.floor(abs / PI_PER_EGP);
  const cents = abs % PI_PER_EGP;
  return `${sign}${whole}.${String(cents).padStart(2, '0')}`;
}

export function groupThousands(plain) {
  const negative = plain.startsWith('-');
  const body = negative ? plain.slice(1) : plain;
  const [whole, fraction] = body.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const out = fraction === undefined ? grouped : `${grouped}.${fraction}`;
  return negative ? `-${out}` : out;
}

/**
 * Formats piasters for display.
 * options.digits: 'western' (default) | 'arabic'
 * options.decimals: 2 (default) | 0
 * options.symbol: append the currency label
 */
export function formatMoney(piasters, options = {}) {
  const decimals = options.decimals === 0 ? 0 : 2;
  let value = Math.trunc(Number(piasters) || 0);
  if (decimals === 0) value = divRoundHalfUp(value, PI_PER_EGP) * PI_PER_EGP;
  const plain = piastersToPlain(value);
  let text = groupThousands(decimals === 0 ? plain.split('.')[0] : plain);
  if (options.digits === 'arabic') {
    // one numbering system, separators included: ٨٬٠٠٠٫٠٠ not ٨,٠٠٠.٠٠
    text = toArabicDigits(text).replace(/,/g, '\u066C').replace(/\./g, '\u066B');
  }
  if (options.symbol) text = `${text} ${options.symbol}`;
  // in right-to-left text a bare leading minus drifts to the wrong end of the
  // number, so a negative amount is isolated as one left-to-right run
  if (value < 0) text = `\u2066${text}\u2069`;
  return text;
}

/** Splits a total into integer parts proportional to weights, summing exactly to the total.
 *  Largest-remainder method; ties break by weight order. */
export function distributeProportionally(total, weights) {
  const amount = Math.trunc(total);
  const keys = Object.keys(weights);
  const positive = keys.map((key) => Math.max(0, Number(weights[key]) || 0));
  const sum = positive.reduce((acc, value) => acc + value, 0);
  const out = {};
  if (keys.length === 0) return out;
  if (sum <= 0) {
    // No usable weights: give everything to the first key so nothing is lost.
    keys.forEach((key, index) => {
      out[key] = index === 0 ? amount : 0;
    });
    return out;
  }
  const remainders = [];
  let assigned = 0;
  const integerWeights = positive.every((value) => Number.isInteger(value)) && Number.isInteger(sum);
  keys.forEach((key, index) => {
    // Exact in BigInt for integer weights (piasters): amount * weight can
    // pass MAX_SAFE_INTEGER on a huge invoice long before the shares do.
    let base; let rest;
    if (integerWeights) {
      const exact = BigInt(amount) * BigInt(positive[index]);
      const bigSum = BigInt(sum);
      let quotient = exact / bigSum;
      let remainder = exact % bigSum;
      if (remainder !== 0n && ((remainder < 0n) !== (bigSum < 0n))) {
        quotient -= 1n;
        remainder += bigSum;
      }
      base = Number(quotient);
      rest = Number(remainder);
    } else {
      const exact = amount * positive[index];
      base = Math.floor(exact / sum);
      rest = exact - base * sum;
    }
    out[key] = base;
    assigned += base;
    remainders.push({ key, rest, index });
  });
  let left = amount - assigned;
  remainders.sort((a, b) => (b.rest - a.rest) || (a.index - b.index));
  let cursor = 0;
  while (left > 0 && remainders.length > 0) {
    out[remainders[cursor % remainders.length].key] += 1;
    left -= 1;
    cursor += 1;
  }
  return out;
}

function groupInteger(text) {
  return String(text).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function displayFromScaled(value, scale) {
  // Blank by default: a new numeric field must never start at 0.
  if (value === null || value === undefined || value === '') return '';
  const negative = value < 0;
  const abs = Math.abs(Math.trunc(value));
  // scale 0 is a plain integer (day of month, credit days): factor 1, no fraction.
  // The old `scale === 3 ? 1000 : 100` turned every scale-0 value into a hundredth,
  // so typing 20 into «عدد الشكاير في الطن» redisplayed as 0.2 and could never be saved.
  const factor = 10 ** scale;
  const whole = Math.floor(abs / factor);
  const fraction = scale === 0 ? '' : String(abs % factor).padStart(scale, '0').replace(/0+$/, '');
  const body = fraction ? `${groupInteger(whole)}.${fraction}` : groupInteger(whole);
  return negative ? `-${body}` : body;
}

/**
 * What the field shows WHILE typing. Reformatting from the parsed value (the old way)
 * erased a just-typed decimal point — «10.» parsed to 1000 piasters and redisplayed as
 * «10», so the next digit landed on the integer side and no fractional price could ever
 * be typed key by key. This keeps the typed fraction exactly as typed (trailing point
 * and trailing zeros included), groups only the integer part, normalises Arabic-Indic
 * digits and the Arabic decimal separator, and caps the fraction at `scale` digits so
 * the shown text and the parsed value can never disagree.
 */
export function displayWhileTyping(raw, scale) {
  // The decimal comma becomes the shown point (12,50 -> 12.50) so the user
  // sees the reading the value will take; a thousands comma is regrouped.
  let text = normalizeNumericText(raw, scale);
  const negative = text.startsWith('-');
  text = text.replace(/-/g, '');
  const dot = text.indexOf('.');
  let whole = (dot === -1 ? text : text.slice(0, dot)).replace(/[^0-9]/g, '');
  let fraction = dot === -1 ? '' : text.slice(dot + 1).replace(/[^0-9]/g, '');
  // Scale 0 (days) keeps the typed fraction visible while typing: dropping
  // the point turned the next fraction digit into an integer digit, so
  // 12,50 in a days field became 1,250 instead of rounding to 13.
  fraction = fraction.slice(0, scale === 0 ? 2 : scale);
  whole = whole.replace(/^0+(?=\d)/, '');
  const grouped = whole === '' ? '' : groupInteger(whole);
  let body;
  if (dot !== -1) body = `${grouped === '' ? '0' : grouped}.${fraction}`;
  else body = grouped;
  if (body === '') return negative ? '-' : '';
  return negative ? `-${body}` : body;
}

/**
 * Where the caret lands after the field reformats `raw` into `next`:
 * after the same number of significant characters (digits and the decimal
 * point) that stood before it. A decimal comma counts as the point it
 * becomes; a thousands comma does not count. Caret 0 is a real position —
 * deleting the first digit of 1,234 leaves it at the start, so the next
 * digit typed goes in front (5,234), never at the end (2,345).
 */
/**
 * One real field edit: raw text + caret + inputType, against the text the
 * field itself showed before the edit. The comma the field inserted as a
 * thousands mark must never be re-read as a decimal point when the user
 * corrects the number: 12,345 backspaced to «12,34» is 1,234, not 12.34;
 * 1,500 backspaced to «1,50» is 150, not 1.50. So when the previous shown
 * text was grouped (comma, no point) and the edit is a deletion or a
 * digit insertion, its commas are grouping and are stripped before the
 * usual reading. A comma the user actually types is decimal intent
 * (12,50 -> 12.50, and after a grouped integer 1,234, -> 1,234.), and a
 * paste keeps the standalone reading (1,500 thousands, 12,50 decimal).
 * Returns the text to show and where the caret lands in it.
 */
export function numberInputEdit(raw, caret, scale, previousShown, inputType) {
  const text = String(raw === null || raw === undefined ? '' : raw);
  const at = caret === null || caret === undefined ? text.length : caret;
  const previous = String(previousShown === null || previousShown === undefined ? '' : previousShown);
  const groupedBefore = previous.includes(',') && !previous.includes('.');
  const typedSeparator = inputType === 'insertText'
    && text.length === previous.length + 1
    && (text[at - 1] === ',' || text[at - 1] === '.');
  const pasted = inputType === 'insertFromPaste' || inputType === 'insertFromDrop';
  let effective = text;
  let effectiveCaret = at;
  if (groupedBefore && !typedSeparator && !pasted && !text.includes('.')) {
    effective = text.replace(/,/g, '');
    effectiveCaret = at - (text.slice(0, at).match(/,/g) || []).length;
  } else if (typedSeparator && groupedBefore && text[at - 1] === ',') {
    // The typed comma is the decimal point; earlier commas are grouping.
    effective = `${text.slice(0, at - 1).replace(/,/g, '')}.${text.slice(at)}`;
    effectiveCaret = effective.indexOf('.') + 1;
  }
  const next = displayWhileTyping(effective, scale);
  return { next, caret: numberInputCaret(effective, effectiveCaret, next, scale) };
}

export function numberInputCaret(raw, caret, next, scale) {
  const text = String(raw === null || raw === undefined ? '' : raw);
  const at = caret === null || caret === undefined ? text.length : caret;
  const before = normalizeNumericText(text.slice(0, at), scale)
    .replace(/[^0-9.]/g, '').length;
  const shown = String(next === null || next === undefined ? '' : next);
  if (before === 0) return shown.startsWith('-') && at > 0 ? 1 : 0;
  let seen = 0;
  for (let index = 0; index < shown.length; index += 1) {
    if (/[0-9.]/.test(shown[index])) seen += 1;
    if (seen >= before) return index + 1;
  }
  return shown.length;
}

