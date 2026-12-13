import { store, todayStr } from '../../store.js';
import { ar } from '../../i18n/ar.js';
import { esc, money, dateAr } from '../format.js';
import { emptyState, divisionName } from '../components.js';
import { openSheet, confirmSheet } from '../sheet.js';
import { toast } from '../toast.js';
import { parseMoney, formatMoney } from '../../domain/money.js';
import { normalizeDigits } from '../../domain/money.js';
import { DIVISION_IDS } from '../../config/divisions.js';

const live = (s) => store.live(s);

export function renderExpenses(root, division) {
  const draw = () => {
    const expenses = live('expenses')
      .filter((e) => division === 'all' ? true : (e.scope === division || e.scope === 'shared'))
      .sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 200);
    const templates = live('recurringExpenseTemplates').filter((t) => t.active);
    root.innerHTML = `
      <div class="toolbar"><h1 style="margin:0">${esc(ar.expenses)}</h1><span class="spacer"></span>
        <button class="btn" id="new-expense">${esc(ar.add)} ${esc(ar.expenses)}</button>
        <button class="btn secondary" id="post-recurring">${esc(ar.postRecurring)}</button>
        <button class="btn secondary" id="templates">${esc(ar.recurringTemplates)}</button>
        ${division === 'all' ? `<button class="btn secondary" id="allocation">${esc(ar.allocation)}</button>` : ''}
      </div>
      ${expenses.length ? `<div class="table-wrap"><table><thead><tr>
        <th>${esc(ar.date)}</th><th>${esc(ar.category)}</th><th>${esc(ar.scope)}</th><th>${esc(ar.amount)}</th><th></th></tr></thead>
        <tbody>${expenses.map((e) => `<tr><td>${esc(dateAr(e.date))}</td><td>${esc(e.category)}</td>
          <td>${e.scope === 'shared' ? `<span class="chip">${esc(ar.shared)}</span>` : esc(divisionName(e.scope))}</td>
          <td class="num">${money(e.amount)}</td>
          <td><button class="btn ghost" data-edit-exp="${e.id}">${esc(ar.edit)}</button>
          <button class="btn ghost" data-del-exp="${e.id}">${esc(ar.delete)}</button></td></tr>`).join('')}
        </tbody></table></div>` : emptyState()}
      ${templates.length ? `<p class="muted small">${esc(ar.recurringTemplates)}: ${templates.length}</p>` : ''}`;
    root.querySelector('#new-expense').addEventListener('click', () => openExpenseSheet(division, null, draw));
    root.querySelector('#post-recurring').addEventListener('click', () => openPostRecurringSheet(draw));
    root.querySelector('#templates').addEventListener('click', () => openTemplatesSheet(division, draw));
    const alloc = root.querySelector('#allocation');
    if (alloc) alloc.addEventListener('click', () => openAllocationSheet(draw));
    root.querySelectorAll('[data-edit-exp]').forEach((b) => b.addEventListener('click', () => {
      openExpenseSheet(division, store.byId('expenses', b.dataset.editExp), draw);
    }));
    root.querySelectorAll('[data-del-exp]').forEach((b) => b.addEventListener('click', async () => {
      const e = store.byId('expenses', b.dataset.delExp);
      const ok = await confirmSheet({ title: ar.confirmDeleteTitle, message: ar.deleteWarning, confirmLabel: ar.delete, danger: true });
      if (ok) { await store.softDelete('expenses', e.id, e.category); toast(ar.deleted); draw(); }
    }));
  };
  draw();
}

function scopeOptions(current, division) {
  const opts = [{ v: 'shared', label: ar.shared }, ...DIVISION_IDS.map((d) => ({ v: d, label: divisionName(d) }))];
  return opts.map((o) => `<option value="${o.v}" ${current === o.v ? 'selected' : ''}>${esc(o.label)}</option>`).join('');
}
function categoryOptions(scope) {
  const cats = scope === 'shared' ? store.settings.sharedCategories : store.settings.directCategories;
  return cats.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
}

export function openExpenseSheet(division, expense, onDone) {
  const accounts = live('accounts').filter((a) => a.active);
  const initialScope = expense ? expense.scope : (division === 'all' ? 'shared' : division);
  openSheet({
    title: expense ? ar.edit : ar.expenses,
    bodyHtml: `
      <div class="form-grid">
        <div class="field"><label>${esc(ar.scope)}</label><select id="e-scope">${scopeOptions(initialScope, division)}</select></div>
        <div class="field"><label>${esc(ar.category)}</label><select id="e-category"></select></div>
        <div class="field"><label>${esc(ar.amount)} (${esc(ar.egp)}) *</label>
          <input id="e-amount" inputmode="decimal" value="${expense ? esc(formatMoney(expense.amount)) : ''}"></div>
        <div class="field"><label>${esc(ar.date)}</label>
          <input id="e-date" type="date" value="${esc(expense ? expense.date : todayStr())}"></div>
        <div class="field"><label>${esc(ar.account)}</label>
          <select id="e-account">${accounts.map((a) => `<option value="${a.id}" ${expense && expense.accountId === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></div>
      </div>
      <div class="field"><label>${esc(ar.notes)}</label><input id="e-note" value="${esc(expense ? expense.note || '' : '')}"></div>
      <div class="field error" id="e-error"></div>
      <div class="sheet-actions"><button class="btn" id="e-save">${esc(ar.save)}</button>
      <button class="btn secondary" id="e-cancel">${esc(ar.cancel)}</button></div>`,
    onMount(s) {
      const $ = (id) => s.body.querySelector(id);
      const fillCats = () => {
        $('#e-category').innerHTML = categoryOptions($('#e-scope').value);
        if (expense) $('#e-category').value = expense.category;
      };
      fillCats();
      $('#e-scope').addEventListener('change', fillCats);
      $('#e-cancel').addEventListener('click', () => s.close());
      $('#e-save').addEventListener('click', async () => {
        const amount = parseMoney($('#e-amount').value) || 0;
        if (amount <= 0) { $('#e-error').textContent = ar.requiredField; return; }
        const date = $('#e-date').value || todayStr();
        if (store.isMonthClosed(date)) { $('#e-error').textContent = ar.periodLocked; return; }
        await store.save('expenses', {
          ...(expense ? { id: expense.id } : {}),
          scope: $('#e-scope').value, category: $('#e-category').value,
          amount, date, accountId: $('#e-account').value,
          note: $('#e-note').value.trim(),
          recurringTemplateId: expense ? expense.recurringTemplateId || null : null,
        }, { summary: $('#e-category').value });
        toast(ar.saved); s.close(); if (onDone) onDone();
      });
    },
  });
}

function openTemplatesSheet(division, onDone) {
  const draw = (s) => {
    const templates = live('recurringExpenseTemplates');
    s.body.innerHTML = `
      ${templates.length ? templates.map((t) => `<div class="list-row" style="margin-bottom:8px">
        <span class="grow"><span class="title">${esc(t.category)}</span>
        <div class="muted small">${t.scope === 'shared' ? esc(ar.shared) : esc(divisionName(t.scope))} • ${esc(ar.dayOfMonth)} ${t.dayOfMonth}</div></span>
        <b class="num">${money(t.amount)}</b>
        <button class="btn ghost" data-del-tpl="${t.id}">${esc(ar.delete)}</button></div>`).join('') : emptyState()}
      <button class="btn" id="add-tpl">+ ${esc(ar.add)}</button>
      <div class="sheet-actions"><button class="btn secondary" id="tpl-close">${esc(ar.close)}</button></div>`;
    s.body.querySelector('#tpl-close').addEventListener('click', () => { s.close(); if (onDone) onDone(); });
    s.body.querySelector('#add-tpl').addEventListener('click', () => openTemplateForm(division, () => draw(s)));
    s.body.querySelectorAll('[data-del-tpl]').forEach((b) => b.addEventListener('click', async () => {
      await store.softDelete('recurringExpenseTemplates', b.dataset.delTpl);
      draw(s);
    }));
  };
  openSheet({ title: ar.recurringTemplates, bodyHtml: '', onMount: draw });
}

function openTemplateForm(division, onDone) {
  const accounts = live('accounts').filter((a) => a.active);
  openSheet({
    title: ar.recurringTemplates,
    bodyHtml: `
      <div class="form-grid">
        <div class="field"><label>${esc(ar.scope)}</label><select id="tp-scope">${scopeOptions(division === 'all' ? 'shared' : division, division)}</select></div>
        <div class="field"><label>${esc(ar.category)}</label><select id="tp-category"></select></div>
        <div class="field"><label>${esc(ar.amount)} (${esc(ar.egp)})</label><input id="tp-amount" inputmode="decimal"></div>
        <div class="field"><label>${esc(ar.dayOfMonth)}</label><input id="tp-day" inputmode="numeric" value="1"></div>
        <div class="field"><label>${esc(ar.account)}</label>
          <select id="tp-account">${accounts.map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join('')}</select></div>
      </div>
      <div class="sheet-actions"><button class="btn" id="tp-save">${esc(ar.save)}</button>
      <button class="btn secondary" id="tp-cancel">${esc(ar.cancel)}</button></div>`,
    onMount(s) {
      const $ = (id) => s.body.querySelector(id);
      const fill = () => { $('#tp-category').innerHTML = categoryOptions($('#tp-scope').value); };
      fill();
      $('#tp-scope').addEventListener('change', fill);
      $('#tp-cancel').addEventListener('click', () => s.close());
      $('#tp-save').addEventListener('click', async () => {
        const amount = parseMoney($('#tp-amount').value) || 0;
        if (amount <= 0) return;
        await store.save('recurringExpenseTemplates', {
          scope: $('#tp-scope').value, category: $('#tp-category').value, amount,
          dayOfMonth: Math.min(28, Math.max(1, parseInt(normalizeDigits($('#tp-day').value), 10) || 1)),
          accountId: $('#tp-account').value, active: true,
        }, { summary: $('#tp-category').value });
        toast(ar.saved); s.close(); if (onDone) onDone();
      });
    },
  });
}

function openPostRecurringSheet(onDone) {
  const month = todayStr().slice(0, 7);
  const templates = live('recurringExpenseTemplates').filter((t) => t.active);
  const alreadyPosted = new Set(live('expenses')
    .filter((e) => e.recurringTemplateId && e.date.startsWith(month))
    .map((e) => e.recurringTemplateId));
  openSheet({
    title: ar.postRecurring,
    bodyHtml: `
      ${templates.length ? templates.map((t) => `
        <div class="line-editor" data-tpl="${t.id}">
          <label style="display:flex;gap:8px;align-items:center">
            <input type="checkbox" data-use ${alreadyPosted.has(t.id) ? '' : 'checked'}>
            <b style="flex:1">${esc(t.category)}</b>
            <span class="muted small">${t.scope === 'shared' ? esc(ar.shared) : esc(divisionName(t.scope))}</span>
          </label>
          <div class="field" style="margin-top:8px"><label>${esc(ar.amount)} (${esc(ar.egp)})</label>
            <input data-amount inputmode="decimal" value="${esc(formatMoney(t.amount))}"></div>
        </div>`).join('') : emptyState()}
      <div class="sheet-actions">
        <button class="btn" id="pr-save">${esc(ar.save)}</button>
        <button class="btn secondary" id="pr-cancel">${esc(ar.cancel)}</button>
      </div>`,
    onMount(s) {
      s.body.querySelector('#pr-cancel').addEventListener('click', () => s.close());
      s.body.querySelector('#pr-save').addEventListener('click', async () => {
        for (const el of s.body.querySelectorAll('[data-tpl]')) {
          if (!el.querySelector('[data-use]').checked) continue;
          const t = store.byId('recurringExpenseTemplates', el.dataset.tpl);
          const amount = parseMoney(el.querySelector('[data-amount]').value) || 0;
          if (amount <= 0) continue;
          const day = String(Math.min(28, t.dayOfMonth || 1)).padStart(2, '0');
          await store.save('expenses', {
            scope: t.scope, category: t.category, amount,
            date: `${month}-${day}`, accountId: t.accountId, note: '',
            recurringTemplateId: t.id,
          }, { summary: t.category });
        }
        toast(ar.saved); s.close(); if (onDone) onDone();
      });
    },
  });
}

export function openAllocationSheet(onDone) {
  const policies = live('allocationPolicies')
    .sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? 1 : -1));
  openSheet({
    title: ar.allocation,
    bodyHtml: `
      <p class="muted">${esc(ar.allocationNotSetHint)}</p>
      ${policies.length ? `<div class="table-wrap" style="margin-bottom:14px"><table>
        <thead><tr><th>${esc(ar.scope)}</th><th>${esc(ar.allocationMethod)}</th><th>${esc(ar.effectiveFrom)}</th><th></th></tr></thead>
        <tbody>${policies.map((p) => `<tr><td>${esc(p.scope === 'default' ? ar.allDivisions : p.scope)}</td>
          <td>${esc({ fixedPercent: ar.methodFixed, salesShare: ar.methodSales, equal: ar.methodEqual, none: ar.methodNone }[p.method] || p.method)}
          ${p.method === 'fixedPercent' && p.basisPoints ? `<span class="num muted">(${DIVISION_IDS.map((d) => (p.basisPoints[d] || 0) / 100 + '%').join(' / ')})</span>` : ''}</td>
          <td class="num">${esc(p.effectiveFrom)}</td>
          <td><button class="btn ghost" data-del-pol="${p.id}">${esc(ar.delete)}</button></td></tr>`).join('')}
        </tbody></table></div>` : ''}
      <div class="form-grid">
        <div class="field"><label>${esc(ar.scope)}</label>
          <select id="al-scope"><option value="default">${esc(ar.allDivisions)}</option>
          ${store.settings.sharedCategories.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('')}</select></div>
        <div class="field"><label>${esc(ar.allocationMethod)}</label>
          <select id="al-method">
            <option value="salesShare">${esc(ar.methodSales)}</option>
            <option value="fixedPercent">${esc(ar.methodFixed)}</option>
            <option value="equal">${esc(ar.methodEqual)}</option>
            <option value="none">${esc(ar.methodNone)}</option>
          </select></div>
        <div class="field"><label>${esc(ar.effectiveFrom)}</label>
          <input id="al-from" type="month" value="${esc(todayStr().slice(0, 7))}"></div>
      </div>
      <div id="al-percents" style="display:none">
        <div class="form-grid">
          ${DIVISION_IDS.map((d) => `<div class="field"><label>${esc(divisionName(d))} %</label>
            <input id="al-p-${d}" inputmode="decimal" placeholder="0"></div>`).join('')}
        </div>
        <div class="field error" id="al-error"></div>
      </div>
      <div class="sheet-actions">
        <button class="btn" id="al-save">${esc(ar.save)}</button>
        <button class="btn secondary" id="al-cancel">${esc(ar.cancel)}</button>
      </div>`,
    onMount(s) {
      const $ = (id) => s.body.querySelector(id);
      const togglePercents = () => {
        $('#al-percents').style.display = $('#al-method').value === 'fixedPercent' ? 'block' : 'none';
      };
      $('#al-method').addEventListener('change', togglePercents);
      togglePercents();
      s.body.querySelectorAll('[data-del-pol]').forEach((b) => b.addEventListener('click', async () => {
        await store.softDelete('allocationPolicies', b.dataset.delPol);
        toast(ar.deleted); s.close(); if (onDone) onDone();
      }));
      $('#al-cancel').addEventListener('click', () => s.close());
      $('#al-save').addEventListener('click', async () => {
        const method = $('#al-method').value;
        let basisPoints = null;
        if (method === 'fixedPercent') {
          basisPoints = {};
          let sum = 0;
          for (const d of DIVISION_IDS) {
            const v = Math.round((parseFloat(normalizeDigits($(`#al-p-${d}`).value)) || 0) * 100);
            basisPoints[d] = v; sum += v;
          }
          if (sum !== 10000) { $('#al-error').textContent = ar.percentSumError; return; }
        }
        await store.save('allocationPolicies', {
          scope: $('#al-scope').value, method, basisPoints,
          effectiveFrom: $('#al-from').value || todayStr().slice(0, 7),
        }, { summary: ar.allocation });
        toast(ar.saved); s.close(); if (onDone) onDone();
      });
    },
  });
}
