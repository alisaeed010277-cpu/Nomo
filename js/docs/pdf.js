// A hand-written PDF 1.4 writer. No libraries, no dependencies.
//
// Every page is one JPEG that is embedded as a DCT image XObject, so the file is small
// and the Arabic shaping is exactly what the canvas drew. The known limitation, stated
// in the README and in the report: the text inside these PDFs is an image, so it cannot
// be selected or searched.
//
// The output is deterministic: the same pages and metadata produce the same bytes, with
// the creation date the caller passes in (never "now" read inside this module).

export const A4_POINTS = { width: 595.28, height: 841.89 };

function ascii(text) {
  return String(text === null || text === undefined ? '' : text).replace(/[^\x20-\x7E]/g, '?');
}

/** PDF string literal: parentheses and backslashes escaped. */
function literal(text) {
  const value = String(text == null ? '' : text);
  if (/^[\x20-\x7e]*$/.test(value)) {
    return `(${value.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')})`;
  }
  // PDF text strings may be UTF-16BE written as a hex string with a byte-order mark;
  // that keeps Arabic titles and author names readable instead of «?????? ??????».
  const bytes = [0xfe, 0xff];
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code > 0xffff) {
      const rest = code - 0x10000;
      const high = 0xd800 + (rest >> 10);
      const low = 0xdc00 + (rest & 0x3ff);
      bytes.push(high >> 8, high & 0xff, low >> 8, low & 0xff);
    } else {
      bytes.push(code >> 8, code & 0xff);
    }
  }
  return `<${bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('')}>`;
}

function pad10(value) {
  return String(value).padStart(10, '0');
}

/**
 * Builds the PDF bytes.
 * pages: [{ jpeg: Uint8Array|Array<number>, width: int, height: int }]
 * options: { title, author, subject, createdAt (ISO string) }
 */
export function buildPdf(pages, options = {}) {
  const list = Array.isArray(pages) ? pages : [];
  if (list.length === 0) throw new Error('pdf: no pages');
  const chunks = [];
  let length = 0;
  const push = (value) => {
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
    chunks.push(bytes);
    length += bytes.length;
  };
  const offsets = [0];

  const objects = [];
  // 1 catalog, 2 pages tree, then per page: page, contents, image; last: info
  const pageObjectIds = list.map((_, index) => 3 + index * 3);
  const infoId = 3 + list.length * 3;

  push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');

  const startObject = (id) => {
    offsets[id] = length;
    push(`${id} 0 obj\n`);
  };
  const endObject = () => push('endobj\n');

  startObject(1);
  push('<< /Type /Catalog /Pages 2 0 R >>\n');
  endObject();

  startObject(2);
  push(`<< /Type /Pages /Count ${list.length} /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] >>\n`);
  endObject();

  list.forEach((page, index) => {
    const pageId = pageObjectIds[index];
    const contentId = pageId + 1;
    const imageId = pageId + 2;
    const jpeg = page.jpeg instanceof Uint8Array ? page.jpeg : Uint8Array.from(page.jpeg || []);
    const content = `q\n${A4_POINTS.width} 0 0 ${A4_POINTS.height} 0 0 cm\n/Im0 Do\nQ\n`;

    startObject(pageId);
    push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4_POINTS.width} ${A4_POINTS.height}] `
      + `/Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>\n`);
    endObject();

    startObject(contentId);
    push(`<< /Length ${content.length} >>\nstream\n${content}endstream\n`);
    endObject();

    startObject(imageId);
    push(`<< /Type /XObject /Subtype /Image /Width ${Math.trunc(page.width)} /Height ${Math.trunc(page.height)} `
      + `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`);
    push(jpeg);
    push('\nendstream\n');
    endObject();
  });

  const createdAt = options.createdAt ? new Date(options.createdAt) : new Date(0);
  const stamp = Number.isFinite(createdAt.getTime())
    ? `D:${createdAt.toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z`
    : 'D:19700101000000Z';
  startObject(infoId);
  push(`<< /Title ${literal(options.title || 'Nomo document')} /Author ${literal(options.author || 'المستقبل للدواجن والأعلاف')} `
    + `/Subject ${literal(options.subject || '')} /Producer ${literal('Nomo 4.0')} /CreationDate (${stamp}) >>\n`);
  endObject();

  const objectCount = infoId + 1;
  const xrefOffset = length;
  let xref = `xref\n0 ${objectCount}\n0000000000 65535 f \n`;
  for (let id = 1; id < objectCount; id += 1) {
    xref += `${pad10(offsets[id] || 0)} 00000 n \n`;
  }
  push(xref);
  push(`trailer\n<< /Size ${objectCount} /Root 1 0 R /Info ${infoId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  const out = new Uint8Array(length);
  let cursor = 0;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }
  return out;
}

/** Base64 for a byte array, used when handing the PDF to the browser. */
export function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

export function pdfBlob(pages, options) {
  return new Blob([buildPdf(pages, options)], { type: 'application/pdf' });
}
