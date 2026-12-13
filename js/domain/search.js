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

  for (const party of data.parties || []) {
    if (!visible(party.division)) continue;
    const hay = normalizeArabic(party.name);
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

  for (const document of data.documents || []) {
    if (!visible(document.division)) continue;
    const hay = normalizeNumber(document.number);
    let score = numberNeedle && hay.includes(numberNeedle) ? 90 : 0;
    if (!score && needle) {
      const party = (data.parties || []).find((row) => row.id === document.partyId);
      if (party && normalizeArabic(party.name).includes(needle)) score = 25;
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
