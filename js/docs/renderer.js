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

// 3.3.18: the printed form follows the «صديقك المحاسبي» reference exactly
// (DOC_STYLE): deep blue header rule and title, pale blue table head, zebra
// rows, summary cards, dotted receiver signature. Colours/sizes below are
// the reference CSS values scaled from 96dpi to this page's 200dpi (x2.083).
const INK = '#000000';
const MUTED = '#2c3e50';
const LINE = '#aeb6bf';
const TINT = '#d6e6f2';
const ZEBRA = '#f2f3f4';
export const DOC_BLUE = '#1a5276';
export const DOC_TITLE = '#0b3a5b';
const STMT_LINE = '#7f8c8d';
const CARD_BORDER = '#5d6d7e';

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

/**
 * Real canvas measuring for the browser: approximateMeasure overestimates
 * Arabic (0.55em per character), which wrapped «مصنع الأعلاف الوطني» onto a
 * second line in a column it actually fits. Falls back to the approximation
 * outside a browser (node tests keep their deterministic measurer).
 */
let measureCtx = null;
export function canvasMeasure(text, font) {
  if (typeof document === 'undefined') return approximateMeasure(text, font);
  if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
  if (!measureCtx) return approximateMeasure(text, font);
  measureCtx.font = font;
  return measureCtx.measureText(String(text || '')).width;
}

/**
 * Splits text into lines that fit maxWidth. Words stay whole while they
 * fit; a spaceless word wider than the column (a long reference, a URL)
 * breaks by character instead of painting over the neighbouring column.
 */
export function wrapText(text, maxWidth, font, measure) {
  const value = String(text === null || text === undefined ? '' : text);
  if (!value) return [''];
  const breakLongWord = (word) => {
    if (measure(word, font) <= maxWidth) return [word];
    // Numbers, dates and amounts are never split: «2026-12-0 / 1» and
    // «125,000. / 00» are worse than a slight overflow, and their columns
    // are sized for them. Only letter-bearing words break.
    if (!/\p{L}/u.test(word)) return [word];
    const chunks = [];
    let chunk = '';
    for (const char of word) {
      if (chunk && measure(chunk + char, font) > maxWidth) {
        chunks.push(chunk);
        chunk = char;
      } else {
        chunk += char;
      }
    }
    if (chunk) chunks.push(chunk);
    return chunks.length ? chunks : [word];
  };
  const words = value.split(/\s+/).flatMap(breakLongWord);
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
  const accent = DOC_BLUE;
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
    line({ x1 = page.margin, x2 = page.margin + contentWidth, y: top = y, color = LINE, width = 2, dash = null }) {
      current.ops.push({ type: 'line', x1, x2, y: top, color, width, dash });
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
    table({ columns, rows, size = 31, headerSize = 31, padding = 21, minRowHeight = 58, statement = false, keepWithNext = 0 }) {
      const total = columns.reduce((sum, column) => sum + (column.width || 1), 0);
      const widths = columns.map((column) => Math.round(((column.width || 1) / total) * contentWidth));
      const xs = [];
      let cursorX = page.margin + contentWidth;
      for (const width of widths) {
        cursorX -= width;
        xs.push(cursorX);
      }
      // A narrow column (the «م» index of an 11-column report) must keep a
      // positive inner width: padding wider than the column painted text
      // over its neighbours (CB-33). Normal tables keep their padding.
      const pad = Math.min(padding, Math.max(4, Math.floor(Math.min(...widths) / 3)));
      const font = fontString(700, size);
      const headerFont = fontString(700, headerSize);
      const rowLine = statement ? STMT_LINE : LINE;
      const rowLineWidth = statement ? 4 : 3;
      const lineH = Math.round(size * 1.45);
      const limitY = page.height - page.margin - footerReserved;
      // Height available to rows under a header on a fresh page.
      const freshAvail = limitY - page.margin - 66;

      const drawHeader = () => {
        const height = 66;
        current.ops.push({ type: 'rect', x: page.margin, y, width: contentWidth, height, fill: TINT, radius: 0 });
        current.ops.push({ type: 'line', x1: page.margin, x2: page.margin + contentWidth, y, color: DOC_BLUE, width: 4 });
        columns.forEach((column, index) => {
          current.ops.push({
            type: 'text',
            x: column.align === 'left' ? xs[index] + pad
              : column.align === 'center' ? xs[index] + widths[index] / 2
                : xs[index] + widths[index] - pad,
            y: y + height * 0.66,
            text: column.label,
            font: headerFont,
            size: headerSize,
            color: INK,
            align: column.align === 'left' || column.align === 'center' ? column.align : 'right',
          });
        });
        current.ops.push({ type: 'line', x1: page.margin, x2: page.margin + contentWidth, y: y + height, color: DOC_BLUE, width: 4 });
        y += height;
      };

      const detailIndex = columns.findIndex((column) => column.detailBox);
      const blockHeight = (block) => block.nameLines.length * 50
        + block.calcLines.length * 50 + block.extraLines.length * 44 + 25;
      const detailBoxHeight = (blocks) => (blocks.length
        ? 17 + blocks.reduce((sum, block) => sum + blockHeight(block), 0) : 0);
      const segmentHeight = (cellsLines, blocks) => {
        const labelHeight = detailIndex >= 0
          ? cellsLines[detailIndex].length * lineH + (blocks.length ? 17 + detailBoxHeight(blocks) : 0)
          : 0;
        return Math.max(
          minRowHeight,
          labelHeight + pad * 1.2,
          ...cellsLines.map((lines, index) => (index === detailIndex
            ? 0 : lines.length * lineH + pad * 1.2)),
        );
      };

      // Measure one row once: wrapped cells plus its detail blocks. A
      // single detail block taller than a page segment (a very long item
      // name) is pre-split into line chunks so the splitter below can
      // always place at least one chunk per page.
      const prepareRow = (row) => {
        const cells = columns.map((column, index) => {
          const value = column.render ? column.render(row) : row[column.key];
          const text = value === null || value === undefined ? '' : String(value);
          return { text, lines: wrapText(text, Math.max(10, widths[index] - pad * 2), font, measure) };
        });
        const details = detailIndex >= 0 && Array.isArray(row.detailItems) ? row.detailItems : [];
        const detailWidth = detailIndex >= 0 ? widths[detailIndex] - pad * 2 : 0;
        const blocks = [];
        for (const detail of details) {
          const tagged = [
            ...wrapText(detail.name, Math.max(10, detailWidth - 42), fontString(700, 33), measure)
              .map((text) => ({ kind: 'nameLines', text, height: 50 })),
            ...wrapText(detail.calc, Math.max(10, detailWidth - 42), fontString(700, 31), measure)
              .map((text) => ({ kind: 'calcLines', text, height: 50 })),
            ...(detail.extra
              ? wrapText(detail.extra, Math.max(10, detailWidth - 42), fontString(700, 29), measure)
                .map((text) => ({ kind: 'extraLines', text, height: 44 }))
              : []),
          ];
          let block = { nameLines: [], calcLines: [], extraLines: [] };
          let height = 25;
          for (const line of tagged) {
            if (height + line.height > 900 && height > 25) {
              blocks.push(block);
              block = { nameLines: [], calcLines: [], extraLines: [] };
              height = 25;
            }
            block[line.kind].push(line.text);
            height += line.height;
          }
          blocks.push(block);
        }
        const cellsLines = cells.map((cell) => cell.lines);
        return { row, cells, cellsLines, blocks, detailWidth, height: segmentHeight(cellsLines, blocks) };
      };

      const drawSegment = (prep, rowIndex, cellsLines, blocks) => {
        const height = segmentHeight(cellsLines, blocks);
        if (rowIndex % 2 === 1) {
          current.ops.push({ type: 'rect', x: page.margin, y, width: contentWidth, height, fill: ZEBRA, radius: 0 });
        }
        cellsLines.forEach((lines, index) => {
          const column = columns[index];
          const color = column.color ? column.color(prep.row) : INK;
          lines.forEach((line, lineIndex) => {
            current.ops.push({
              type: 'text',
              x: column.align === 'left' ? xs[index] + pad
                : column.align === 'center' ? xs[index] + widths[index] / 2
                  : xs[index] + widths[index] - pad,
              y: y + pad * 0.9 + lineH * (lineIndex + 0.75),
              text: line,
              font,
              size,
              color,
              align: column.align === 'left' || column.align === 'center' ? column.align : 'right',
            });
          });
        });
        if (blocks.length) {
          // Statement detail box (.stmt-det): the invoice's items inside
          // the بيان cell, name bold then «qty × price = net ج», dashed
          // separators, pale fill with a thick right rule. Display only.
          const boxX = xs[detailIndex] + pad;
          const boxY = y + pad * 0.9 + cellsLines[detailIndex].length * lineH + 17;
          const boxHeight = detailBoxHeight(blocks);
          current.ops.push({ type: 'rect', x: boxX, y: boxY, width: prep.detailWidth, height: boxHeight, fill: '#f2f6fa', radius: 8 });
          current.ops.push({ type: 'rect', x: boxX + prep.detailWidth - 8, y: boxY, width: 8, height: boxHeight, fill: DOC_TITLE, radius: 0 });
          let cursor = boxY + 8;
          blocks.forEach((block, blockIndex) => {
            const textX = boxX + prep.detailWidth - 21;
            block.nameLines.forEach((line) => {
              current.ops.push({ type: 'text', x: textX, y: cursor + 38, text: line, font: fontString(700, 33), size: 33, color: INK, align: 'right' });
              cursor += 50;
            });
            block.calcLines.forEach((line) => {
              current.ops.push({ type: 'text', x: textX, y: cursor + 38, text: line, font: fontString(700, 31), size: 31, color: '#1c2833', align: 'right' });
              cursor += 50;
            });
            block.extraLines.forEach((line) => {
              current.ops.push({ type: 'text', x: textX, y: cursor + 34, text: line, font: fontString(700, 29), size: 29, color: '#8a4b00', align: 'right' });
              cursor += 44;
            });
            cursor += 12;
            if (blockIndex < blocks.length - 1) {
              current.ops.push({ type: 'line', x1: boxX + 21, x2: boxX + prep.detailWidth - 21, y: cursor, color: STMT_LINE, width: 2, dash: [7, 7] });
              cursor += 13;
            }
          });
        }
        y += height;
        current.ops.push({ type: 'line', x1: page.margin, x2: page.margin + contentWidth, y, color: rowLine, width: rowLineWidth });
        return height;
      };

      // A row taller than a whole fresh page (a statement invoice with
      // 16+ items, CB-17) splits across pages: detail blocks flow page
      // to page under a repeated header, the بيان cell continuing as
      // «(تابع) …», instead of painting past the page foot and losing
      // every item from the 16th on.
      const drawSplitRow = (prep, rowIndex, isLast = false) => {
        const queues = prep.cellsLines.map((lines) => [...lines]);
        let blockAt = 0;
        // The closing block after the table (signature / closing balance)
        // must not sit alone on a fresh page: the last row's final
        // segment leaves keepWithNext room under it, unless that room
        // cannot exist on a fresh page at all.
        const reserve = isLast && keepWithNext > 0 && keepWithNext < freshAvail - minRowHeight
          ? keepWithNext : 0;
        for (let guard = 0; guard < 10000; guard += 1) {
          const blocksLeft = prep.blocks.length - blockAt;
          const queuesLeft = queues.some((queue) => queue.length);
          if (!blocksLeft && !queuesLeft) return;
          const available = limitY - reserve - y;
          if (available < minRowHeight && available < freshAvail - reserve) { startPage(); drawHeader(); continue; }
          // Plan this segment: label lines (leaving room for one detail
          // block when blocks remain), then as many blocks as fit.
          let labelTake = 0;
          if (detailIndex >= 0 && queues[detailIndex].length) {
            const reserve = blocksLeft ? 17 + detailBoxHeight([prep.blocks[blockAt]]) : 0;
            const fit = Math.floor((available - pad * 1.2 - reserve) / lineH);
            labelTake = Math.max(0, Math.min(queues[detailIndex].length, fit));
            if (labelTake === 0 && available < freshAvail - reserve) {
              startPage(); drawHeader(); continue;
            }
            if (labelTake === 0) labelTake = 1;
          }
          const trialLines = queues.map((queue, index) => (index === detailIndex
            ? queue.slice(0, labelTake) : []));
          const blocks = [];
          while (blockAt + blocks.length < prep.blocks.length) {
            const next = [...blocks, prep.blocks[blockAt + blocks.length]];
            if (segmentHeight(trialLines, next) > available && blocks.length) break;
            if (segmentHeight(trialLines, next) > available && available < freshAvail - reserve) break;
            blocks.push(prep.blocks[blockAt + blocks.length]);
            if (segmentHeight(trialLines, blocks) > available) break;
          }
          if (blocksLeft && !blocks.length && available < freshAvail - reserve) {
            startPage(); drawHeader(); continue;
          }
          // Other cells ride this segment up to its height; any remainder
          // continues on the next page instead of overflowing the row.
          let height = segmentHeight(trialLines, blocks);
          if (detailIndex < 0 || (!blocks.length && !labelTake)) {
            const fitLines = Math.max(1, Math.floor((available - pad * 1.2) / lineH));
            queues.forEach((queue, index) => { trialLines[index] = queue.slice(0, fitLines); });
            height = segmentHeight(trialLines, blocks);
          } else {
            const fitLines = Math.max(1, Math.floor((height - pad * 1.2) / lineH));
            queues.forEach((queue, index) => {
              if (index !== detailIndex) trialLines[index] = queue.slice(0, fitLines);
            });
          }
          drawSegment(prep, rowIndex, trialLines, blocks);
          trialLines.forEach((lines, index) => { queues[index] = queues[index].slice(lines.length); });
          blockAt += blocks.length;
          const more = blockAt < prep.blocks.length || queues.some((queue) => queue.length);
          if (!more) return;
          startPage();
          drawHeader();
          if (detailIndex >= 0 && blockAt < prep.blocks.length && !queues[detailIndex].length) {
            const label = prep.cells[detailIndex].text;
            queues[detailIndex] = wrapText(label ? `(تابع) ${label}` : '(تابع)',
              Math.max(10, widths[detailIndex] - pad * 2), font, measure);
          }
        }
      };

      const preps = new Map();
      const prepAt = (index) => {
        if (!preps.has(index)) preps.set(index, prepareRow(rows[index]));
        return preps.get(index);
      };
      if (rows.length) {
        // Never leave an orphan header at the page foot: the header is
        // placed only with room for the first row whole — or, for a row
        // taller than a page, its first segment (label + one item).
        const first = prepAt(0);
        const firstNeed = first.height <= freshAvail
          ? first.height
          : segmentHeight(
            first.cellsLines.map((lines, index) => (index === detailIndex ? lines.slice(0, 1) : lines.slice(0, 1))),
            first.blocks.slice(0, 1),
          );
        ensure(66 + Math.min(firstNeed + (rows.length === 1 ? keepWithNext : 0), freshAvail));
      } else {
        ensure(66 + minRowHeight);
      }
      drawHeader();
      rows.forEach((row, rowIndex) => {
        const prep = prepAt(rowIndex);
        const isLast = rowIndex === rows.length - 1;
        // Keep the closing block with the last row: if the row fits but
        // the signature / closing line after it would not, the row moves
        // with it instead of leaving it alone on an empty page (13
        // cheques used to orphan «المحاسب» + its line).
        const reserve = isLast && keepWithNext > 0 && keepWithNext < freshAvail - minRowHeight
          ? keepWithNext : 0;
        if (prep.height + reserve <= limitY - y) {
          drawSegment(prep, rowIndex, prep.cellsLines, prep.blocks);
        } else if (prep.height <= freshAvail
          && (prep.height > limitY - y || y > page.margin + 66 + minRowHeight)) {
          startPage();
          drawHeader();
          drawSegment(prep, rowIndex, prep.cellsLines, prep.blocks);
        } else if (prep.height <= freshAvail) {
          drawSegment(prep, rowIndex, prep.cellsLines, prep.blocks);
        } else {
          drawSplitRow(prep, rowIndex, isLast);
        }
      });
      return api;
    },
    /** Summary cards (.doc-summary): bordered rounded boxes, value over label. */
    summaryCards(cards) {
      if (!cards.length) return api;
      const gap = 21;
      const width = (contentWidth - gap * (cards.length - 1)) / cards.length;
      // Five or six cards (a statement with opening/returns/refund) narrow
      // each box: labels wrap inside their own card at a smaller size
      // instead of running over the neighbouring card, and the row grows
      // to hold the wrapped lines.
      const labelSize = cards.length >= 6 ? 23 : cards.length === 5 ? 25 : 29;
      const labelFont = fontString(700, labelSize);
      const labelLineHeight = Math.round(labelSize * 1.4);
      const prepared = cards.map((card) => ({
        card,
        labelLines: wrapText(card.label, width - 20, labelFont, measure),
      }));
      const maxLabelLines = Math.max(...prepared.map((entry) => entry.labelLines.length));
      const height = maxLabelLines === 1 ? 128 : 84 + maxLabelLines * labelLineHeight + 12;
      ensure(height + 33);
      prepared.forEach(({ card, labelLines }, index) => {
        const x = page.margin + contentWidth - width - index * (width + gap);
        current.ops.push({ type: 'rect', x, y, width, height, fill: '#ffffff', radius: 17, stroke: CARD_BORDER, lineWidth: 3 });
        let valueSize = cards.length >= 6 ? 36 : cards.length === 5 ? 38 : 42;
        while (valueSize > 24 && measure(String(card.value), fontString(700, valueSize)) > width - 20) valueSize -= 2;
        current.ops.push({ type: 'text', x: x + width / 2, y: y + 58, text: card.value, font: fontString(700, valueSize), size: valueSize, color: DOC_TITLE, align: 'center' });
        labelLines.forEach((line, lineIndex) => {
          current.ops.push({
            type: 'text', x: x + width / 2,
            y: (maxLabelLines === 1 && cards.length <= 4 ? y + 104 : y + 84 + labelSize + lineIndex * labelLineHeight),
            text: line, font: labelFont, size: labelSize, color: '#2c3e50', align: 'center',
          });
        });
      });
      y += height + 33;
      return api;
    },
    /** Balance box (table.doc-bal): label cell tinted, value centred, on the left. */
    balanceBox(rows) {
      const width = 625;
      const labelWidth = 333;
      const rowHeight = 66;
      const height = rows.length * rowHeight;
      ensure(height + 33);
      const x = page.margin;
      rows.forEach((row, index) => {
        const top = y + index * rowHeight;
        current.ops.push({ type: 'rect', x: x + width - labelWidth, y: top, width: labelWidth, height: rowHeight, fill: TINT, radius: 0, stroke: DOC_TITLE, lineWidth: 3 });
        current.ops.push({ type: 'rect', x, y: top, width: width - labelWidth, height: rowHeight, fill: '#ffffff', radius: 0, stroke: DOC_TITLE, lineWidth: 3 });
        current.ops.push({ type: 'text', x: x + width - 25, y: top + 44, text: row.label, font: fontString(700, 33), size: 33, color: INK, align: 'right' });
        current.ops.push({ type: 'text', x: x + (width - labelWidth) / 2, y: top + 45, text: row.value, font: fontString(700, 35), size: 35, color: INK, align: 'center' });
      });
      y += height + 33;
      return api;
    },
    /** Document total (.doc-total): large, deep blue, on the left. */
    docTotal(text) {
      ensure(70);
      current.ops.push({ type: 'text', x: page.margin, y: y + 46, text, font: fontString(700, 42), size: 42, color: DOC_TITLE, align: 'left' });
      y += 70;
      return api;
    },
    /** Receiver signature (.doc-signature): label right, dotted line under it,
     *  pushed to the foot of the page like margin-top:auto in the reference. */
    receiverSignature(label) {
      const needed = 210;
      if (y + needed > page.height - page.margin - footerReserved) startPage();
      const top = Math.max(y + 60, page.height - page.margin - footerReserved - 190);
      current.ops.push({ type: 'text', x: page.margin + contentWidth, y: top + 36, text: label, font: fontString(700, 33), size: 33, color: INK, align: 'right' });
      current.ops.push({ type: 'line', x1: page.margin + contentWidth - 417, x2: page.margin + contentWidth, y: top + 150, color: '#717d7e', width: 2, dash: [2, 6] });
      y = top + 170;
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
      current.ops.push({ type: 'rect', x, y, width, height, fill: '#ffffff', radius: 17, stroke: CARD_BORDER, lineWidth: 3 });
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
        current.ops.push({ type: 'line', x1: x, x2: x + width, y: y + 80, color: '#717d7e', width: 2, dash: [2, 6] });
        current.ops.push({
          type: 'text', x: x + width, y: y + 130, text: label, font: fontString(400, 29), size: 29, color: MUTED, align: 'right',
        });
      });
      y += height;
      return api;
    },
    finish({ footerNote, brand = 'المستقبل للدواجن والأعلاف', brandLogo = null, pageLabel = 'صفحة' }) {
      const total = pages.length;
      pages.forEach((sheet, index) => {
        const footY = page.height - page.margin - 10;
        sheet.ops.push({ type: 'line', x1: page.margin, x2: page.margin + contentWidth, y: footY - 46, color: '#999999', width: 2 });
        // Footer signature: the small Almustaqbal logo beside its name on the
        // left (the reference footer side), page number on the right.
        const logoSize = 64;
        let brandX = page.margin;
        if (brandLogo) {
          sheet.ops.push({ type: 'image', x: brandX, y: footY - 52, width: logoSize, height: logoSize, source: brandLogo });
          brandX += logoSize + 12;
        }
        sheet.ops.push({
          type: 'text', x: brandX, y: footY, text: brand, font: fontString(700, 29), size: 29, color: '#444444', align: 'left',
        });
        if (footerNote) {
          sheet.ops.push({
            type: 'text', x: page.margin + contentWidth / 2, y: footY, text: footerNote, font: fontString(700, 25), size: 25, color: '#444444', align: 'center',
          });
        }
        sheet.ops.push({
          type: 'text', x: page.margin + contentWidth, y: footY, text: `${pageLabel} ${toWesternDigits(index + 1)} من ${toWesternDigits(total)}`, font: fontString(700, 25), size: 25, color: '#717d7e', align: 'right',
        });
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
        if (op.stroke) {
          ctx.strokeStyle = op.stroke;
          ctx.lineWidth = op.lineWidth || 2;
          if (op.radius) {
            const r = op.radius;
            ctx.beginPath();
            ctx.moveTo(op.x + r, op.y);
            ctx.arcTo(op.x + op.width, op.y, op.x + op.width, op.y + op.height, r);
            ctx.arcTo(op.x + op.width, op.y + op.height, op.x, op.y + op.height, r);
            ctx.arcTo(op.x, op.y + op.height, op.x, op.y, r);
            ctx.arcTo(op.x, op.y, op.x + op.width, op.y, r);
            ctx.closePath();
            ctx.stroke();
          } else {
            ctx.strokeRect(op.x, op.y, op.width, op.height);
          }
        }
      } else if (op.type === 'line') {
        ctx.strokeStyle = op.color || LINE;
        ctx.lineWidth = op.width || 2;
        ctx.setLineDash(op.dash || []);
        ctx.beginPath();
        ctx.moveTo(op.x1, op.y);
        ctx.lineTo(op.x2, op.y);
        ctx.stroke();
        ctx.setLineDash([]);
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
