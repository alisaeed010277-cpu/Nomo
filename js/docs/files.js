// File names a person can recognise in a downloads folder. Machine keys stay
// ASCII (invoice_CH-S-A-0001.pdf, report_sales_2026-12-01_2026-12-31.xlsx),
// while the two files the client files by name — a party statement and an
// item history — carry the party/item name itself, never an internal id or a
// hash: كشف-حساب-عميل_حسن-عبد-الله_2026-12-01_2026-12-31.pdf ·
// تاريخ-الصنف_علف-ناهي-21%_2026-12-24.xlsx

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

/**
 * A readable slug: Arabic (and any other script) letters and digits survive,
 * spaces become dashes, and only characters no filesystem accepts — path
 * separators, Windows-reserved punctuation, control characters — are dropped.
 * A name that is nothing but such characters falls back, never to a hash.
 */
export function readableFileSlug(value, fallback = 'بدون-اسم') {
  const text = String(value === null || value === undefined ? '' : value)
    .normalize('NFC')
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 80)
    .replace(/[.-]+$/g, '');
  return text || fallback;
}

function fileDate(value) {
  const date = String(value || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : readableFileSlug(date, 'بدون-تاريخ');
}

/**
 * «كشف حساب» named for the party, its side (عميل/مورد when known) and the full
 * period it covers — not the party's internal id.
 */
export function statementFileName(partyName, from, to, extension = 'pdf', roleLabel = '') {
  const role = roleLabel ? readableFileSlug(roleLabel, '') : '';
  const title = role ? `كشف-حساب-${role}` : 'كشف-حساب';
  return `${title}_${readableFileSlug(partyName, 'طرف')}_${fileDate(from)}_${fileDate(to)}.${extension}`;
}

/** «تاريخ الصنف» named for the item and the day it was exported. */
export function itemHistoryFileName(itemName, exportedOn, extension = 'pdf') {
  return `تاريخ-الصنف_${readableFileSlug(itemName, 'صنف')}_${fileDate(exportedOn)}.${extension}`;
}

export function reportFileName(reportId, from, to, extension) {
  return `report_${asciiSlug(reportId, 'report')}_${asciiSlug(from, 'from')}_${asciiSlug(to, 'to')}.${extension}`;
}
