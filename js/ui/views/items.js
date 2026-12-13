import { store, todayStr } from '../../store.js';
import { ar } from '../../i18n/ar.js';
import { esc, money, qty, dateAr } from '../format.js';
import { emptyState } from '../components.js';
import { openSheet, confirmSheet } from '../sheet.js';
import { toast } from '../toast.js';
import { can } from '../../auth/permissions.js';
import { normalizeArabic, matchesQuery } from '../../domain/search.js';
import { parseMoney, formatMoney } from '../../domain/money.js';
import { parseQty, formatQty } from '../../domain/qty.js';
import { DIVISION_CONFIG, defaultAltUnits } from '../../config/divisions.js';
import { nearExpiry } from '../../domain/reports.js';

const live = (s) => store.live(s);

export function renderItems(root, division) {
  const state = { q: '' };
  const draw = () => {
    const items = live('items')
      .filter((i) => i.division === division)
      .filter((i) => matchesQuery(i.name, state.q))
      .sort((a, b) => a.name.localeCompare(b.name, 'ar'));
    const expiryAlerts = division === 'meds' ? nearExpiry(store.data, store.stock, todayStr(), 90) : [];
    root.innerHTML = `
      <div class="toolbar"><h1 style="margin:0">${esc(ar.items)}</h1><span class="spacer"></span>
        <button class="btn" id="add-item">${esc(ar.newItem)}</button></div>
      <div class="toolbar"><div class="search-box"><input id="q" placeholder="${esc(ar.search)}" value="${esc(state.q)}"></div></div>
      ${expiryAlerts.length ? `<div class="banner">⚠️ ${esc(ar.nearExpiry)}: ${expiryAlerts.map((r) => `${esc(r.item.name)} (${esc(dateAr(r.expiry))})`).join('، ')}</div>` : ''}
      ${items.length ? items.map((item) => {
        const st = store.stock.items.get(item.id) || { qty3: 0, value: 0 };
        const low = item.tracksStock && item.minStock && st.qty3 <= item.minStock;
        return `<a class="list-row" href="#/${division}/item/${item.id}">
          <span class="grow"><span class="title">${esc(item.name)}</span>
            <div class="muted small">${esc(item.baseUnit)}${item.active ? '' : ' • ' + esc(ar.inactive)}</div></span>
          ${low ? `<span class="chip warn">${esc(ar.lowStock)}</span>` : ''}
          ${item.tracksStock ? `<span class="chip ${st.qty3 < 0 ? 'bad' : ''}">${esc(ar.stock)}: <span class="num">${qty(st.qty3)}</span></span>` : ''}
          ${can('viewCostProfit', division) && item.tracksStock ? `<span class="chip num">${money(st.value)}</span>` : ''}
        </a>`;
      }).join('') : emptyState()}`;
    root.querySelector('#q').addEventListener('input', (e) => { state.q = e.target.value; draw(); const q = root.querySelector('#q'); q.focus(); q.setSelectionRange(q.value.length, q.value.length); });
    root.querySelector('#add-item').addEventListener('click', () => openItemSheet(division, null, draw));
  };
  draw();
}

export function openItemSheet(division, item, onDone) {
  const cfg = DIVISION_CONFIG[division];
  const isNew = !item;
  const attrs = item ? item.attrs || {} : {};
  openSheet({
    title: isNew ? ar.newItem : ar.edit,
    bodyHtml: `
      <div class="form-grid">
        <div class="field"><label>${esc(ar.name)} *</label><input id="i-name" value="${esc(item ? item.name : '')}"></div>
        <div class="field"><label>${esc(ar.unit)}</label><input id="i-unit" value="${esc(item ? item.baseUnit : cfg.baseUnit)}"></div>
        <div class="field"><label>${esc(ar.defaultSalePrice)} (${esc(ar.egp)})</label>
          <input id="i-price" inputmode="decimal" value="${item && item.defaultSalePrice ? esc(formatMoney(item.defaultSalePrice)) : ''}"></div>
        <div class="field"><label>${esc(ar.defaultCost)} (${esc(ar.egp)})</label>
          <input id="i-cost" inputmode="decimal" value="${item && item.defaultCost ? esc(formatMoney(item.defaultCost)) : ''}"></div>
        <div class="field"><label>${esc(ar.minStock)}</label>
          <input id="i-min" inputmode="decimal" value="${item && item.minStock ? esc(formatQty(item.minStock)) : ''}"></div>
        ${cfg.attrs.map((a) => `<div class="field"><label>${esc(a.labelAr)}</label>
          <input id="i-attr-${a.key}" ${a.numeric ? 'inputmode="decimal"' : ''} value="${esc(attrs[a.key] != null ? attrs[a.key] : '')}"></div>`).join('')}
      </div>
      <div class="field">
        <label><input type="checkbox" id="i-tracks" ${!item ? (cfg.tracksStockDefault ? 'checked' : '') : (item.tracksStock ? 'checked' : '')}> ${esc(ar.tracksStock)}</label>
        <label><input type="checkbox" id="i-active" ${!item || item.active ? 'checked' : ''}> ${esc(ar.active)}</label>
      </div>
      <div class="field error" id="i-error"></div>
      <div class="sheet-actions">
        <button class="btn" id="i-save">${esc(ar.save)}</button>
        <button class="btn secondary" id="i-cancel">${esc(ar.cancel)}</button>
        ${!isNew ? `<button class="btn danger" id="i-delete">${esc(ar.delete)}</button>` : ''}
      </div>`,
    onMount(s) {
      const $ = (id) => s.body.querySelector(id);
      $('#i-cancel').addEventListener('click', () => s.close());
      if (!isNew) $('#i-delete').addEventListener('click', async () => {
        const ok = await confirmSheet({ title: ar.confirmDeleteTitle, message: ar.deleteWarning, confirmLabel: ar.delete, danger: true, typeToConfirm: item.name });
        if (ok) { await store.softDelete('items', item.id); toast(ar.deleted); s.close(); if (onDone) onDone(); }
      });
      $('#i-save').addEventListener('click', async () => {
        const name = $('#i-name').value.trim();
        if (!name) { $('#i-error').textContent = ar.requiredField; return; }
        const norm = normalizeArabic(name);
        const dup = live('items').some((i) => i.division === division && i.nameNormalized === norm && (!item || i.id !== item.id));
        if (dup) { $('#i-error').textContent = ar.duplicateName; return; }
        const newAttrs = {};
        for (const a of cfg.attrs) {
          const v = $(`#i-attr-${a.key}`).value.trim();
          newAttrs[a.key] = a.numeric ? (Number(v) || null) : v;
        }
        const saved = await store.save('items', {
          ...(item ? { id: item.id } : {}),
          division, name, nameNormalized: norm,
          baseUnit: $('#i-unit').value.trim() || cfg.baseUnit,
          altUnits: defaultAltUnits(division, newAttrs),
          defaultSalePrice: parseMoney($('#i-price').value) || 0,
          defaultCost: parseMoney($('#i-cost').value) || 0,
          minStock: parseQty($('#i-min').value) || 0,
          tracksStock: $('#i-tracks').checked,
          active: $('#i-active').checked,
          attrs: newAttrs,
        }, { summary: name });
        toast(ar.saved); s.close(); if (onDone) onDone(saved);
      });
    },
  });
}

export function renderItemDetail(root, division, itemId) {
  const item = store.byId('items', itemId);
  if (!item || item.deletedAt) { root.innerHTML = emptyState(); return; }
  const draw = () => {
    const it = store.byId('items', itemId);
    const st = store.stock.items.get(itemId) || { qty3: 0, value: 0, avgCost: 0, lots: [] };
    const movements = store.stock.movements.filter((m) => m.itemId === itemId)
      .sort((a, b) => (a.date < b.date ? 1 : -1));
    const cfg = DIVISION_CONFIG[division];
    root.innerHTML = `
      <div class="toolbar"><h1 style="margin:0">${esc(it.name)}</h1><span class="spacer"></span>
        <button class="btn secondary" id="edit-item">${esc(ar.edit)}</button></div>
      <div class="grid kpis" style="margin-bottom:16px">
        <div class="card kpi"><div class="label">${esc(ar.stock)} (${esc(it.baseUnit)})</div><div class="value num">${qty(st.qty3)}</div></div>
        ${can('viewCostProfit', division) ? `
        <div class="card kpi"><div class="label">${esc(ar.stockValue)}</div><div class="value num">${money(st.value)}</div></div>
        <div class="card kpi"><div class="label">${esc(ar.avgCost)}</div><div class="value num">${money(Math.round(st.avgCost || 0))}</div></div>` : ''}
        <div class="card kpi"><div class="label">${esc(ar.defaultSalePrice)}</div><div class="value num">${money(it.defaultSalePrice)}</div></div>
      </div>
      ${cfg.attrs.some((a) => it.attrs && it.attrs[a.key]) ? `<div class="card" style="margin-bottom:16px">
        ${cfg.attrs.filter((a) => it.attrs && it.attrs[a.key]).map((a) => `<div><b>${esc(a.labelAr)}:</b> ${esc(it.attrs[a.key])}</div>`).join('')}
      </div>` : ''}
      ${division === 'meds' && st.lots && st.lots.length ? `<h2>${esc(ar.lotNo)} / ${esc(ar.expiry)}</h2>
        <div class="table-wrap" style="margin-bottom:16px"><table><thead><tr><th>${esc(ar.lotNo)}</th><th>${esc(ar.expiry)}</th><th>${esc(ar.quantity)}</th></tr></thead>
        <tbody>${st.lots.map((l) => `<tr><td>${esc(l.lotNo || '—')}</td><td>${esc(dateAr(l.expiry))}</td><td class="num">${qty(l.qty3)}</td></tr>`).join('')}</tbody></table></div>` : ''}
      <h2>${esc(ar.stockCard)}</h2>
      <div class="table-wrap"><table><thead><tr><th>${esc(ar.date)}</th><th>${esc(ar.movements)}</th><th>${esc(ar.quantity)}</th><th>${esc(ar.unitCost)}</th></tr></thead>
      <tbody>${movements.length ? movements.map((m) => `<tr><td>${esc(dateAr(m.date))}</td>
        <td>${esc({ sale: ar.sale, purchase: ar.purchase, saleReturn: ar.saleReturn, purchaseReturn: ar.purchaseReturn }[m.refType] || m.refType)}</td>
        <td class="num ${m.qty3 < 0 ? 'negative' : 'positive'}">${qty(m.qty3)}</td>
        <td class="num">${can('viewCostProfit', division) ? money(m.unitCost) : '—'}</td></tr>`).join('')
        : `<tr><td colspan="4">${esc(ar.emptyHere)}</td></tr>`}</tbody></table></div>`;
    root.querySelector('#edit-item').addEventListener('click', () => openItemSheet(division, it, draw));
  };
  draw();
}
