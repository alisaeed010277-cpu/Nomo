// A small, dependency-free .xlsx writer: a ZIP of XML parts written with STORE (no
// compression), so the file needs no library and no build step. Cells are typed
// (text, number, date), the sheet is right-to-left with a frozen header row and an
// auto-filter, and the numbers carry the Egyptian pound format used in the app.

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function encodeText(text) {
  return new TextEncoder().encode(text);
}

/** A ZIP archive with STORE compression: [{ name, bytes }] -> Uint8Array */
export function zipStore(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2)) & 0xffff;
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;

  const push = (bytes) => {
    chunks.push(bytes);
    offset += bytes.length;
  };
  const u16 = (value) => [value & 0xff, (value >>> 8) & 0xff];
  const u32 = (value) => [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];

  files.forEach((file) => {
    const nameBytes = encodeText(file.name);
    const crc = crc32(file.bytes);
    const local = offset;
    push(new Uint8Array([
      ...u32(0x04034b50), ...u16(20), ...u16(0x0800), ...u16(0),
      ...u16(dosTime), ...u16(dosDate), ...u32(crc),
      ...u32(file.bytes.length), ...u32(file.bytes.length),
      ...u16(nameBytes.length), ...u16(0),
    ]));
    push(nameBytes);
    push(file.bytes);
    central.push(new Uint8Array([
      ...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0x0800), ...u16(0),
      ...u16(dosTime), ...u16(dosDate), ...u32(crc),
      ...u32(file.bytes.length), ...u32(file.bytes.length),
      ...u16(nameBytes.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0),
      ...u32(0), ...u32(local), ...nameBytes,
    ]));
  });

  const centralStart = offset;
  central.forEach(push);
  const centralSize = offset - centralStart;
  push(new Uint8Array([
    ...u32(0x06054b50), ...u16(0), ...u16(0),
    ...u16(files.length), ...u16(files.length),
    ...u32(centralSize), ...u32(centralStart), ...u16(0),
  ]));

  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let cursor = 0;
  chunks.forEach((chunk) => {
    out.set(chunk, cursor);
    cursor += chunk.length;
  });
  return out;
}

function escapeXml(value) {
  return String(value === null || value === undefined ? '' : value)
    // XML 1.0 forbids these control characters outright; one pasted into a
    // note made Excel refuse/repair the whole file.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function columnName(index) {
  let name = '';
  let value = index + 1;
  while (value > 0) {
    const remainder = (value - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    value = Math.floor((value - 1) / 26);
  }
  return name;
}

// Excel serial day number for a yyyy-mm-dd date (1900 date system).
export function excelDate(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!match) return null;
  const utc = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Math.round((utc - Date.UTC(1899, 11, 30)) / 86400000);
}

/**
 * Excel serial for a timestamp, in the DEVICE's local time: the audit log
 * on screen reads local, so its export must too — taking the UTC date of
 * a 00:30 local entry printed the previous day and dropped the time.
 * A bare yyyy-mm-dd stays a plain date serial.
 */
export function excelDateTime(iso) {
  const text = String(iso || '');
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return excelDate(text);
  const at = new Date(text);
  if (!Number.isFinite(at.getTime())) return excelDate(text);
  const localDay = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
  const fraction = (at.getHours() * 3600 + at.getMinutes() * 60 + at.getSeconds()
    + at.getMilliseconds() / 1000) / 86400;
  return excelDate(localDay) + fraction;
}

/**
 * A sheet name Excel accepts: none of \ / ? * [ ] :, no control characters,
 * at most 31 characters, never empty, never starting/ending with an
 * apostrophe. Uniqueness across the workbook is the caller's dedupe.
 */
export function sanitizeSheetName(name, fallback = 'ورقة') {
  const cleaned = String(name === null || name === undefined ? '' : name)
    .replace(/[\\/?*[\]:]/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^'+|'+$/g, '')
    .trim();
  const capped = [...cleaned].slice(0, 31).join('').trim();
  return capped || fallback;
}

const STYLE = {
  header: 1,
  text: 2,
  money: 3,
  date: 4,
  total: 5,
  title: 6,
  subtitle: 7,
  zebraText: 8,
  zebraMoney: 9,
  datetime: 10,
};

function stylesXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="3"><numFmt numFmtId="164" formatCode="#,##0.00"/><numFmt numFmtId="165" formatCode="dd/mm/yyyy"/><numFmt numFmtId="166" formatCode="dd/mm/yyyy hh:mm"/></numFmts>
<fonts count="5">
<font><sz val="12"/><name val="Arial"/></font>
<font><b/><sz val="13"/><name val="Arial"/></font>
<font><b/><sz val="12"/><color rgb="FF082820"/><name val="Arial"/></font>
<font><b/><sz val="16"/><color rgb="FF082820"/><name val="Arial"/></font>
<font><sz val="11"/><color rgb="FF586860"/><name val="Arial"/></font>
</fonts>
<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFE8F1ED"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFF7FAF9"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>
<border><left style="thin"><color rgb="FFDDE6E2"/></left><right style="thin"><color rgb="FFDDE6E2"/></right><top style="thin"><color rgb="FFDDE6E2"/></top><bottom style="thin"><color rgb="FFDDE6E2"/></bottom><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="11">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/>
<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>
<xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>
<xf numFmtId="164" fontId="2" fillId="2" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>
<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
<xf numFmtId="0" fontId="4" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
<xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFill="1" applyBorder="1"/>
<xf numFmtId="164" fontId="0" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1"/>
<xf numFmtId="166" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;
}

function cellXml(reference, cell) {
  const style = cell.style ? ` s="${cell.style}"` : '';
  const empty = cell.value === '' || cell.value === null || cell.value === undefined;
  if (empty) return `<c r="${reference}"${style}/>`;
  // H17: a string is text whatever type the column (or the caller) claims.
  // The totals label «الإجمالي» sits in a date column in the sales/purchases/
  // treasury/cheques reports; writing it as <v>الإجمالي</v> — a text value in
  // a numeric cell — made Excel refuse/repair the whole file. Only a real
  // finite number may enter <v>.
  if (typeof cell.value === 'string'
    || (cell.type !== 'number' && cell.type !== 'date' && cell.type !== 'datetime')
    || !Number.isFinite(Number(cell.value))) {
    return `<c r="${reference}"${style} t="inlineStr"><is><t xml:space="preserve">${escapeXml(cell.value)}</t></is></c>`;
  }
  return `<c r="${reference}"${style}><v>${Number(cell.value)}</v></c>`;
}

/** A string cell is text even in a date/number column (H17, see cellXml). */
function cellTypeOf(value, column) {
  if (typeof value.value === 'string' && value.value !== '') return 'text';
  return value.type || (column && column.type) || 'text';
}

/**
 * Build a workbook. sheets: [{ name, columns: [{ label, width, type }], rows: [[cell]],
 * totals: [cell] }] where a cell is a value or { value, type, style }.
 */
export function buildWorkbook({ sheets, title = 'تقرير', rightToLeft = true }) {
  const sheetXml = sheets.map((sheet, sheetIndex) => {
    const titleRows = [];
    if (sheet.titleBlock) {
      const { company, title, period, generated } = sheet.titleBlock;
      // Numbered as they are emitted: a missing company/title must not
      // leave the meta row claiming r="3" over a header at r="2" (Excel
      // repair prompt), nor collide with it.
      let rowNum = 0;
      if (company) {
        rowNum += 1;
        titleRows.push(`<row r="${rowNum}" ht="26" customHeight="1">${cellXml(`A${rowNum}`, { value: company, style: STYLE.title })}</row>`);
      }
      if (title) {
        rowNum += 1;
        titleRows.push(`<row r="${rowNum}" ht="22" customHeight="1">${cellXml(`A${rowNum}`, { value: title, style: STYLE.subtitle })}</row>`);
      }
      const meta = [period, generated].filter(Boolean).join('  ·  ');
      if (meta) {
        rowNum += 1;
        titleRows.push(`<row r="${rowNum}" ht="18" customHeight="1">${cellXml(`A${rowNum}`, { value: meta, style: STYLE.subtitle })}</row>`);
      }
    }
    const offset = titleRows.length;
    const columns = sheet.columns || [];
    const widths = columns.map((column) => `<col min="${columns.indexOf(column) + 1}" max="${columns.indexOf(column) + 1}" width="${column.width || 16}" customWidth="1"/>`).join('');
    const headerRow = offset + 1;
    const header = `<row r="${headerRow}" ht="30" customHeight="1">${columns.map((column, index) => cellXml(`${columnName(index)}${headerRow}`, { value: column.label, style: STYLE.header })).join('')}</row>`;
    const body = sheet.rows.map((row, rowIndex) => {
      const number = rowIndex + 2 + offset;
      const zebra = rowIndex % 2 === 1;
      const cells = row.map((cell, index) => {
        const value = cell && typeof cell === 'object' && 'value' in cell ? cell : { value: cell };
        const type = cellTypeOf(value, columns[index]);
        const base = type === 'number' ? STYLE.money : type === 'date' ? STYLE.date
          : type === 'datetime' ? STYLE.datetime : STYLE.text;
        // a date cell must keep the date style on every row: the zebra text style is
        // General, which shows the raw serial number (46370 instead of 14/12/2026)
        const style = value.style || (type === 'date' ? STYLE.date
          : type === 'datetime' ? STYLE.datetime
            : zebra ? (type === 'number' ? STYLE.zebraMoney : STYLE.zebraText) : base);
        return cellXml(`${columnName(index)}${number}`, { ...value, type, style });
      }).join('');
      return `<row r="${number}" ht="20" customHeight="1">${cells}</row>`;
    }).join('');
    const totalsRowNumber = sheet.rows.length + 2 + offset;
    const totalRow = sheet.totals && sheet.totals.length
      ? `<row r="${totalsRowNumber}" ht="22" customHeight="1">${sheet.totals.map((cell, index) => {
        const value = cell && typeof cell === 'object' && 'value' in cell ? cell : { value: cell };
        const type = cellTypeOf(value, columns[index]);
        return cellXml(`${columnName(index)}${totalsRowNumber}`, { ...value, type, style: STYLE.total });
      }).join('')}</row>`
      : '';
    // Footer rows (split cheque totals, item-history summary) sit below the
    // totals row and OUTSIDE the autoFilter range, which covers the header
    // and data rows only — inside it they were filtered/summed as data.
    const footerStart = totalsRowNumber + (totalRow ? 1 : 0);
    const footerRows = (sheet.footerRows || []).map((row, rowIndex) => {
      const number = footerStart + rowIndex;
      const cells = row.map((cell, index) => {
        const value = cell && typeof cell === 'object' && 'value' in cell ? cell : { value: cell };
        const type = cellTypeOf(value, columns[index]);
        return cellXml(`${columnName(index)}${number}`, { ...value, type, style: STYLE.total });
      }).join('');
      return `<row r="${number}" ht="22" customHeight="1">${cells}</row>`;
    }).join('');
    const lastColumn = columnName(Math.max(columns.length - 1, 0));
    const noteRowNumber = footerStart + (sheet.footerRows || []).length;
    const noteRow = sheet.note
      ? `<row r="${noteRowNumber}" ht="20" customHeight="1">${cellXml(`A${noteRowNumber}`, { value: sheet.note, style: STYLE.subtitle })}</row>`
      : '';
    const mergeCells = sheet.note && columns.length > 1
      ? `<mergeCells count="1"><mergeCell ref="A${noteRowNumber}:${lastColumn}${noteRowNumber}"/></mergeCells>`
      : '';
    // OOXML child order is strict: sheetPr first, then sheetViews,
    // sheetFormatPr, cols, sheetData, autoFilter, mergeCells, pageMargins,
    // pageSetup. Out of order, Excel offers to repair the file.
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>
<sheetViews><sheetView${rightToLeft ? ' rightToLeft="1"' : ''} workbookViewId="0"><pane ySplit="${offset + 1}" topLeftCell="A${offset + 2}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<sheetFormatPr defaultRowHeight="20"/>
<cols>${widths}</cols>
<sheetData>${titleRows.join('')}${header}${body}${totalRow}${footerRows}${noteRow}</sheetData>
<autoFilter ref="A${offset + 1}:${lastColumn}${Math.max(sheet.rows.length + offset + 1, 1)}"/>${mergeCells}
<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/>
<pageSetup orientation="landscape" paperSize="9" fitToWidth="1" fitToHeight="0"/>
</worksheet>`;
  });

  const usedSheetNames = new Set();
  const sheetNames = sheets.map((sheet, index) => {
    let name = sanitizeSheetName(sheet.name, `ورقة${index + 1}`);
    if (usedSheetNames.has(name.toLowerCase())) {
      let suffix = 2;
      let candidate = `${[...name].slice(0, 31 - String(suffix).length - 1).join('')} ${suffix}`;
      while (usedSheetNames.has(candidate.toLowerCase())) {
        suffix += 1;
        candidate = `${[...name].slice(0, 31 - String(suffix).length - 1).join('')} ${suffix}`;
      }
      name = candidate;
    }
    usedSheetNames.add(name.toLowerCase());
    return name;
  });
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>${sheetNames.map((name, index) => `<sheet name="${escapeXml(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('')}</sheets>
</workbook>`;

  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${sheets.map((sheet, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join('')}
<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
${sheets.map((sheet, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`;

  const docPropsCore = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<dc:title>${escapeXml(title)}</dc:title>
<dc:creator>${escapeXml(sheets[0] && sheets[0].titleBlock ? sheets[0].titleBlock.company || 'المستقبل للدواجن والأعلاف' : 'المستقبل للدواجن والأعلاف')}</dc:creator>
<cp:lastModifiedBy>${escapeXml(sheets[0] && sheets[0].titleBlock ? sheets[0].titleBlock.company || 'المستقبل للدواجن والأعلاف' : 'المستقبل للدواجن والأعلاف')}</cp:lastModifiedBy>
<dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString().slice(0, 19)}Z</dcterms:created>
</cp:coreProperties>`;

  const files = [
    { name: 'docProps/core.xml', bytes: encodeText(docPropsCore) },
    { name: '[Content_Types].xml', bytes: encodeText(contentTypes) },
    { name: '_rels/.rels', bytes: encodeText(rootRels) },
    { name: 'xl/workbook.xml', bytes: encodeText(workbook) },
    { name: 'xl/_rels/workbook.xml.rels', bytes: encodeText(workbookRels) },
    { name: 'xl/styles.xml', bytes: encodeText(stylesXml()) },
    ...sheets.map((sheet, index) => ({ name: `xl/worksheets/sheet${index + 1}.xml`, bytes: encodeText(sheetXml[index]) })),
  ];
  return zipStore(files);
}

/** A statement sheet ready for Excel: one row per movement with a running balance. */
export function statementSheet({ party, movements = [], opening = 0, closing = 0, digits = 'western', totals = null }) {
  // 3.3.16: each invoice's items detailed under it, exactly as on paper.
  // Detail rows are display only: their net sits in its own detail column,
  // never in debit/credit, so summing either money column by hand still
  // equals the printed totals row. A note under the totals says so too.
  const rows = [];
  movements.forEach((movement, index) => {
    rows.push([
      { value: index + 1, type: 'number' },
      { value: excelDate(movement.date), type: 'date' },
      (movement.label || '') + (movement.chequeAmount && !movement.debit && !movement.credit ? ` — ${(movement.chequeAmount / 100).toFixed(2)} جنيه (لا يؤثر في الرصيد)` : ''),
      movement.reference || '',
      { value: (movement.debit || 0) / 100, type: 'number' },
      { value: (movement.credit || 0) / 100, type: 'number' },
      { value: (movement.balance || 0) / 100, type: 'number' },
      '',
    ]);
    for (const detail of movement.details || []) {
      const qty = (Math.trunc(detail.qty3 || 0) / 1000).toString();
      const discount = detail.discount ? ` · خصم ${(detail.discount / 100).toFixed(2)}` : '';
      rows.push([
        '',
        '',
        `↳ ${detail.name} — ${qty} ${detail.unit || ''} × ${(detail.unitPrice / 100).toFixed(2)}${discount}`,
        '',
        '',
        '',
        '',
        { value: detail.net / 100, type: 'number' },
      ]);
    }
  });
  return {
    name: 'كشف حساب',
    columns: [
      { label: 'م', width: 6 },
      { label: 'التاريخ', width: 14, type: 'date' },
      { label: 'البيان', width: 34 },
      { label: 'المرجع', width: 18 },
      { label: 'مدين', width: 14, type: 'number' },
      { label: 'دائن', width: 14, type: 'number' },
      { label: 'الرصيد', width: 16, type: 'number' },
      { label: 'إجمالي الصنف (تفصيل فقط)', width: 20, type: 'number' },
    ],
    rows,
    totals: [
      'الإجمالي', '', party ? party.name : '', '',
      { value: (totals ? totals.debit : movements.reduce((sum, movement) => sum + (movement.debit || 0), 0)) / 100, type: 'number' },
      { value: (totals ? totals.credit : movements.reduce((sum, movement) => sum + (movement.credit || 0), 0)) / 100, type: 'number' },
      { value: closing / 100, type: 'number' },
      '',
    ],
    note: 'سطور الأصناف تحت كل فاتورة تفصيل لها فقط، ولا تدخل في الإجماليات.',
  };
}
