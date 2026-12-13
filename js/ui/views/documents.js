// Sales / purchases / returns / compensation documents.
import { store, todayStr, newId } from '../../store.js';
import { ar } from '../../i18n/ar.js';
import { esc, money, qty, dateAr } from '../format.js';
import { emptyState, pickerHtml, bindPicker, partyDisplayName, printHeader } from '../components.js';
import { openSheet, confirmSheet } from '../sheet.js';
import { toast } from '../toast.js';
import { can } from '../../auth/permissions.js';
import { matchesQuery } from '../../domain/search.js';
import { parseMoney, formatMoney, roundHalfUp } from '../../domain/money.js';
import { parseQty, formatQty, altToBaseQty3 } from '../../domain/qty.js';
import { documentTotals, lineNet, fefoSuggestion } from '../../domain/stock.js';
import { partyBalance } from '../../domain/ledger.js';
import { DIVISION_CONFIG, itemUnits } from '../../config/divisions.js';
import { openPartySheet } from './parties.js';
import { openItemSheet } from './items.js';

const live = (s) => store.live(s);
export const DOC_LABEL = { sale: ar.sale, purchase: ar.purchase, saleReturn: ar.saleReturn, purchaseReturn: ar.purchaseReturn, compensation: ar.compensation, purchaseCredit: ar.purchaseCredit };
const ROLE_OF = { sale: 'customer', saleReturn: 'customer', compensation: 'customer', purchase: 'supplier', purchaseReturn: 'supplier', purchaseCredit: 'supplier' };

export function renderDocuments(root, division, kind) {
  // kind: 'sales' | 'purchases'
  const types = kind === 'sales' ? ['sale', 'saleReturn', 'compensation'] : ['purchase', 'purchaseReturn', 'purchaseCredit'];
  const state = { q: '', from: '', to: '', shown: 50 };
  const draw = () => {
    let docs = live('documents')
      .filter((d) => d.division === division && types.includes(d.type))
      .filter((d) => !state.from || d.date >= state.from)
      .filter((d) => !state.to || d.date <= state.to)
      .filter((d) => {
        const party = store.byId('parties', d.partyId);
        return matchesQuery(`${d.number} ${party ? party.name : ''}`, state.q);
      })
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.createdAt < b.createdAt ? 1 : -1));
    const totalCount = docs.length;
    docs = docs.slice(0, state.shown);
    root.innerHTML = `
      <div class="toolbar"><h1 style="margin:0">${esc(kind === 'sales' ? ar.sales : ar.purchases)}</h1><span class="spacer"></span>
        <button class="btn" id="new-doc">${esc(kind === 'sales' ? ar.newSale : ar.newPurchase)}</button>
        <button class="btn secondary" id="new-return">${esc(kind === 'sales' ? ar.saleReturn : ar.purchaseReturn)}</button>
        ${kind === 'sales' ? `<button class="btn secondary" id="new-comp">${esc(ar.compensation)}</button>`
          : `<button class="btn secondary" id="new-credit">${esc(ar.purchaseCredit)}</button>`}
      </div>
      <div class="toolbar">
        <div class="search-box"><input id="q" placeholder="${esc(ar.search)}" value="${esc(state.q)}"></div>
        <input type="date" id="from" value="${esc(state.from)}" aria-label="${esc(ar.from)}" style="padding:10px;border:1px solid var(--border);border-radius:10px;background:var(--surface)">
        <input type="date" id="to" value="${esc(state.to)}" aria-label="${esc(ar.to)}" style="padding:10px;border:1px solid var(--border);border-radius:10px;background:var(--surface)">
      </div>
      ${docs.length ? `<div class="table-wrap"><table><thead><tr>
        <th>${esc(ar.invoiceNo)}</th><th>${esc(ar.date)}</th><th>${esc(kind === 'sales' ? ar.customer : ar.supplier)}</th>
        <th>${esc(ar.total)}</th><th>${esc(ar.paidNow)}</th><th>${esc(ar.remaining)}</th><th></th></tr></thead>
        <tbody>${docs.map((d) => {
          const t = documentTotals(d);
          const party = store.byId('parties', d.partyId);
          return `<tr><td><a href="#/${division}/doc/${d.id}"><span class="num">${esc(d.number)}</span></a>
            ${d.type !== types[0] ? `<span class="chip warn">${esc(DOC_LABEL[d.type])}</span>` : ''}</td>
            <td>${esc(dateAr(d.date))}</td><td>${esc(party ? party.name : '—')}</td>
            <td class="num">${money(t.total)}</td><td class="num">${money(t.paidNow)}</td>
            <td class="num">${money(t.remaining)}</td>
            <td><button class="btn ghost" data-edit="${d.id}">${esc(ar.edit)}</button></td></tr>`;
        }).join('')}</tbody></table></div>
        ${totalCount > state.shown ? `<div style="text-align:center;margin-top:14px"><button class="btn secondary" id="more">${esc(ar.more)} (${totalCount - state.shown})</button></div>` : ''}`
      : emptyState()}`;
    const q = root.querySelector('#q');
    q.addEventListener('input', () => { state.q = q.value; state.shown = 50; draw(); const nq = root.querySelector('#q'); nq.focus(); nq.setSelectionRange(nq.value.length, nq.value.length); });
    root.querySelector('#from').addEventListener('change', (e) => { state.from = e.target.value; draw(); });
    root.querySelector('#to').addEventListener('change', (e) => { state.to = e.target.value; draw(); });
    root.querySelector('#new-doc').addEventListener('click', () => openDocumentSheet(division, types[0], null, draw));
    root.querySelector('#new-return').addEventListener('click', () => openDocumentSheet(division, types[1], null, draw));
    const extra = root.querySelector('#new-comp') || root.querySelector('#new-credit');
    if (extra) extra.addEventListener('click', () => openDocumentSheet(division, types[2], null, draw));
    root.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => {
      const doc = store.byId('documents', b.dataset.edit);
      openDocumentSheet(division, doc.type, doc, draw);
    }));
    const more = root.querySelector('#more');
    if (more) more.addEventListener('click', () => { state.shown += 50; draw(); });
  };
  draw();
}

export function renderDocumentDetail(root, division, docId) {
  const doc = store.byId('documents', docId);
  if (!doc || doc.deletedAt) { root.innerHTML = emptyState(); return; }
  const draw = () => {
    const d = store.byId('documents', docId);
    const t = documentTotals(d);
    const party = store.byId('parties', d.partyId);
    const account = d.paidAccountId ? store.byId('accounts', d.paidAccountId) : null;
    root.innerHTML = `
      ${printHeader(store.settings.businessName, store.settings.logo)}
      <div class="toolbar"><h1 style="margin:0">${esc(DOC_LABEL[d.type])} <span class="num">${esc(d.number)}</span></h1>
        <span class="spacer"></span>
        <button class="btn secondary no-print" id="edit">${esc(ar.edit)}</button>
        <button class="btn secondary no-print" id="print">${esc(ar.print)}</button>
        <button class="btn secondary no-print" id="share">${esc(ar.share)}</button>
        ${(d.type === 'sale' || d.type === 'purchase') ? `<button class="btn secondary no-print" id="ret">${esc(d.type === 'sale' ? ar.saleReturn : ar.purchaseReturn)}</button>` : ''}
        <button class="btn danger no-print" id="del">${esc(ar.delete)}</button></div>
      <div class="card" style="margin-bottom:16px">
        <div><b>${esc(ROLE_OF[d.type] === 'customer' ? ar.customer : ar.supplier)}:</b> ${esc(party ? partyDisplayName(party, division) : '—')}</div>
        <div><b>${esc(ar.date)}:</b> ${esc(dateAr(d.date))} &nbsp; <b>${esc(ar.dueDate)}:</b> ${esc(dateAr(d.dueDate))}</div>
        ${account ? `<div><b>${esc(ar.account)}:</b> ${esc(account.name)}</div>` : ''}
        ${d.notes ? `<div><b>${esc(ar.notes)}:</b> ${esc(d.notes)}</div>` : ''}
      </div>
      <div class="table-wrap"><table><thead><tr><th>${esc(ar.item)}</th><th>${esc(ar.quantity)}</th>
        <th>${esc(ar.unit)}</th><th>${esc(ar.price)}</th><th>${esc(ar.discount)}</th><th>${esc(ar.total)}</th></tr></thead>
        <tbody>${(d.lines || []).map((l) => {
          const item = store.byId('items', l.itemId);
          return `<tr><td>${esc(item ? item.name : '—')}${l.lotNo ? ` <span class="muted small">${esc(l.lotNo)}</span>` : ''}</td>
            <td class="num">${qty(l.qtyInUnit3 != null ? l.qtyInUnit3 : l.qty3)}</td><td>${esc(l.unit)}</td>
            <td class="num">${money(l.unitPrice)}</td>
            <td class="num">${money(l.discountType === 'value' ? l.discountValue : 0)}</td>
            <td class="num">${money(lineNet(l))}</td></tr>`;
        }).join('')}</tbody></table></div>
      <div class="card" style="margin-top:16px">
        <div>${esc(ar.total)}: <b class="num">${money(t.gross)}</b></div>
        <div>${esc(ar.discount)}: <b class="num">${money(t.lineDiscount + t.invoiceDiscount)}</b></div>
        <div>${esc(ar.total)}: <b class="num">${money(t.total)}</b> ${esc(ar.egp)}</div>
        <div>${esc(ar.paidNow)}: <b class="num">${money(t.paidNow)}</b></div>
        <div>${esc(ar.remaining)}: <b class="num">${money(t.remaining)}</b></div>
      </div>`;
    root.querySelector('#edit').addEventListener('click', () => openDocumentSheet(division, d.type, d, draw));
    root.querySelector('#print').addEventListener('click', () => window.print());
    root.querySelector('#share').addEventListener('click', () => {
      const text = `${DOC_LABEL[d.type]} ${d.number}\n${party ? party.name : ''}\n${ar.total}: ${money(t.total)} ${ar.egp}\n${ar.remaining}: ${money(t.remaining)}`;
      if (navigator.share) navigator.share({ title: d.number, text }).catch(() => {});
      else toast(text);
    });
    const ret = root.querySelector('#ret');
    if (ret) ret.addEventListener('click', () => openDocumentSheet(division, d.type === 'sale' ? 'saleReturn' : 'purchaseReturn', null, draw, party, d));
    root.querySelector('#del').addEventListener('click', async () => {
      const ok = await confirmSheet({ title: ar.confirmDeleteTitle, message: ar.deleteWarning, confirmLabel: ar.delete, danger: true, typeToConfirm: d.number });
      if (ok) { await store.softDelete('documents', d.id, d.number); toast(ar.deleted); location.hash = `#/${division}/${ROLE_OF[d.type] === 'customer' ? 'sales' : 'purchases'}`; }
    });
  };
  draw();
}

function lastPurchasePrice(itemId) {
  const docs = live('documents').filter((d) => d.type === 'purchase')
    .sort((a, b) => (a.date < b.date ? 1 : -1));
  for (const d of docs) {
    const line = (d.lines || []).find((l) => l.itemId === itemId);
    if (line) return line.unitPrice;
  }
  return null;
}

export function openDocumentSheet(division, type, existing, onDone, presetParty = null, linkedDoc = null) {
  const cfg = DIVISION_CONFIG[division];
  const role = ROLE_OF[type];
  const isReturn = type === 'saleReturn' || type === 'purchaseReturn';
  const state = {
    party: existing ? store.byId('parties', existing.partyId) : presetParty,
    lines: existing ? structuredClone(existing.lines || [])
      : linkedDoc ? (linkedDoc.lines || []).map((l) => ({ ...l, linkedDocId: linkedDoc.id }))
      : [],
  };
  const accounts = live('accounts').filter((a) => a.active && (a.scope === 'shared' || a.scope === division));
  const sheet = openSheet({
    title: existing ? `${ar.edit} ${existing.number}` : DOC_LABEL[type],
    bodyHtml: `
      <div id="party-zone"></div>
      <div class="form-grid">
        <div class="field"><label>${esc(ar.date)}</label><input id="d-date" type="date" value="${esc(existing ? existing.date : todayStr())}"></div>
        <div class="field"><label>${esc(ar.dueDate)}</label><input id="d-due" type="date" value="${esc(existing ? existing.dueDate || existing.date : todayStr())}"></div>
      </div>
      <h3>${esc(ar.items)}</h3>
      <div id="lines"></div>
      <button class="btn secondary" id="add-line">+ ${esc(ar.item)}</button>
      <div class="form-grid" style="margin-top:16px">
        <div class="field"><label>${esc(ar.discount)} (${esc(ar.egp)})</label>
          <input id="d-invdisc" inputmode="decimal" value="${existing && existing.invoiceDiscount ? esc(formatMoney(existing.invoiceDiscount)) : ''}"></div>
        <div class="field"><label>${esc(ar.paidNow)} (${esc(ar.egp)})</label>
          <input id="d-paid" inputmode="decimal" value="${existing && existing.paidNow ? esc(formatMoney(existing.paidNow)) : ''}"></div>
        <div class="field"><label>${esc(ar.account)}</label>
          <select id="d-account">${accounts.map((a) => `<option value="${a.id}" ${existing && existing.paidAccountId === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></div>
      </div>
      <div class="field"><label>${esc(ar.notes)}</label><input id="d-notes" value="${esc(existing ? existing.notes || '' : '')}"></div>
      <div class="field error" id="d-error"></div>
      <div class="field hint" id="d-warn"></div>
      <div class="totals-bar" id="d-totals"></div>
      <div class="sheet-actions">
        <button class="btn" id="d-save">${esc(ar.save)}</button>
        ${!existing ? `<button class="btn secondary" id="d-save-new">${esc(ar.saveAndNew)}</button>` : ''}
        <button class="btn secondary" id="d-cancel">${esc(ar.cancel)}</button>
      </div>`,
    onMount(s) {
      const $ = (id) => s.body.querySelector(id);
      const partyZone = $('#party-zone');
      const renderParty = () => {
        if (state.party) {
          const bal = partyBalance(state.party.id, role, store.data);
          partyZone.innerHTML = `<div class="field"><label>${esc(role === 'customer' ? ar.customer : ar.supplier)}</label>
            <div class="list-row" style="margin:0"><span class="grow"><span class="title">${esc(state.party.name)}</span>
            <div class="muted small">${esc(ar.balance)}: <span class="num">${money(bal)}</span></div></span>
            <button class="btn ghost" id="change-party">${esc(ar.edit)}</button></div></div>`;
          partyZone.querySelector('#change-party').addEventListener('click', () => { state.party = null; renderParty(); });
        } else {
          const parties = live('parties')
            .filter((p) => p.division === division && (role === 'customer' ? p.isCustomer : p.isSupplier))
            .map((p) => ({ id: p.id, label: p.name, sub: p.phone || '' }));
          partyZone.innerHTML = `<label style="font-weight:700">${esc(role === 'customer' ? ar.customer : ar.supplier)} *</label>`
            + pickerHtml('party', ar.search);
          bindPicker(partyZone, 'party', parties, (it) => {
            state.party = store.byId('parties', it.id);
            renderParty(); updateTotals();
          }, `<button type="button" class="btn ghost" id="quick-party">+ ${esc(ar.quickAdd)}</button>`);
          const qp = partyZone.querySelector('#quick-party');
          if (qp) qp.addEventListener('click', () => openPartySheet(division, role, null, (saved) => {
            if (saved) { state.party = saved; renderParty(); }
          }));
        }
      };
      const renderLines = () => {
        const host = $('#lines');
        host.innerHTML = state.lines.map((line, idx) => {
          const item = store.byId('items', line.itemId);
          const units = item ? itemUnits(item) : [{ name: line.unit, factor: 1 }];
          const st = item ? store.stock.items.get(item.id) : null;
          const priceHint = cfg.flags.priceChangeHint && type === 'purchase' && item
            ? (() => { const last = lastPurchasePrice(item.id); return last != null && line.unitPrice && last !== line.unitPrice
                ? `<div class="hint">${esc(ar.priceChanged)}: <span class="num">${money(last)}</span> ← <span class="num">${money(line.unitPrice)}</span></div>` : ''; })()
            : '';
          const fefo = cfg.flags.fefo && type === 'sale' && item ? fefoSuggestion(store.stock, item.id) : null;
          return `<div class="line-editor" data-line="${idx}">
            <div style="display:flex;gap:8px;align-items:center">
              <b style="flex:1">${esc(item ? item.name : '—')}</b>
              ${item && item.tracksStock ? `<span class="chip">${esc(ar.stock)}: <span class="num">${qty(st ? st.qty3 : 0)}</span></span>` : ''}
              <button class="btn ghost" data-remove="${idx}" aria-label="${esc(ar.delete)}">✕</button>
            </div>
            ${fefo ? `<div class="hint">${esc(ar.fefoHint)}: ${esc(fefo.lotNo || '')} ${esc(dateAr(fefo.expiry))}</div>` : ''}
            <div class="form-grid">
              <div class="field"><label>${esc(ar.quantity)}</label>
                <input data-f="qty" inputmode="decimal" value="${line.qtyInUnit3 ? esc(formatQty(line.qtyInUnit3)) : ''}"></div>
              <div class="field"><label>${esc(ar.unit)}</label>
                <select data-f="unit">${units.map((u) => `<option value="${esc(u.name)}" data-factor="${u.factor}" ${line.unit === u.name ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}</select></div>
              <div class="field"><label>${esc(ar.price)} (${esc(ar.egp)})</label>
                <input data-f="price" inputmode="decimal" value="${line.unitPrice ? esc(formatMoney(line.unitPrice)) : ''}">${priceHint}</div>
              <div class="field"><label>${esc(ar.discount)} (${esc(ar.egp)})</label>
                <input data-f="discount" inputmode="decimal" value="${line.discountType === 'value' && line.discountValue ? esc(formatMoney(line.discountValue)) : ''}"></div>
              ${division === 'meds' && type === 'purchase' ? `
              <div class="field"><label>${esc(ar.lotNo)} *</label><input data-f="lot" value="${esc(line.lotNo || '')}"></div>
              <div class="field"><label>${esc(ar.expiry)} *</label><input data-f="expiry" type="date" value="${esc(line.expiry || '')}"></div>` : ''}
            </div>
            <div class="muted small">${esc(ar.total)}: <b class="num" data-line-total>${money(lineNet(line))}</b></div>
          </div>`;
        }).join('') || `<p class="muted">${esc(ar.emptyHere)}</p>`;
        host.querySelectorAll('[data-line]').forEach((el) => {
          const idx = Number(el.dataset.line);
          const line = state.lines[idx];
          const item = store.byId('items', line.itemId);
          el.querySelector('[data-remove]').addEventListener('click', () => { state.lines.splice(idx, 1); renderLines(); updateTotals(); });
          el.querySelectorAll('[data-f]').forEach((input) => {
            input.addEventListener('input', () => {
              const f = input.dataset.f;
              if (f === 'qty') line.qtyInUnit3 = parseQty(input.value) || 0;
              else if (f === 'price') line.unitPrice = parseMoney(input.value) || 0;
              else if (f === 'discount') { line.discountType = 'value'; line.discountValue = parseMoney(input.value) || 0; }
              else if (f === 'lot') line.lotNo = input.value;
              else if (f === 'expiry') line.expiry = input.value;
              else if (f === 'unit') line.unit = input.value;
              const factor = currentFactor(el, item);
              line.qty3 = altToBaseQty3(line.qtyInUnit3 || 0, factor);
              el.querySelector('[data-line-total]').textContent = money(lineNet(line));
              updateTotals();
            });
            input.addEventListener('focus', () => { if (input.select) input.select(); });
          });
        });
      };
      const currentFactor = (el, item) => {
        const sel = el.querySelector('[data-f="unit"]');
        if (!sel) return 1;
        const opt = sel.options[sel.selectedIndex];
        return Number(opt ? opt.dataset.factor : 1) || 1;
      };
      const updateTotals = () => {
        const fake = { lines: state.lines, invoiceDiscount: parseMoney($('#d-invdisc').value) || 0, paidNow: parseMoney($('#d-paid').value) || 0 };
        const t = documentTotals(fake);
        $('#d-totals').innerHTML = `
          <span>${esc(ar.total)}: <span class="num">${money(t.total)}</span></span>
          <span>${esc(ar.paidNow)}: <span class="num">${money(t.paidNow)}</span></span>
          <span>${esc(ar.remaining)}: <span class="num">${money(t.remaining)}</span></span>`;
        const warns = [];
        if (type === 'sale' && store.settings.allowNegativeStock) {
          for (const line of state.lines) {
            const item = store.byId('items', line.itemId);
            if (!item || !item.tracksStock) continue;
            const st = store.stock.items.get(item.id);
            const available = (st ? st.qty3 : 0) + (existing ? existingLineQty(existing, item.id) : 0);
            if (line.qty3 > available) warns.push(`${ar.negativeStockWarning}: ${item.name}`);
          }
        }
        if (state.party && state.party.creditLimit != null && role === 'customer' && type === 'sale') {
          const bal = partyBalance(state.party.id, 'customer', store.data);
          if (bal + t.remaining > state.party.creditLimit) warns.push(ar.creditLimitWarning);
        }
        $('#d-warn').textContent = warns.join(' • ');
      };
      const existingLineQty = (doc, itemId) => (doc.lines || []).filter((l) => l.itemId === itemId).reduce((a, l) => a + (l.qty3 || 0), 0);

      $('#add-line').addEventListener('click', () => {
        const items = live('items').filter((i) => i.division === division && i.active)
          .map((i) => ({ id: i.id, label: i.name, sub: i.baseUnit }));
        const pickSheet = openSheet({
          title: ar.item,
          bodyHtml: pickerHtml('itempick', ar.search),
          onMount(ps) {
            bindPicker(ps.body, 'itempick', items, (it) => {
              const item = store.byId('items', it.id);
              const price = type === 'purchase' || type === 'purchaseReturn'
                ? (lastPurchasePrice(item.id) || item.defaultCost || 0)
                : (item.defaultSalePrice || 0);
              state.lines.push({
                itemId: item.id, qty3: 0, qtyInUnit3: 0, unit: item.baseUnit,
                unitPrice: price, discountType: 'none', discountValue: 0,
                lotNo: '', expiry: '', linkedDocId: linkedDoc ? linkedDoc.id : null,
              });
              pickSheet.close();
              renderLines(); updateTotals();
            }, `<button type="button" class="btn ghost" id="quick-item">+ ${esc(ar.quickAdd)}</button>`);
            const qi = ps.body.querySelector('#quick-item');
            if (qi) qi.addEventListener('click', () => openItemSheet(division, null, (saved) => {
              if (saved) {
                state.lines.push({
                  itemId: saved.id, qty3: 0, qtyInUnit3: 0, unit: saved.baseUnit,
                  unitPrice: type.startsWith('purchase') ? saved.defaultCost : saved.defaultSalePrice,
                  discountType: 'none', discountValue: 0, lotNo: '', expiry: '', linkedDocId: null,
                });
                pickSheet.close(); renderLines(); updateTotals();
              }
            }));
          },
        });
      });
      ['#d-invdisc', '#d-paid'].forEach((id) => $(id).addEventListener('input', updateTotals));
      $('#d-cancel').addEventListener('click', () => s.close());

      const doSave = async (andNew) => {
        const err = $('#d-error');
        err.textContent = '';
        if (!state.party) { err.textContent = `${ar.requiredField}: ${role === 'customer' ? ar.customer : ar.supplier}`; return; }
        const validLines = state.lines.filter((l) => l.qty3 > 0);
        if (!validLines.length) { err.textContent = `${ar.requiredField}: ${ar.items}`; return; }
        if (division === 'meds' && type === 'purchase') {
          if (validLines.some((l) => !l.lotNo || !l.expiry)) { err.textContent = ar.expiryRequired; return; }
        }
        const date = $('#d-date').value || todayStr();
        if (store.isMonthClosed(date) && !existing) { err.textContent = ar.periodLocked; return; }
        if (existing && store.isMonthClosed(existing.date)) { err.textContent = ar.periodLocked; return; }
        const paidNow = parseMoney($('#d-paid').value) || 0;
        const fields = {
          ...(existing ? { id: existing.id } : {}),
          type, division, partyId: state.party.id,
          number: existing ? existing.number : await store.nextDocumentNumber(division, type),
          date, dueDate: $('#d-due').value || date,
          lines: validLines.map((l) => ({ ...l })),
          invoiceDiscount: parseMoney($('#d-invdisc').value) || 0,
          paidNow,
          paidAccountId: paidNow ? $('#d-account').value : null,
          notes: $('#d-notes').value.trim(),
          status: 'posted',
        };
        const saved = await store.save('documents', fields, { summary: fields.number });
        toast(ar.saved);
        if (andNew) {
          state.lines = [];
          $('#d-paid').value = ''; $('#d-invdisc').value = ''; $('#d-notes').value = '';
          renderLines(); updateTotals();
        } else {
          s.close();
        }
        if (onDone) onDone(saved);
      };
      $('#d-save').addEventListener('click', () => doSave(false));
      const saveNew = $('#d-save-new');
      if (saveNew) saveNew.addEventListener('click', () => doSave(true));

      renderParty();
      renderLines();
      updateTotals();
    },
  });
  return sheet;
}
export { newId, roundHalfUp };
