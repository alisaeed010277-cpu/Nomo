// ONE document renderer: a small layout engine that plans every document as pages of
// drawing operations, then paints them on a 2D canvas. The same page images feed the
// preview, the PDF, printing and sharing, so what the user sees is what is sent.
//
// The planner is pure and takes a `measure` function, so node tests can check pagination
// without a browser: createLayout({ measure }) with a fake measurer.

import { formatMoney, toArabicDigits, toWesternDigits } from '../domain/money.js';
import { qty3ToPlain } from '../domain/qty.js';
import { amountInWords } from './amount-words.js';

// A4 portrait at 200 dpi. 1 mm = 7.874 px, so a 12 mm margin is 94 px.
export const PAGE = { width: 1654, height: 2339, margin: 94 };

export const DIVISION_COLOR = {
  chicks: '#c9772b',
  feed: '#1f7a4d',
  meds: '#7b4fa8',
  consolidated: '#082820',
  shared: '#082820',
};

const INK = '#12211c';
const MUTED = '#5f6f6a';
const LINE = '#dde6e2';
const TINT = '#f2f7f5';
const ZEBRA = '#fafcfb';

export function fontString(weight, size) {
  return `${weight} ${size}px Cairo, "Segoe UI", sans-serif`;
}

/** A measuring function for node: good enough for pagination tests. */
export function approximateMeasure(text, font) {
  const size = Number((/(\d+(?:\.\d+)?)px/.exec(font) || [])[1] || 16);
  const value = String(text || '');
  let width = 0;
  for (const char of value) width += char === ' ' ? size * 0.3 : size * 0.55;
  return width;
}

function formatQtyText(qty3) {
  return qty3ToPlain(qty3);
}

export function moneyText(piasters, digits = 'western') {
  const text = formatMoney(piasters, { digits });
  return text;
}

/** Splits text into lines that fit maxWidth, never breaking a word. */
export function wrapText(text, maxWidth, font, measure) {
  const value = String(text === null || text === undefined ? '' : text);
  if (!value) return [''];
  const words = value.split(/\s+/);
  const lines = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (measure(candidate, font) <= maxWidth || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * The layout engine. Pages hold drawing operations in page coordinates.
 * options: { measure, page, division }
 */
export function createLayout({ measure = approximateMeasure, page = PAGE, division = 'consolidated', digits = 'western' } = {}) {
  const accent = DIVISION_COLOR[division] || DIVISION_COLOR.consolidated;
  const contentWidth = page.width - page.margin * 2;
  const pages = [];
  let current = null;
  let y = 0;
  let footerReserved = 90;
  let headerHeight = 0;
  let onNewPage = null;

  function startPage() {
    current = { ops: [] };
    pages.push(current);
    y = page.margin;
    if (onNewPage) onNewPage();
  }

  function ensure(height) {
    if (y + height > page.height - page.margin - footerReserved) {
      startPage();
      return true;
    }
    return false;
  }

  const api = {
    page,
    contentWidth,
    accent,
    digits,
    pages,
    get y() {
      return y;
    },
    get pageIndex() {
      return pages.length - 1;
    },
    /** Called after every automatic page break, to redraw the running header. */
    set onPageBreak(fn) {
      onNewPage = fn;
    },
    set footerSpace(value) {
      footerReserved = value;
    },
    start() {
      startPage();
      return api;
    },
    ensure,
    space(height) {
      ensure(height);
      y += height;
      return api;
    },
    rect({ x = page.margin, y: top = y, width = contentWidth, height, fill, radius = 0, stroke, lineWidth = 2 }) {
      current.ops.push({ type: 'rect', x, y: top, width, height, fill, radius, stroke, lineWidth });
      return api;
    },
    line({ x1 = page.margin, x2 = page.margin + contentWidth, y: top = y, color = LINE, width = 2 }) {
      current.ops.push({ type: 'line', x1, x2, y: top, color, width });
      return api;
    },
    text(value, options = {}) {
      const size = options.size || 33; // ≈ 10.5 pt at 200 dpi (1 pt = 2.78 px)
      const weight = options.weight || 400;
      const font = fontString(weight, size);
      const lineHeight = options.lineHeight || Math.round(size * 1.55);
      const align = options.align || 'right';
      const width = options.width || contentWidth;
      const x = options.x === undefined
        ? (align === 'right' ? page.margin + width : align === 'center' ? page.margin + width / 2 : page.margin)
        : options.x;
      const lines = options.wrap === false ? [String(value || '')] : wrapText(value, width, font, measure);
      for (const line of lines) {
        if (ensure(lineHeight)) {
          // the running header was redrawn by the page break hook
        }
        current.ops.push({
          type: 'text',
          x,
          y: y + lineHeight * 0.72,
          text: line,
          font,
          size,
          color: options.color || INK,
          align,
        });
        y += lineHeight;
      }
      return api;
    },
    /** Text laid out in a fixed box (used for the header columns). */
    textAt(value, { x, y: top, width, size = 30, weight = 400, color = INK, align = 'right', lineHeight }) {
      const font = fontString(weight, size);
      const height = lineHeight || Math.round(size * 1.5);
      const lines = wrapText(value, width, font, measure);
      lines.forEach((line, index) => {
        current.ops.push({
          type: 'text',
          x: align === 'right' ? x + width : align === 'center' ? x + width / 2 : x,
          y: top + height * (index + 0.72),
          text: line,
          font,
          size,
          color,
          align,
        });
      });
      return lines.length * height;
    },
    image(source, { x, y: top, width, height }) {
      current.ops.push({ type: 'image', x, y: top, width, height, source });
      return api;
    },
    /**
     * A table with a header that repeats on every page and rows that never split.
     * columns: [{ key, label, width (fraction), align, render(row) }]
     */
    table({ columns, rows, size = 30, headerSize = 31, padding = 14, minRowHeight = 52 }) {
      const total = columns.reduce((sum, column) => sum + (column.width || 1), 0);
      const widths = columns.map((column) => Math.round(((column.width || 1) / total) * contentWidth));
      const xs = [];
      let cursorX = page.margin + contentWidth;
      for (const width of widths) {
        cursorX -= width;
        xs.push(cursorX);
      }
      const font = fontString(400, size);
      const headerFont = fontString(700, headerSize);

      const drawHeader = () => {
        const height = 62;
        current.ops.push({ type: 'rect', x: page.margin, y, width: contentWidth, height, fill: TINT, radius: 0 });
        columns.forEach((column, index) => {
          current.ops.push({
            type: 'text',
            x: column.align === 'left' ? xs[index] + padding : xs[index] + widths[index] - padding,
            y: y + height * 0.66,
            text: column.label,
            font: headerFont,
            size: headerSize,
            color: INK,
            align: column.align === 'left' ? 'left' : 'right',
          });
        });
        current.ops.push({ type: 'line', x1: page.margin, x2: page.margin + contentWidth, y: y + height, color: LINE, width: 2 });
        y += height;
      };

      ensure(62 + minRowHeight);
      drawHeader();
      rows.forEach((row, rowIndex) => {
        // Detail rows (an invoice's items under it in a statement) read as a
        // quieter sub-line: smaller, muted, tighter, never zebra-striped.
        const rowSize = row.detail ? Math.max(20, size - 5) : size;
        const rowFont = row.detail ? fontString(400, rowSize) : font;
        const rowMinHeight = row.detail ? Math.round(minRowHeight * 0.78) : minRowHeight;
        const cells = columns.map((column, index) => {
          const value = column.render ? column.render(row) : row[column.key];
          return {
            text: value === null || value === undefined ? '' : String(value),
            lines: wrapText(value === null || value === undefined ? '' : String(value), widths[index] - padding * 2, rowFont, measure),
          };
        });
        const height = Math.max(rowMinHeight, ...cells.map((cell) => cell.lines.length * Math.round(rowSize * 1.45) + padding * 1.2));
        if (ensure(height)) drawHeader();
        if (!row.detail && rowIndex % 2 === 1) {
          current.ops.push({ type: 'rect', x: page.margin, y, width: contentWidth, height, fill: ZEBRA, radius: 0 });
        }
        cells.forEach((cell, index) => {
          const column = columns[index];
          cell.lines.forEach((line, lineIndex) => {
            current.ops.push({
              type: 'text',
              x: column.align === 'left' ? xs[index] + padding : xs[index] + widths[index] - padding,
              y: y + padding * 0.9 + Math.round(rowSize * 1.45) * (lineIndex + 0.75),
              text: line,
              font: rowFont,
              size: rowSize,
              color: row.detail ? '#5f6f6a' : INK,
              align: column.align === 'left' ? 'left' : 'right',
            });
          });
        });
        y += height;
      });
      current.ops.push({ type: 'line', x1: page.margin, x2: page.margin + contentWidth, y, color: LINE, width: 2 });
      return api;
    },
    /** A key/value box kept on one page. */
    box({ title, rows, width = contentWidth, x = page.margin }) {
      const size = 31;
      const lineHeight = 52;
      // A long label (e.g. «مرتجعات غير مخصصة للعميل…») wraps inside the space
      // left beside its value instead of running underneath the number.
      const prepared = rows.map((row) => {
        const font = fontString(row.strong ? 700 : 400, size);
        const valueWidth = measure(String(row.value ?? ''), font);
        const labelWidth = Math.max(120, width - 40 - valueWidth - 28);
        const labelLines = wrapText(row.label, labelWidth, font, measure);
        return { row, font, labelLines, height: labelLines.length === 1 ? lineHeight : labelLines.length * Math.round(size * 1.45) + 14 };
      });
      const height = prepared.reduce((sum, entry) => sum + entry.height, 0) + (title ? 56 : 0) + 26;
      ensure(height);
      current.ops.push({ type: 'rect', x, y, width, height, fill: TINT, radius: 14 });
      let cursor = y + 16;
      if (title) {
        current.ops.push({
          type: 'text', x: x + width - 20, y: cursor + 34, text: title, font: fontString(700, 31), size: 31, color: INK, align: 'right',
        });
        cursor += 50;
      }
      for (const { row, font, labelLines, height: rowHeight } of prepared) {
        labelLines.forEach((line, index) => {
          current.ops.push({
            type: 'text', x: x + width - 20, y: cursor + 34 + index * Math.round(size * 1.45), text: line, font, size, color: row.color || MUTED, align: 'right',
          });
        });
        current.ops.push({
          type: 'text', x: x + 20, y: cursor + 34, text: row.value, font, size, color: row.color || INK, align: 'left',
        });
        cursor += rowHeight;
      }
      y += height + 18;
      return api;
    },
    signatures({ labels, columns = 2 }) {
      const height = 150;
      ensure(height + 20);
      const gap = 40;
      const width = (contentWidth - gap * (columns - 1)) / columns;
      labels.forEach((label, index) => {
        const x = page.margin + contentWidth - width - index * (width + gap);
        current.ops.push({ type: 'line', x1: x, x2: x + width, y: y + 80, color: '#9fb2ab', width: 2 });
        current.ops.push({
          type: 'text', x: x + width, y: y + 130, text: label, font: fontString(400, 29), size: 29, color: MUTED, align: 'right',
        });
      });
      y += height;
      return api;
    },
    finish({ footerNote, brand = 'المستقبل للدواجن والأعلاف', pageLabel = 'صفحة' }) {
      const total = pages.length;
      pages.forEach((sheet, index) => {
        const footY = page.height - page.margin - 10;
        sheet.ops.push({ type: 'line', x1: page.margin, x2: page.margin + contentWidth, y: footY - 46, color: LINE, width: 2 });
        sheet.ops.push({
          type: 'text', x: page.margin + contentWidth, y: footY, text: footerNote || '', font: fontString(400, 25), size: 25, color: MUTED, align: 'right',
        });
        sheet.ops.push({
          type: 'text', x: page.margin, y: footY, text: `${pageLabel} ${toWesternDigits(index + 1)} من ${toWesternDigits(total)}`, font: fontString(400, 25), size: 25, color: MUTED, align: 'left',
        });
        sheet.ops.push({
          type: 'text', x: page.margin + contentWidth / 2, y: footY, text: brand, font: fontString(700, 32), size: 32, color: accent, align: 'center',
        });
        // the accent line at the very top of the page
        sheet.ops.unshift({ type: 'rect', x: 0, y: 0, width: page.width, height: 10, fill: accent, radius: 0 });
      });
      return { pages, division, accent };
    },
  };
  return api;
}

/** Runs the planned operations on a 2D canvas context. */
export function paintPages(ctx, plan, { page = PAGE } = {}) {
  for (const sheet of plan.pages) {
    ctx.save();
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, page.width, page.height);
    for (const op of sheet.ops) {
      if (op.type === 'rect') {
        ctx.fillStyle = op.fill || 'transparent';
        if (op.fill) {
          if (op.radius) {
            const r = op.radius;
            ctx.beginPath();
            ctx.moveTo(op.x + r, op.y);
            ctx.arcTo(op.x + op.width, op.y, op.x + op.width, op.y + op.height, r);
            ctx.arcTo(op.x + op.width, op.y + op.height, op.x, op.y + op.height, r);
            ctx.arcTo(op.x, op.y + op.height, op.x, op.y, r);
            ctx.arcTo(op.x, op.y, op.x + op.width, op.y, r);
            ctx.closePath();
            ctx.fill();
          } else {
            ctx.fillRect(op.x, op.y, op.width, op.height);
          }
        }
      } else if (op.type === 'line') {
        ctx.strokeStyle = op.color || LINE;
        ctx.lineWidth = op.width || 2;
        ctx.beginPath();
        ctx.moveTo(op.x1, op.y);
        ctx.lineTo(op.x2, op.y);
        ctx.stroke();
      } else if (op.type === 'text') {
        ctx.font = op.font;
        ctx.fillStyle = op.color || INK;
        ctx.textAlign = op.align || 'right';
        ctx.direction = 'rtl';
        ctx.textBaseline = 'alphabetic';
        ctx.fillText(op.text, op.x, op.y);
      } else if (op.type === 'image' && op.source) {
        ctx.drawImage(op.source, op.x, op.y, op.width, op.height);
      }
    }
    ctx.restore();
  }
}
