// Shared UI components: searchable picker, numeric inputs, empty states, period bar.
import { ar } from '../i18n/ar.js';
import { esc, dateAr } from './format.js';
import { matchesQuery } from '../domain/search.js';
import { normalizeDigits } from '../domain/money.js';

export function emptyState(message, actionHtml = '') {
  return `<div class="empty"><div class="big">🌱</div><p>${esc(message || ar.emptyHere)}</p>${actionHtml}</div>`;
}

export function periodBar(current) {
  const opts = [['today', ar.today], ['week', ar.week], ['month', ar.month], ['custom', ar.custom]];
  return `<div class="toolbar" role="tablist" aria-label="${esc(ar.from)}">
    ${opts.map(([v, label]) => `<button class="chip ${current === v ? 'active' : ''}" data-period="${v}" role="tab" aria-selected="${current === v}">${esc(label)}</button>`).join('')}
    <span class="spacer"></span>
    <span data-custom-range style="display:${current === 'custom' ? 'flex' : 'none'};gap:8px;align-items:center">
      <input type="date" data-from aria-label="${esc(ar.from)}" style="padding:9px;border:1px solid var(--border);border-radius:10px;background:var(--surface)">
      <input type="date" data-to aria-label="${esc(ar.to)}" style="padding:9px;border:1px solid var(--border);border-radius:10px;background:var(--surface)">
    </span>
  </div>`;
}
export function bindPeriodBar(root, state, rerender) {
  root.querySelectorAll('[data-period]').forEach((b) => b.addEventListener('click', () => {
    state.period = b.dataset.period;
    rerender();
  }));
  const from = root.querySelector('[data-from]');
  const to = root.querySelector('[data-to]');
  if (from) { from.value = state.customFrom || ''; from.addEventListener('change', () => { state.customFrom = from.value; rerender(); }); }
  if (to) { to.value = state.customTo || ''; to.addEventListener('change', () => { state.customTo = to.value; rerender(); }); }
}

// Numeric input: starts blank, inputmode decimal, select-all on focus, thousands separators.
export function numericInput(id, value, placeholder = '') {
  const v = value == null || value === '' ? '' : value;
  return `<input id="${id}" class="num" inputmode="decimal" autocomplete="off"
    value="${esc(v)}" placeholder="${esc(placeholder)}">`;
}
export function bindNumericInputs(root) {
  root.querySelectorAll('input[inputmode="decimal"]').forEach((input) => {
    input.addEventListener('focus', () => input.select());
    input.addEventListener('input', () => {
      const raw = normalizeDigits(input.value);
      const m = raw.match(/^(-?)(\d*)(\.?)(\d*)$/);
      if (!m) return;
      const intPart = m[2] ? Number(m[2]).toLocaleString('en-US') : '';
      const formatted = m[1] + intPart + (m[3] ? '.' + m[4] : '');
      if (formatted !== input.value) {
        const pos = input.selectionStart;
        input.value = formatted;
        try { input.setSelectionRange(pos, pos); } catch { /* ignore */ }
      }
    });
  });
}

// Searchable picker rendered inside a container. items: [{id, label, sub}]
export function pickerHtml(id, placeholder) {
  return `<div class="field"><input id="${id}-search" placeholder="${esc(placeholder)}" autocomplete="off">
    <div class="picker-list" id="${id}-list" role="listbox"></div></div>`;
}
export function bindPicker(root, id, items, onPick, extraHtml = '') {
  const search = root.querySelector(`#${id}-search`);
  const list = root.querySelector(`#${id}-list`);
  const render = () => {
    const q = search.value;
    const filtered = items.filter((it) => matchesQuery(it.label + ' ' + (it.sub || ''), q)).slice(0, 60);
    list.innerHTML = (filtered.length
      ? filtered.map((it) => `<button type="button" data-pick="${esc(it.id)}" role="option">
          <span style="flex:1">${esc(it.label)}</span>
          ${it.sub ? `<span class="muted small">${esc(it.sub)}</span>` : ''}</button>`).join('')
      : `<div class="empty">${esc(ar.emptyHere)}</div>`) + extraHtml;
    list.querySelectorAll('[data-pick]').forEach((b) => b.addEventListener('click', () => {
      const it = items.find((x) => x.id === b.dataset.pick);
      onPick(it);
    }));
  };
  search.addEventListener('input', render);
  render();
  return render;
}

export function printHeader(businessName, logo) {
  return `<div class="print-head">
    ${logo ? `<img src="${esc(logo)}" alt="">` : ''}
    <div class="biz">${esc(businessName || ar.appName)}</div>
    <div>${esc(dateAr(new Date().toISOString().slice(0, 10)))}</div>
  </div>`;
}
export function shareText(title, text) {
  if (navigator.share) return navigator.share({ title, text }).catch(() => {});
  return Promise.resolve();
}

import { DIVISION_CONFIG } from '../config/divisions.js';
import { store } from '../store.js';
// In mixed-division screens show 'name (division)'; inside a division, plain name.
export function partyDisplayName(party, currentDivision) {
  if (!party) return '—';
  if (currentDivision && currentDivision !== 'all' && party.division === currentDivision) return party.name;
  const divName = (store.settings && store.settings.divisionNames && store.settings.divisionNames[party.division])
    || DIVISION_CONFIG[party.division].nameAr;
  return `${party.name} (${divName})`;
}
export function divisionName(id) {
  return (store.settings && store.settings.divisionNames && store.settings.divisionNames[id])
    || DIVISION_CONFIG[id].nameAr;
}
export function allocationBannerHtml() {
  return `<div class="banner" role="status"><span>⚠️ <b>${esc(ar.allocationNotSet)}</b> — ${esc(ar.allocationNotSetHint)}</span>
    <a class="btn secondary" href="#/all/expenses">${esc(ar.setAllocation)}</a></div>`;
}
