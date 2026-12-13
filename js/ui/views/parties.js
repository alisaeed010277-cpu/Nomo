// Customers & suppliers: identical components parameterised by role.
import { store, todayStr } from '../../store.js';
import { ar } from '../../i18n/ar.js';
import { esc, money, dateAr, balanceLabel, downloadCsv } from '../format.js';
import { emptyState, partyDisplayName, printHeader } from '../components.js';
import { openSheet, confirmSheet } from '../sheet.js';
import { toast } from '../toast.js';
import { can } from '../../auth/permissions.js';
import { normalizeArabic, matchesQuery } from '../../domain/search.js';
import { partyBalance, agingBuckets, openDocuments } from '../../domain/ledger.js';
import { documentTotals } from '../../domain/stock.js';
import { parseMoney, formatMoney } from '../../domain/money.js';
import { openPaymentSheet } from './payments.js';
import { openDocumentSheet } from './documents.js';

const live = (s) => store.live(s);
const DOC_LABEL = { sale: ar.sale, purchase: ar.purchase, saleReturn: ar.saleReturn, purchaseReturn: ar.purchaseReturn, compensation: ar.compensation, purchaseCredit: ar.purchaseCredit };

export function renderParties(root, division, role) {
  const state = { q: '' };
  const title = role === 'customer' ? ar.customers : ar.suppliers;
  const draw = () => {
    const today = todayStr();
    const parties = live('parties')
      .filter((p) => p.division === division && (role === 'customer' ? p.isCustomer : p.isSupplier))
      .filter((p) => matchesQuery(p.name + ' ' + (p.phone || ''), state.q))
      .map((p) => ({ p, bal: partyBalance(p.id, role, store.data), aging: agingBuckets(p.id, role, store.data, today) }))
      .sort((a, b) => b.bal - a.bal);
    root.innerHTML = `
      <div class="toolbar"><h1 style="margin:0">${esc(title)}</h1><span class="spacer"></span>
        <button class="btn" id="add-party">${esc(role === 'customer' ? ar.newCustomer : ar.newSupplier)}</button></div>
      <div class="toolbar"><div class="search-box"><input id="q" placeholder="${esc(ar.search)}" value="${esc(state.q)}"></div></div>
      ${parties.length ? parties.map(({ p, bal, aging }) => `
        <a class="list-row" href="#/${division}/party/${p.id}/${role}">
          <span class="grow"><span class="title">${esc(p.name)}</span>
            <div class="muted small">${esc(p.phone || '')}${p.creditLimit && bal > p.creditLimit ? ` <span class="chip bad">${esc(ar.creditLimitWarning)}</span>` : ''}</div></span>
          ${aging.total - aging.notDue > 0 ? `<span class="chip bad">${esc(ar.overdue)}</span>` : ''}
          ${balanceLabel(bal, role)}
        </a>`).join('')
      : emptyState()}`;
    root.querySelector('#q').addEventListener('input', (e) => { state.q = e.target.value; draw(); const q = root.querySelector('#q'); q.focus(); q.setSelectionRange(q.value.length, q.value.length); });
    root.querySelector('#add-party').addEventListener('click', () => openPartySheet(division, role, null, draw));
  };
  draw();
}

export function openPartySheet(division, role, party, onDone) {
  const isNew = !party;
  const sheet = openSheet({
    title: isNew ? (role === 'customer' ? ar.newCustomer : ar.newSupplier) : ar.edit,
    bodyHtml: `
      <div class="form-grid">
        <div class="field"><label>${esc(ar.name)} *</label><input id="f-name" value="${esc(party ? party.name : '')}"></div>
        <div class="field"><label>${esc(ar.phone)}</label><input id="f-phone" inputmode="tel" value="${esc(party ? party.phone || '' : '')}"></div>
        <div class="field"><label>${esc(ar.address)}</label><input id="f-address" value="${esc(party ? party.address || '' : '')}"></div>
        <div class="field"><label>${esc(ar.creditLimit)} (${esc(ar.egp)})</label>
          <input id="f-credit" inputmode="decimal" value="${party && party.creditLimit != null ? esc(formatMoney(party.creditLimit)) : ''}"></div>
      </div>
      <div class="field"><label><input type="checkbox" id="f-customer" ${party ? (party.isCustomer ? 'checked' : '') : (role === 'customer' ? 'checked' : '')}> ${esc(ar.isCustomer)}</label>
      <label><input type="checkbox" id="f-supplier" ${party ? (party.isSupplier ? 'checked' : '') : (role === 'supplier' ? 'checked' : '')}> ${esc(ar.isSupplier)}</label></div>
      ${isNew ? `<div class="field"><label>${esc(ar.openingBalance)} (${esc(ar.egp)})</label>
        <input id="f-opening" inputmode="decimal" placeholder="0"></div>` : ''}
      <div class="field"><label>${esc(ar.notes)}</label><textarea id="f-notes" rows="2">${esc(party ? party.notes || '' : '')}</textarea></div>
      <div class="field error" id="f-error"></div>
      <div class="sheet-actions">
        <button class="btn" id="f-save">${esc(ar.save)}</button>
        <button class="btn secondary" id="f-cancel">${esc(ar.cancel)}</button>
        ${!isNew ? `<button class="btn danger" id="f-delete">${esc(ar.delete)}</button>` : ''}
      </div>`,
    onMount(s) {
      const $ = (id) => s.body.querySelector(id);
      $('#f-cancel').addEventListener('click', () => s.close());
      if (!isNew) $('#f-delete').addEventListener('click', async () => {
        const ok = await confirmSheet({
          title: ar.confirmDeleteTitle, message: ar.deleteWarning,
          confirmLabel: ar.delete, danger: true, typeToConfirm: party.name,
        });
        if (ok) { await store.softDelete('parties', party.id); toast(ar.deleted); s.close(); if (onDone) onDone(); }
      });
      $('#f-save').addEventListener('click', async () => {
        const name = $('#f-name').value.trim();
        const err = $('#f-error');
        if (!name) { err.textContent = ar.requiredField; return; }
        const norm = normalizeArabic(name);
        const dup = live('parties').some((p) => p.division === division && p.nameNormalized === norm && (!party || p.id !== party.id));
        if (dup) { err.textContent = ar.duplicateName; return; }
        const creditRaw = $('#f-credit').value.trim();
        const fields = {
          ...(party ? { id: party.id } : {}),
          division, name, nameNormalized: norm,
          phone: $('#f-phone').value.trim(), address: $('#f-address').value.trim(),
          notes: $('#f-notes').value.trim(),
          creditLimit: creditRaw === '' ? null : parseMoney(creditRaw),
          isCustomer: $('#f-customer').checked, isSupplier: $('#f-supplier').checked,
          linkGroupId: party ? party.linkGroupId || null : null,
        };
        if (!fields.isCustomer && !fields.isSupplier) fields.isCustomer = role === 'customer';
        const saved = await store.save('parties', fields, { summary: name });
        if (isNew) {
          const opening = parseMoney($('#f-opening').value);
          if (opening) {
            await store.save('openingBalances', {
              partyId: saved.id, role, amount: opening, date: todayStr(),
            }, { summary: name });
          }
        }
        toast(ar.saved);
        s.close();
        if (onDone) onDone(saved);
      });
    },
  });
  return sheet;
}

export function renderPartyDetail(root, division, partyId, role) {
  const party = store.byId('parties', partyId);
  if (!party || party.deletedAt) { root.innerHTML = emptyState(); return; }
  const draw = () => {
    const p = store.byId('parties', partyId);
    const bal = partyBalance(partyId, role, store.data);
    const aging = agingBuckets(partyId, role, store.data, todayStr());
    const docs = live('documents').filter((d) => d.partyId === partyId)
      .sort((a, b) => (a.date < b.date ? 1 : -1));
    const pays = live('payments').filter((x) => x.partyId === partyId && x.role === role)
      .sort((a, b) => (a.date < b.date ? 1 : -1));
    const opening = live('openingBalances').filter((o) => o.partyId === partyId && o.role === role);
    // statement with running balance
    const events = [];
    for (const o of opening) events.push({ date: o.date || '', label: ar.openingBalance, amount: o.amount, ref: '' });
    for (const d of docs) {
      const t = documentTotals(d);
      let amt = 0;
      if (role === 'customer') {
        if (d.type === 'sale') amt = t.total - t.paidNow;
        else if (d.type === 'saleReturn' || d.type === 'compensation') amt = -(t.total - t.paidNow);
      } else {
        if (d.type === 'purchase') amt = t.total - t.paidNow;
        else if (d.type === 'purchaseReturn' || d.type === 'purchaseCredit') amt = -(t.total - t.paidNow);
      }
      if (amt !== 0 || true) events.push({ date: d.date, label: DOC_LABEL[d.type] || d.type, amount: amt, ref: d.number, docId: d.id });
    }
    for (const pay of pays) {
      const settle = (pay.amount || 0) + (pay.discount || 0);
      const normal = (role === 'customer' && pay.direction === 'in') || (role === 'supplier' && pay.direction === 'out');
      events.push({ date: pay.date, label: normal ? (role === 'customer' ? ar.collection : ar.paymentOut) : ar.compensation, amount: normal ? -settle : settle, ref: '' });
    }
    events.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    let running = 0;
    const stmtRows = events.map((e) => {
      running += e.amount;
      return `<tr><td>${esc(dateAr(e.date))}</td><td>${esc(e.label)} ${e.ref ? `<span class="num muted">${esc(e.ref)}</span>` : ''}</td>
        <td class="num">${money(e.amount)}</td><td class="num"><b>${money(running)}</b></td></tr>`;
    }).join('');
    root.innerHTML = `
      ${printHeader(store.settings.businessName, store.settings.logo)}
      <div class="toolbar"><h1 style="margin:0">${esc(partyDisplayName(p, division))}</h1>${balanceLabel(bal, role)}
        <span class="spacer"></span>
        <button class="btn secondary no-print" id="edit-party">${esc(ar.edit)}</button>
        <button class="btn secondary no-print" id="print-stmt">${esc(ar.print)}</button>
        <button class="btn secondary no-print" id="csv-stmt">${esc(ar.exportCsv)}</button></div>
      <p class="muted">${esc(p.phone || '')} ${esc(p.address || '')}</p>
      <div class="toolbar no-print">
        <button class="btn" id="act-pay">${esc(role === 'customer' ? ar.collect : ar.pay)}</button>
        <button class="btn secondary" id="act-doc">${esc(role === 'customer' ? ar.newSale : ar.newPurchase)}</button>
        <button class="btn secondary" id="act-opening">${esc(ar.openingBalance)}</button>
      </div>
      <div class="grid kpis" style="margin-bottom:16px">
        <div class="card kpi"><div class="label">${esc(ar.notDue)}</div><div class="value num">${money(aging.notDue)}</div></div>
        <div class="card kpi"><div class="label">${esc(ar.overdue1_30)}</div><div class="value num">${money(aging.d1_30)}</div></div>
        <div class="card kpi"><div class="label">${esc(ar.overdue31_60)}</div><div class="value num">${money(aging.d31_60)}</div></div>
        <div class="card kpi"><div class="label">${esc(ar.overdue61_90)}</div><div class="value num">${money(aging.d61_90)}</div></div>
        <div class="card kpi"><div class="label">${esc(ar.overdue90)}</div><div class="value num">${money(aging.d90plus)}</div></div>
      </div>
      <h2>${esc(ar.statement)}</h2>
      <div class="table-wrap"><table><thead><tr><th>${esc(ar.date)}</th><th>${esc(ar.movements)}</th><th>${esc(ar.amount)}</th><th>${esc(ar.balance)}</th></tr></thead>
      <tbody>${stmtRows || `<tr><td colspan="4">${esc(ar.emptyHere)}</td></tr>`}</tbody></table></div>`;
    root.querySelector('#edit-party').addEventListener('click', () => openPartySheet(division, role, p, draw));
    root.querySelector('#print-stmt').addEventListener('click', () => window.print());
    root.querySelector('#csv-stmt').addEventListener('click', () => {
      let run = 0;
      const rows = [[ar.date, ar.movements, ar.amount, ar.balance]];
      for (const e of events) { run += e.amount; rows.push([e.date, `${e.label} ${e.ref}`, e.amount / 100, run / 100]); }
      downloadCsv(`statement-${p.name}.csv`, rows);
    });
    root.querySelector('#act-pay').addEventListener('click', () => openPaymentSheet(division, role, p, draw));
    root.querySelector('#act-doc').addEventListener('click', () => openDocumentSheet(division, role === 'customer' ? 'sale' : 'purchase', null, draw, p));
    root.querySelector('#act-opening').addEventListener('click', () => openOpeningSheet(p, role, draw));
  };
  draw();
}

function openOpeningSheet(party, role, onDone) {
  const existing = live('openingBalances').find((o) => o.partyId === party.id && o.role === role);
  openSheet({
    title: ar.openingBalance,
    bodyHtml: `
      <div class="field"><label>${esc(ar.amount)} (${esc(ar.egp)})</label>
        <input id="ob-amount" inputmode="decimal" value="${existing ? esc(formatMoney(existing.amount)) : ''}"></div>
      <div class="field"><label>${esc(ar.date)}</label><input id="ob-date" type="date" value="${esc(existing ? existing.date || todayStr() : todayStr())}"></div>
      <div class="sheet-actions"><button class="btn" id="ob-save">${esc(ar.save)}</button>
      <button class="btn secondary" id="ob-cancel">${esc(ar.cancel)}</button></div>`,
    onMount(s) {
      s.body.querySelector('#ob-cancel').addEventListener('click', () => s.close());
      s.body.querySelector('#ob-save').addEventListener('click', async () => {
        const amount = parseMoney(s.body.querySelector('#ob-amount').value) || 0;
        await store.save('openingBalances', {
          ...(existing ? { id: existing.id } : {}),
          partyId: party.id, role, amount, date: s.body.querySelector('#ob-date').value || todayStr(),
        }, { summary: party.name });
        toast(ar.saved); s.close(); if (onDone) onDone();
      });
    },
  });
}
export { openDocuments };
