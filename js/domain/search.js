// Arabic-aware text normalisation and global search (pure).

const DIACRITICS = /[\u0610-\u061a\u064b-\u065f\u0670\u06d6-\u06ed\u0640]/g;

/** Normalises Arabic for comparison: strips diacritics and tatweel, unifies alef/ya/ta-marbuta. */
export function normalizeArabic(input) {
  if (input === null || input === undefined) return '';
  let text = String(input).toLowerCase().trim();
  text = text.replace(DIACRITICS, '');
  text = text.replace(/[أإآٱ]/g, 'ا');
  text = text.replace(/ى/g, 'ي');
  text = text.replace(/ة/g, 'ه');
  text = text.replace(/ؤ/g, 'و');
  text = text.replace(/ئ/g, 'ي');
  text = text.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
  text = text.replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
  text = text.replace(/[^\p{L}\p{N} ]+/gu, ' ');
  text = text.replace(/\s+/g, ' ').trim();
  return text;
}

/**
 * One Arabic-aware substring test for every picker/list search: both sides
 * go through normalizeArabic, so احمد finds أحمد, فاطمه finds فاطمة, and
 * ي/ى, ة/ه, hamza forms and diacritics never hide a row. Document numbers
 * and phone digits survive the same normalisation on both sides.
 */
export function searchIncludes(haystack, query) {
  const needle = normalizeArabic(query);
  if (!needle) return true;
  return normalizeArabic(haystack).includes(needle);
}

export function normalizeNumber(input) {
  return String(input || '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/\s+/g, '')
    .toUpperCase();
}

function matchScore(haystack, needle) {
  if (!needle) return 0;
  if (haystack === needle) return 100;
  if (haystack.startsWith(needle)) return 80;
  if (haystack.includes(` ${needle}`)) return 60;
  if (haystack.includes(needle)) return 40;
  return 0;
}

/**
 * Searches parties, items and document numbers inside the caller's scope.
 * Returns [{kind, id, division, title, subtitle, score, route}].
 */
export function searchAll(query, data, options = {}) {
  const raw = String(query || '').trim();
  const needle = normalizeArabic(raw);
  const numberNeedle = normalizeNumber(raw);
  const results = [];
  if (!needle && !numberNeedle) return results;
  const limit = options.limit || 40;
  const allowed = options.allowedDivisions || null;
  const visible = (division) => !allowed || allowed.includes(division);

  const normalizedPartyName = new Map();
  for (const party of data.parties || []) {
    const hay = normalizeArabic(party.name);
    normalizedPartyName.set(party.id, hay);
    if (!visible(party.division)) continue;
    let score = matchScore(hay, needle);
    const phone = normalizeNumber(party.phone);
    if (!score && numberNeedle && phone.includes(numberNeedle)) score = 35;
    if (score > 0) {
      results.push({
        kind: 'party',
        id: party.id,
        division: party.division,
        title: party.name,
        subtitle: party.isSupplier && party.isCustomer ? 'customerAndSupplier' : party.isSupplier ? 'supplier' : 'customer',
        score,
        route: `#/${party.division}/parties/${party.id}`,
      });
    }
  }

  for (const item of data.items || []) {
    if (!visible(item.division)) continue;
    const hay = normalizeArabic(item.name);
    const score = matchScore(hay, needle);
    if (score > 0) {
      results.push({
        kind: 'item',
        id: item.id,
        division: item.division,
        title: item.name,
        subtitle: 'item',
        score,
        route: `#/${item.division}/items/${item.id}`,
      });
    }
  }

  // One index for the document loop: a linear parties.find() per document
  // made every keystroke O(documents x parties) (F-15).
  const partyById = new Map((data.parties || []).map((party) => [party.id, party]));
  for (const document of data.documents || []) {
    if (!visible(document.division)) continue;
    const hay = normalizeNumber(document.number);
    let score = numberNeedle && hay.includes(numberNeedle) ? 90 : 0;
    if (!score && needle) {
      const party = partyById.get(document.partyId);
      if (party && (normalizedPartyName.get(party.id) || '').includes(needle)) score = 25;
    }
    if (score > 0) {
      results.push({
        kind: 'document',
        id: document.id,
        division: document.division,
        title: document.number,
        subtitle: document.type,
        score,
        route: `#/${document.division}/documents/${document.id}`,
      });
    }
  }

  results.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title, 'ar'));
  return results.slice(0, limit);
}

/**
 * Voucher list filter (F-20): free text over party name (Arabic-aware),
 * note and cheque number, plus an inclusive date range. Order is the
 * caller's; this only narrows.
 */
export function filterPayments(payments, parties, { search = '', from = '', to = '' } = {}) {
  const needle = normalizeArabic(search);
  const rawNeedle = String(search || '').trim().toLowerCase();
  const partyById = new Map((parties || []).map((party) => [party.id, party]));
  return (payments || []).filter((payment) => {
    if (from && String(payment.date || '') < from) return false;
    if (to && String(payment.date || '') > to) return false;
    if (!needle && !rawNeedle) return true;
    const party = partyById.get(payment.partyId);
    if (needle && party && normalizeArabic(party.name).includes(needle)) return true;
    if (needle && normalizeArabic(payment.note || '').includes(needle)) return true;
    const chequeNumber = payment.cheque ? String(payment.cheque.number || '').toLowerCase() : '';
    return Boolean(rawNeedle && chequeNumber.includes(rawNeedle));
  });
}

/** Expense list filter (F-20): free text over category/note + date range. */
export function filterExpenses(expenses, { search = '', from = '', to = '' } = {}) {
  const needle = normalizeArabic(search);
  return (expenses || []).filter((expense) => {
    if (from && String(expense.date || '') < from) return false;
    if (to && String(expense.date || '') > to) return false;
    if (!needle) return true;
    return normalizeArabic(expense.category || '').includes(needle)
      || normalizeArabic(expense.note || '').includes(needle);
  });
}
