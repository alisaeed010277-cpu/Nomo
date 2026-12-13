import { store, todayStr } from '../../store.js';
import { ar } from '../../i18n/ar.js';
import { esc, money, dateAr } from '../format.js';
import { emptyState, divisionName } from '../components.js';
import { openSheet } from '../sheet.js';
import { toast } from '../toast.js';
import { can } from '../../auth/permissions.js';
import { parseMoney, formatMoney } from '../../domain/money.js';
import { accountBalances } from '../../domain/ledger.js';
import { treasuryMovement } from '../../domain/reports.js';
import { DIVISION_IDS } from '../../config/divisions.js';

const live = (s) => store.live(s);

export function renderAccounts(root, division) {
  const draw = () => {
    const balances = accountBalances(store.data);
    const accounts = live('accounts').filter((a) => division === 'all' || a.scope === 'shared' || a.scope === division);
    const total = accounts.reduce((sum, a) => sum + (balances.get(a.id) || 0), 0);
    const movements = treasuryMovement(store.data, '0000-01-01', '9999-12-31')
      .filter((m) => accounts.some((a) => a.id === m.accountId))
      .sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 100);
    root.innerHTML = `
      <div class="toolbar"><h1 style="margin:0">${esc(ar.treasury)}</h1><span class="spacer"></span>
        <button class="btn" id="new-account">${esc(ar.newAccount)}</button>
        <button class="btn secondary" id="new-transfer">${esc(ar.transferBetween)}</button></div>
      <div class="grid kpis" style="margin-bottom:16px">
        <div class="card kpi"><div class="label">${esc(ar.treasuryTotal)}</div><div class="value num">${money(total)}</div></div>
        ${accounts.map((a) => `<div class="card kpi"><div class="label">${esc(a.name)} (${esc(a.kind === 'cash' ? ar.kindCash : ar.kindBank)}${a.scope !== 'shared' ? ' • ' + esc(divisionName(a.scope)) : ''})</div>
          <div class="value num">${money(balances.get(a.id) || 0)}</div>
          <button class="btn ghost" data-edit-account="${a.id}">${esc(ar.edit)}</button></div>`).join('')}
      </div>
      <h2>${esc(ar.movements)} <span class="muted small">(${esc(ar.cashBasis)})</span></h2>
      ${movements.length ? `<div class="table-wrap"><table><thead><tr><th>${esc(ar.date)}</th><th>${esc(ar.account)}</th><th>${esc(ar.movements)}</th><th>${esc(ar.amount)}</th></tr></thead>
        <tbody>${movements.map((m) => {
          const acc = store.byId('accounts', m.accountId);
          return `<tr><td>${esc(dateAr(m.date))}</td><td>${esc(acc ? acc.name : '—')}</td>
            <td>${esc(m.ref)}</td><td class="num ${m.amount < 0 ? 'negative' : 'positive'}">${money(m.amount)}</td></tr>`;
        }).join('')}</tbody></table></div>` : emptyState()}`;
    root.querySelector('#new-account').addEventListener('click', () => openAccountSheet(division, null, draw));
    root.querySelector('#new-transfer').addEventListener('click', () => openTransferSheet(draw));
    root.querySelectorAll('[data-edit-account]').forEach((b) => b.addEventListener('click', () => {
      openAccountSheet(division, store.byId('accounts', b.dataset.editAccount), draw);
    }));
  };
  draw();
}

function openAccountSheet(division, account, onDone) {
  openSheet({
    title: account ? ar.edit : ar.newAccount,
    bodyHtml: `
      <div class="form-grid">
        <div class="field"><label>${esc(ar.name)} *</label><input id="a-name" value="${esc(account ? account.name : '')}"></div>
        <div class="field"><label>${esc(ar.accountKind)}</label>
          <select id="a-kind"><option value="cash" ${account && account.kind === 'cash' ? 'selected' : ''}>${esc(ar.kindCash)}</option>
          <option value="bank" ${account && account.kind === 'bank' ? 'selected' : ''}>${esc(ar.kindBank)}</option></select></div>
        <div class="field"><label>${esc(ar.scope)}</label>
          <select id="a-scope"><option value="shared" ${!account || account.scope === 'shared' ? 'selected' : ''}>${esc(ar.shared)}</option>
          ${DIVISION_IDS.map((d) => `<option value="${d}" ${account && account.scope === d ? 'selected' : ''}>${esc(divisionName(d))}</option>`).join('')}</select></div>
        <div class="field"><label>${esc(ar.openingBalance)} (${esc(ar.egp)})</label>
          <input id="a-opening" inputmode="decimal" value="${account && account.openingBalance ? esc(formatMoney(account.openingBalance)) : ''}"></div>
      </div>
      <div class="field"><label><input type="checkbox" id="a-active" ${!account || account.active ? 'checked' : ''}> ${esc(ar.active)}</label></div>
      <div class="sheet-actions"><button class="btn" id="a-save">${esc(ar.save)}</button>
      <button class="btn secondary" id="a-cancel">${esc(ar.cancel)}</button></div>`,
    onMount(s) {
      const $ = (id) => s.body.querySelector(id);
      $('#a-cancel').addEventListener('click', () => s.close());
      $('#a-save').addEventListener('click', async () => {
        const name = $('#a-name').value.trim();
        if (!name) return;
        await store.save('accounts', {
          ...(account ? { id: account.id } : {}),
          name, kind: $('#a-kind').value, scope: $('#a-scope').value,
          openingBalance: parseMoney($('#a-opening').value) || 0,
          active: $('#a-active').checked,
        }, { summary: name });
        toast(ar.saved); s.close(); if (onDone) onDone();
      });
    },
  });
}

function openTransferSheet(onDone) {
  const accounts = live('accounts').filter((a) => a.active);
  openSheet({
    title: ar.transferBetween,
    bodyHtml: `
      <div class="form-grid">
        <div class="field"><label>${esc(ar.fromAccount)}</label>
          <select id="t-from">${accounts.map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join('')}</select></div>
        <div class="field"><label>${esc(ar.toAccount)}</label>
          <select id="t-to">${accounts.map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join('')}</select></div>
        <div class="field"><label>${esc(ar.amount)} (${esc(ar.egp)}) *</label><input id="t-amount" inputmode="decimal"></div>
        <div class="field"><label>${esc(ar.date)}</label><input id="t-date" type="date" value="${esc(todayStr())}"></div>
      </div>
      <div class="field"><label>${esc(ar.notes)}</label><input id="t-note"></div>
      <div class="field error" id="t-error"></div>
      <div class="sheet-actions"><button class="btn" id="t-save">${esc(ar.save)}</button>
      <button class="btn secondary" id="t-cancel">${esc(ar.cancel)}</button></div>`,
    onMount(s) {
      const $ = (id) => s.body.querySelector(id);
      if (accounts.length > 1) $('#t-to').selectedIndex = 1;
      $('#t-cancel').addEventListener('click', () => s.close());
      $('#t-save').addEventListener('click', async () => {
        const amount = parseMoney($('#t-amount').value) || 0;
        if (amount <= 0 || $('#t-from').value === $('#t-to').value) { $('#t-error').textContent = ar.invalidNumber; return; }
        await store.save('transfers', {
          fromAccountId: $('#t-from').value, toAccountId: $('#t-to').value,
          amount, date: $('#t-date').value || todayStr(), note: $('#t-note').value.trim(),
          scope: 'shared',
        }, { summary: ar.transferBetween });
        toast(ar.saved); s.close(); if (onDone) onDone();
      });
    },
  });
}
export { can };
