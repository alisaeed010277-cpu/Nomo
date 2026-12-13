// ASCII-only file names for documents: Arabic file names garble on some devices.
// invoice_CH-S-A-0001.pdf · statement_c1_2026-12.pdf · report_sales_2026-12-01_2026-12-31.xlsx

/** A slug that is safe on every filesystem: latin letters, digits, dash and underscore. */
export function asciiSlug(value, fallback = 'doc') {
  const text = String(value === null || value === undefined ? '' : value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  if (text) return text;
  // A name in Arabic has no ASCII left after stripping: keep a short stable hash so two
  // different parties never produce the same file name.
  const source = String(value === null || value === undefined ? '' : value);
  let hash = 5381;
  for (const char of source) hash = ((hash * 33) ^ char.codePointAt(0)) >>> 0;
  return `${fallback}-${hash.toString(36)}`;
}

export function documentFileName(kind, key, extension) {
  return `${asciiSlug(kind, 'doc')}_${asciiSlug(key, 'x')}.${extension}`;
}

export function statementFileName(partyId, from, to, extension = 'pdf') {
  const period = `${String(from || '').slice(0, 7)}_${String(to || '').slice(0, 7)}`;
  return `statement_${asciiSlug(partyId, 'party')}_${asciiSlug(period, 'period')}.${extension}`;
}

export function reportFileName(reportId, from, to, extension) {
  return `report_${asciiSlug(reportId, 'report')}_${asciiSlug(from, 'from')}_${asciiSlug(to, 'to')}.${extension}`;
}
