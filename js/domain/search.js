// Arabic search normalisation.
export function normalizeArabic(s) {
  if (s == null) return '';
  return String(s)
    .replace(/[\u064B-\u0652\u0670]/g, '') // diacritics
    .replace(/\u0640/g, '') // tatweel
    .replace(/[إأآا]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}
export function matchesQuery(text, query) {
  const q = normalizeArabic(query);
  if (!q) return true;
  return normalizeArabic(text).includes(q);
}
