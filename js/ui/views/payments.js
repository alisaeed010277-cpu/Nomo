import { store, todayStr } from '../../store.js';
import { ar } from '../../i18n/ar.js';
import { esc, money, dateAr } from '../format.js';
import { pickerHtml, bindPicker } from '../components.js';
import { openSheet } from '../sheet.js';
import { toast } from '../toast.js';
import { parseMoney } from '../../domain/money.js';
import { partyBalance, openDocuments } from '../../domain/ledger.js';
import { openPartySheet } from './parties.js';

const live = (s) => store.live(s);

export function openPaymentSheet(division, role, presetParty = null, onDone) {
  const state = { party: presetParty };
  const accounts = live('accounts').filter((a) => a.active && (a.scope === 'shared' || a.scope === division));
  openSheet({
    title: role === 'customer' ? ar.collection : ar.paymentOut,
    bodyHtml: `
      <div id="pay-party"></div>
      <div class="form-grid">
        <div class="field"><label>${esc(ar.amount)} (${esc(ar.egp)}) *</label><input id="p-amount" inputmode="decimal"></div>
        <div class="field"><label>${esc(ar.discount)} (${esc(ar.egp)})</label><input id="p-discount" inputmode="decimal"></div>
        <div class="field"><label>${esc(ar.date)}</label><input id="p-date" type="date" value="${esc(todayStr())}"></div>
        <div class="field"><label>${esc(ar.account)}</label>
          <select id="p-account">${accounts.map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join('')}</select></div>
        <div class="field"><label>${esc(ar.method)}</label>
          <select id="p-method"><option value="cash">${esc(ar.cash)}</option><option value="transfer">${esc(ar.transfer)}</option></select></div>
      </div>
      <div id="alloc-zone"></div>
      <div class="field"><label>${esc(ar.notes)}</label><input id="p-note"></div>
      <div class="field error" id="p-error"></div>
      <div class="field hint" id="p-warn"></div>
      <div class="sheet-actions">
        <button class="btn" id="p-save">${esc(ar.save)}</button>
        <button class="btn secondary" id="p-cancel">${esc(ar.cancel)}</button>
      </div>`,
    onMount(s) {
      const $ = (id) => s.body.querySelector(id);
      const renderParty = () => {
        const zone = $('#pay-party');
        if (state.party) {
          const bal = partyBalance(state.party.id, role, store.data);
          zone.innerHTML = `<div class="field"><label>${esc(role === 'customer' ? ar.customer : ar.supplier)}</label>
            <div class="list-row" style="margin:0"><span class="grow"><span class="title">${esc(state.party.name)}</span>
            <div class="muted small">${esc(ar.balance)}: <span class="num">${money(bal)}</span></div></span>
            <button class="btn ghost" id="change-p">${esc(ar.edit)}</button></div></div>`;
          zone.querySelector('#change-p').addEventListener('click', () => { state.party = null; renderParty(); renderAlloc(); });
        } else {
          const parties = live('parties')
            .filter((p) => p.division === division && (role === 'customer' ? p.isCustomer : p.isSupplier))
            .map((p) => ({ id: p.id, label: p.name, sub: money(partyBalance(p.id, role, store.data)) }));
          zone.innerHTML = `<label style="font-weight:700">${esc(role === 'customer' ? ar.customer : ar.supplier)} *</label>` + pickerHtml('paypick', ar.search);
          bindPicker(zone, 'paypick', parties, (it) => {
            state.party = store.byId('parties', it.id);
            renderParty(); renderAlloc();
          }, `<button type="button" class="btn ghost" id="quick-p">+ ${esc(ar.quickAdd)}</button>`);
          const qp = zone.querySelector('#quick-p');
          if (qp) qp.addEventListener('click', () => openPartySheet(division, role, null, (saved) => {
            if (saved) { state.party = saved; renderParty(); renderAlloc(); }
          }));
        }
      };
      const renderAlloc = () => {
        const zone = $('#alloc-zone');
        if (!state.party) { zone.innerHTML = ''; return; }
        const open = openDocuments(state.party.id, role, store.data).filter((x) => x.doc);
        if (!open.length) { zone.innerHTML = ''; return; }
        zone.innerHTML = `<div class="field"><label>${esc(ar.allocateToInvoices)}</label>
          ${open.map((x) => `<label style="display:flex;gap:8px;align-items:center;padding:6px 0">
            <input type="checkbox" data-alloc="${x.doc.id}" data-remaining="${x.remaining}">
            <span class="num">${esc(x.doc.number)}</span> <span class="muted">${esc(dateAr(x.doc.date))}</span>
            <span class="spacer" style="flex:1"></span><b class="num">${money(x.remaining)}</b></label>`).join('')}
          <div class="muted small">${esc(ar.onAccount)}: بدون اختيار يتم التوزيع على الأقدم أولًا</div></div>`;
      };
      const warnCheck = () => {
        if (!state.party) return;
        const bal = partyBalance(state.party.id, role, store.data);
        const settle = (parseMoney($('#p-amount').value) || 0) + (parseMoney($('#p-discount').value) || 0);
        $('#p-warn').textContent = settle > bal && bal >= 0 ? ar.overpayWarning : '';
      };
      $('#p-amount').addEventListener('input', warnCheck);
      $('#p-discount').addEventListener('input', warnCheck);
      $('#p-cancel').addEventListener('click', () => s.close());
      $('#p-save').addEventListener('click', async () => {
        if (!state.party) { $('#p-error').textContent = ar.requiredField; return; }
        const amount = parseMoney($('#p-amount').value) || 0;
        const discount = parseMoney($('#p-discount').value) || 0;
        if (amount <= 0 && discount <= 0) { $('#p-error').textContent = ar.requiredField; return; }
        const date = $('#p-date').value || todayStr();
        if (store.isMonthClosed(date)) { $('#p-error').textContent = ar.periodLocked; return; }
        // allocations: checked invoices get up to their remaining, in order
        let left = amount + discount;
        const allocations = [];
        s.body.querySelectorAll('[data-alloc]:checked').forEach((cb) => {
          const use = Math.min(left, Number(cb.dataset.remaining));
          if (use > 0) { allocations.push({ documentId: cb.dataset.alloc, amount: use }); left -= use; }
        });
        await store.save('payments', {
          division, partyId: state.party.id,
          direction: role === 'customer' ? 'in' : 'out', role,
          amount, discount, accountId: $('#p-account').value,
          method: $('#p-method').value, date, note: $('#p-note').value.trim(), allocations,
        }, { summary: state.party.name });
        toast(ar.saved);
        s.close();
        if (onDone) onDone();
      });
      renderParty();
      renderAlloc();
    },
  });
}
