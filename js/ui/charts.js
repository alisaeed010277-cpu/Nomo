// Hand-written SVG charts. No chart library, no remote assets.

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs, text) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null) continue;
    node.setAttribute(key, String(value));
  }
  if (text !== undefined) node.textContent = text;
  return node;
}

function niceMax(value) {
  if (!value || value <= 0) return 100;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const scaled = value / magnitude;
  const step = scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 5 ? 5 : 10;
  return step * magnitude;
}

/** Grouped bars: series [{key, label, color, values:[]}], labels: string[] */
export function barChart({ series, labels, height = 200, formatValue }) {
  const width = 640;
  const padding = { top: 16, right: 12, bottom: 34, left: 12 };
  const chartHeight = height - padding.top - padding.bottom;
  const chartWidth = width - padding.left - padding.right;
  const max = niceMax(Math.max(1, ...series.flatMap((entry) => entry.values.map((value) => Math.abs(value)))));
  const groupWidth = chartWidth / Math.max(1, labels.length);
  const barWidth = Math.max(4, (groupWidth * 0.6) / Math.max(1, series.length));
  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, class: 'chart', role: 'img' });
  for (let line = 0; line <= 4; line += 1) {
    const y = padding.top + (chartHeight * line) / 4;
    svg.appendChild(svgEl('line', { x1: padding.left, x2: width - padding.right, y1: y, y2: y, class: 'chart__grid' }));
  }
  labels.forEach((label, labelIndex) => {
    const groupX = padding.left + groupWidth * labelIndex + groupWidth * 0.2;
    series.forEach((entry, seriesIndex) => {
      const value = entry.values[labelIndex] || 0;
      const barHeight = max ? (Math.abs(value) / max) * chartHeight : 0;
      const x = groupX + barWidth * seriesIndex;
      const y = padding.top + chartHeight - barHeight;
      const bar = svgEl('rect', {
        x, y, width: barWidth - 2, height: Math.max(0, barHeight), rx: 4, class: `chart__bar chart__bar--${seriesIndex}`,
      });
      bar.appendChild(svgEl('title', {}, `${entry.label}: ${formatValue ? formatValue(value) : value}`));
      svg.appendChild(bar);
    });
    svg.appendChild(svgEl('text', {
      x: padding.left + groupWidth * labelIndex + groupWidth / 2,
      y: height - 12,
      'text-anchor': 'middle',
      class: 'chart__label',
    }, label));
  });
  return svg;
}

/** Line chart: points [{label, value}] */
export function lineChart({ points, height = 190, formatValue }) {
  const width = 640;
  const padding = { top: 16, right: 16, bottom: 30, left: 16 };
  const chartWidth = width - padding.left - padding.right;
  const chartHeight = height - padding.top - padding.bottom;
  const max = niceMax(Math.max(1, ...points.map((point) => Math.abs(point.value))));
  const step = points.length > 1 ? chartWidth / (points.length - 1) : 0;
  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, class: 'chart', role: 'img' });
  for (let line = 0; line <= 4; line += 1) {
    const y = padding.top + (chartHeight * line) / 4;
    svg.appendChild(svgEl('line', { x1: padding.left, x2: width - padding.right, y1: y, y2: y, class: 'chart__grid' }));
  }
  const coords = points.map((point, index) => ({
    x: padding.left + step * index,
    y: padding.top + chartHeight - (Math.abs(point.value) / max) * chartHeight,
    point,
  }));
  const nonZero = coords.filter((coord) => coord.point.value !== 0);
  const show = (value) => (formatValue ? formatValue(value) : String(value));
  // One month of data is one month, not a diagonal: a single bar with its value.
  if (nonZero.length === 1) {
    const coord = nonZero[0];
    const barWidth = Math.min(48, Math.max(14, chartWidth / Math.max(coords.length, 1) - 6));
    svg.appendChild(svgEl('rect', {
      x: coord.x - barWidth / 2,
      y: coord.y,
      width: barWidth,
      height: Math.max(2, padding.top + chartHeight - coord.y),
      class: 'chart__bar',
    }));
  } else if (coords.length > 1) {
    const path = coords.map((coord, index) => `${index === 0 ? 'M' : 'L'}${coord.x.toFixed(1)},${coord.y.toFixed(1)}`).join(' ');
    svg.appendChild(svgEl('path', { d: path, class: 'chart__line' }));
  }
  // The scale, so the picture can be read without hovering anything.
  svg.appendChild(svgEl('text', { x: width / 2, y: padding.top - 2, 'text-anchor': 'middle', class: 'chart__label chart__label--max' }, show(max)));
  // On a narrow screen the axis label plus the peak and the latest value is what reads;
  // more than that collides at 390.
  const peak = nonZero.reduce((best, coord) => (!best || coord.point.value > best.point.value ? coord : best), null);
  const latest = nonZero[nonZero.length - 1] || null;
  const labelledCoords = new Set([peak, latest].filter(Boolean));
  coords.forEach((coord, index) => {
    const circle = svgEl('circle', { cx: coord.x, cy: coord.y, r: 3.5, class: 'chart__dot' });
    circle.appendChild(svgEl('title', {}, `${coord.point.label}: ${show(coord.point.value)}`));
    svg.appendChild(circle);
    if (index % Math.ceil(coords.length / 6) === 0) {
      svg.appendChild(svgEl('text', { x: coord.x, y: height - 10, 'text-anchor': 'middle', class: 'chart__label' }, coord.point.label));
    }
    if (labelledCoords.has(coord)) {
      // keep the label inside the frame at either edge
      const labelX = Math.min(width - padding.right - 34, Math.max(padding.left + 34, coord.x));
      svg.appendChild(svgEl('text', { x: labelX, y: coord.y - 8, 'text-anchor': 'middle', class: 'chart__value' }, show(coord.point.value)));
    }
  });
  return svg;
}

/** Donut: slices [{label, value, colorIndex}] */
export function donutChart({ slices, size = 180, formatValue }) {
  const total = slices.reduce((sum, slice) => sum + Math.max(0, slice.value), 0);
  const radius = size / 2;
  const inner = radius * 0.6;
  const svg = svgEl('svg', { viewBox: `0 0 ${size} ${size}`, class: 'chart chart--donut', role: 'img' });
  if (total === 0) {
    svg.appendChild(svgEl('circle', { cx: radius, cy: radius, r: (radius + inner) / 2, class: 'chart__ring-empty', 'stroke-width': radius - inner }));
    return svg;
  }
  let angle = -Math.PI / 2;
  slices.forEach((slice, index) => {
    const value = Math.max(0, slice.value);
    if (value === 0) return;
    const sweep = (value / total) * Math.PI * 2;
    const outerStart = { x: radius + radius * 0.96 * Math.cos(angle), y: radius + radius * 0.96 * Math.sin(angle) };
    const outerEnd = { x: radius + radius * 0.96 * Math.cos(angle + sweep), y: radius + radius * 0.96 * Math.sin(angle + sweep) };
    const innerEnd = { x: radius + inner * Math.cos(angle + sweep), y: radius + inner * Math.sin(angle + sweep) };
    const innerStart = { x: radius + inner * Math.cos(angle), y: radius + inner * Math.sin(angle) };
    const large = sweep > Math.PI ? 1 : 0;
    const path = [
      `M${outerStart.x.toFixed(2)},${outerStart.y.toFixed(2)}`,
      `A${radius * 0.96},${radius * 0.96} 0 ${large} 1 ${outerEnd.x.toFixed(2)},${outerEnd.y.toFixed(2)}`,
      `L${innerEnd.x.toFixed(2)},${innerEnd.y.toFixed(2)}`,
      `A${inner},${inner} 0 ${large} 0 ${innerStart.x.toFixed(2)},${innerStart.y.toFixed(2)}`,
      'Z',
    ].join(' ');
    const sliceNode = svgEl('path', { d: path, class: `chart__slice chart__slice--${index % 6}` });
    sliceNode.appendChild(svgEl('title', {}, `${slice.label}: ${formatValue ? formatValue(slice.value) : slice.value}`));
    svg.appendChild(sliceNode);
    angle += sweep;
  });
  return svg;
}

export function chartLegend(items) {
  const wrapper = document.createElement('div');
  wrapper.className = 'chart-legend';
  items.forEach((item, index) => {
    const entry = document.createElement('span');
    entry.className = 'chart-legend__item';
    const dot = document.createElement('span');
    dot.className = `chart-legend__dot chart-legend__dot--${item.colorIndex === undefined ? index % 6 : item.colorIndex}`;
    entry.appendChild(dot);
    const label = document.createElement('span');
    label.textContent = item.label;
    entry.appendChild(label);
    if (item.value !== undefined) {
      const value = document.createElement('strong');
      value.textContent = item.value;
      entry.appendChild(value);
    }
    wrapper.appendChild(entry);
  });
  return wrapper;
}
