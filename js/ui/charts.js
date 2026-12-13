// Hand-written SVG charts. No libraries.
import { esc, money } from './format.js';

export function groupedBars(groups, series) {
  // groups: [{label}], series: [{name, colour, values:[piasters]}]
  const W = 640, H = 260, padB = 34, padT = 14;
  const max = Math.max(1, ...series.flatMap((s) => s.values.map(Math.abs)));
  const gw = W / groups.length;
  const bw = Math.min(42, (gw - 24) / series.length);
  let svg = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img">`;
  svg += `<line x1="0" y1="${H - padB}" x2="${W}" y2="${H - padB}" stroke="var(--border)"/>`;
  groups.forEach((g, gi) => {
    const gx = gi * gw + (gw - bw * series.length) / 2;
    series.forEach((s, si) => {
      const v = s.values[gi] || 0;
      const h = Math.max(2, (Math.abs(v) / max) * (H - padB - padT));
      const x = gx + si * bw;
      const y = H - padB - h;
      svg += `<rect x="${x}" y="${y}" width="${bw - 4}" height="${h}" rx="5" fill="${s.colour}"><title>${esc(g.label)} — ${esc(s.name)}: ${money(v)}</title></rect>`;
    });
    svg += `<text x="${gi * gw + gw / 2}" y="${H - 10}" text-anchor="middle" font-size="15" fill="var(--muted)" font-weight="700">${esc(g.label)}</text>`;
  });
  svg += '</svg>';
  const legend = series.map((s) => `<span><span class="dot" style="background:${s.colour}"></span>${esc(s.name)}</span>`).join('');
  return svg + `<div class="legend">${legend}</div>`;
}

export function trendLine(points, colour = '#2563eb') {
  // points: [{label, value}]
  const W = 640, H = 220, padB = 30, padT = 16, padX = 18;
  const max = Math.max(1, ...points.map((p) => Math.abs(p.value)));
  const min = Math.min(0, ...points.map((p) => p.value));
  const range = max - min || 1;
  const x = (i) => padX + (i * (W - padX * 2)) / Math.max(1, points.length - 1);
  const y = (v) => padT + (1 - (v - min) / range) * (H - padB - padT);
  let svg = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img">`;
  svg += `<line x1="0" y1="${y(0)}" x2="${W}" y2="${y(0)}" stroke="var(--border)"/>`;
  const path = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
  svg += `<path d="${path}" fill="none" stroke="${colour}" stroke-width="3" stroke-linejoin="round"/>`;
  points.forEach((p, i) => {
    svg += `<circle cx="${x(i)}" cy="${y(p.value)}" r="4" fill="${colour}"><title>${esc(p.label)}: ${money(p.value)}</title></circle>`;
    if (i % 2 === 0 || points.length <= 6) {
      svg += `<text x="${x(i)}" y="${H - 8}" text-anchor="middle" font-size="12" fill="var(--muted)">${esc(p.label)}</text>`;
    }
  });
  return svg + '</svg>';
}

const DONUT_COLOURS = ['#2563eb', '#1d9e6c', '#ea7a1f', '#9333ea', '#c0392b', '#0e7490', '#b7791f', '#64748b'];
export function donut(slices) {
  // slices: [{label, value}]
  const total = slices.reduce((a, s) => a + Math.abs(s.value), 0) || 1;
  const R = 84, C = 2 * Math.PI * R;
  let offset = 0;
  let svg = `<svg class="chart" viewBox="0 0 220 220" role="img" style="max-width:240px;margin:auto">`;
  slices.forEach((s, i) => {
    const frac = Math.abs(s.value) / total;
    svg += `<circle cx="110" cy="110" r="${R}" fill="none" stroke="${DONUT_COLOURS[i % DONUT_COLOURS.length]}" stroke-width="30"
      stroke-dasharray="${(frac * C).toFixed(1)} ${C.toFixed(1)}" stroke-dashoffset="${(-offset * C).toFixed(1)}"
      transform="rotate(-90 110 110)"><title>${esc(s.label)}: ${money(s.value)}</title></circle>`;
    offset += frac;
  });
  svg += '</svg>';
  const legend = slices.map((s, i) =>
    `<span><span class="dot" style="background:${DONUT_COLOURS[i % DONUT_COLOURS.length]}"></span>${esc(s.label)} <span class="num">${money(s.value)}</span></span>`).join('');
  return svg + `<div class="legend">${legend}</div>`;
}
