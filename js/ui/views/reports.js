import { store, todayStr } from '../../store.js';
import { ar } from '../../i18n/ar.js';
import { esc, money, qty, dateAr, downloadCsv, periodRange } from '../format.js';
import { emptyState, divisionName, partyDisplayName, printHeader } from '../components.js';
import { can } from '../../auth/permissions.js';
import * as R from '../../domain/reports.js';
import { profitReport } from '../../domain/profit.js';
import { DIVISION_IDS } from '../../config/divisions.js';
import { DOC_LABEL } from './documents.js';

const live = (s) => store.live(s);

function table(headers, rows) {
  if (!rows.length) return emptyState();
  return `<div class="table-wrap"><table><thead><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}
const num = (v) => `<span class="num">${money(v)}</span>`;

export function renderReports(root, division) {
  const state = { open: null, from: periodRange('month').from, to: todayStr(), month: todayStr().slice(0, 7) };
  const divisions = division === 'all' ? DIVISION_IDS : [division];

  const reportDefs = [
    {
      id: 'salesPurchases', title: ar.reportSalesPurchases,
      build() {
        const rows = R.salesPurchasesByPeriod(store.data, division, state.from, state.to);
        return {
          headers: [ar.date, ar.invoiceNo, ar.movements, division === 'all' ? ar.scope : ar.party, ar.total, ar.paidNow, ar.remaining],
          rows: rows.map((r) => {
            const party = store.byId('parties', r.partyId);
            return [esc(dateAr(r.date)), `<span class="num">${esc(r.number)}</span>`, esc(DOC_LABEL[r.type]),
              esc(division === 'all' ? `${party ? partyDisplayName(party, 'all') : '—'}` : (party ? party.name : '—')),
              num(r.total), num(r.paidNow), num(r.remaining)];
          }),
          csv: rows.map((r) => [r.date, r.number, DOC_LABEL[r.type], r.total / 100, r.paidNow / 100, r.remaining / 100]),
        };
      },
    },
    {
      id: 'itemProfit', title: ar.reportItemProfit,
      build() {
        const rows = [];
        const csv = [];
        for (const d of divisions) {
          const profit = R.itemProfitability(store.data, store.stock.cogsByDoc, d, state.from, state.to);
          const cogs = R.itemCogsFromMovements(store.stock.movements, d, state.from, state.to);
          for (const r of profit) {
            const item = store.byId('items', r.itemId);
            const c = cogs.get(r.itemId) || 0;
            rows.push([esc(item ? item.name : '—'), esc(divisionName(d)), `<span class="num">${qty(r.qty3)}</span>`, num(r.sales), num(c), num(r.sales - c)]);
            csv.push([item ? item.name : '', divisionName(d), r.qty3 / 1000, r.sales / 100, c / 100, (r.sales - c) / 100]);
          }
        }
        return { headers: [ar.item, ar.scope, ar.quantity, ar.netSales, ar.cogs, ar.grossProfit], rows, csv };
      },
    },
    {
      id: 'customerProfit', title: ar.reportCustomerProfit,
      build() {
        const rows = []; const csv = [];
        for (const d of divisions) {
          for (const r of R.customerProfitability(store.data, store.stock.cogsByDoc, d, state.from, state.to)) {
            const party = store.byId('parties', r.partyId);
            rows.push([esc(party ? partyDisplayName(party, division) : '—'), num(r.netSales), num(r.cogs), num(r.grossProfit)]);
            csv.push([party ? party.name : '', r.netSales / 100, r.cogs / 100, r.grossProfit / 100]);
          }
        }
        return { headers: [ar.customer, ar.netSales, ar.cogs, ar.grossProfit], rows, csv };
      },
    },
    {
      id: 'agingCustomers', title: ar.reportAgingCustomers,
      build() { return agingBuild('customer'); },
    },
    {
      id: 'agingSuppliers', title: ar.reportAgingSuppliers,
      build() { return agingBuild('supplier'); },
    },
    {
      id: 'dues', title: ar.reportDuesCalendar,
      build() {
        const rows = R.agingReport(store.data, division, 'supplier', todayStr());
        return {
          headers: [ar.supplier, ar.balance, ar.notDue, ar.overdue1_30, ar.overdue31_60, ar.overdue61_90, ar.overdue90],
          rows: rows.map((r) => [esc(partyDisplayName(r.party, division)), num(r.balance),
            num(r.buckets.notDue), num(r.buckets.d1_30), num(r.buckets.d31_60), num(r.buckets.d61_90), num(r.buckets.d90plus)]),
          csv: rows.map((r) => [r.party.name, r.balance / 100, r.buckets.notDue / 100, r.buckets.d1_30 / 100, r.buckets.d31_60 / 100, r.buckets.d61_90 / 100, r.buckets.d90plus / 100]),
        };
      },
    },
    {
      id: 'treasury', title: `${ar.reportTreasury} (${ar.cashBasis})`,
      build() {
        const rows = R.treasuryMovement(store.data, state.from, state.to);
        return {
          headers: [ar.date, ar.account, ar.movements, ar.amount],
          rows: rows.map((r) => {
            const acc = store.byId('accounts', r.accountId);
            return [esc(dateAr(r.date)), esc(acc ? acc.name : '—'), esc(r.ref), num(r.amount)];
          }),
          csv: rows.map((r) => [r.date, r.ref, r.amount / 100]),
        };
      },
    },
    {
      id: 'expenses', title: ar.reportExpenses,
      build() {
        const rows = R.expensesByCategory(store.data, state.from, state.to)
          .filter((r) => division === 'all' || r.scope === division || r.scope === 'shared');
        return {
          headers: [ar.scope, ar.category, ar.amount],
          rows: rows.map((r) => [esc(r.scope === 'shared' ? ar.shared : divisionName(r.scope)), esc(r.category), num(r.total)]),
          csv: rows.map((r) => [r.scope, r.category, r.total / 100]),
        };
      },
    },
    {
      id: 'stockValue', title: ar.reportStockValue,
      build() {
        const rows = R.stockValuation(store.data, store.stock, division);
        return {
          headers: [ar.item, ar.scope, ar.quantity, ar.avgCost, ar.stockValue],
          rows: rows.map((r) => [esc(r.item.name), esc(divisionName(r.item.division)),
            `<span class="num">${qty(r.qty3)}</span>`, num(Math.round(r.avgCost || 0)), num(r.value)]),
          csv: rows.map((r) => [r.item.name, r.item.division, r.qty3 / 1000, r.value / 100]),
        };
      },
    },
    {
      id: 'slow', title: ar.reportSlowMoving,
      build() {
        const rows = divisions.flatMap((d) => R.slowMoving(store.data, d, state.from, state.to)
          .map((item) => [esc(item.name), esc(divisionName(d))]));
        return { headers: [ar.item, ar.scope], rows, csv: rows.map((r) => r.map((c) => c.replace(/<[^>]+>/g, ''))) };
      },
    },
    ...(division === 'all' || division === 'meds' ? [{
      id: 'nearExpiry', title: ar.reportNearExpiry,
      build() {
        const rows = R.nearExpiry(store.data, store.stock, todayStr(), 90);
        return {
          headers: [ar.item, ar.lotNo, ar.expiry, ar.quantity, ar.days],
          rows: rows.map((r) => [esc(r.item.name), esc(r.lotNo || '—'), esc(dateAr(r.expiry)),
            `<span class="num">${qty(r.qty3)}</span>`, `<span class="num">${r.daysLeft}</span>`]),
          csv: rows.map((r) => [r.item.name, r.lotNo, r.expiry, r.qty3 / 1000, r.daysLeft]),
        };
      },
    }] : []),
    {
      id: 'noCost', title: ar.reportNoCost,
      build() {
        const rows = R.itemsWithoutCost(store.data, store.stock, division);
        return {
          headers: [ar.item, ar.scope],
          rows: rows.map((i) => [esc(i.name), esc(divisionName(i.division))]),
          csv: rows.map((i) => [i.name, i.division]),
        };
      },
    },
    {
      id: 'income', title: `${ar.reportIncome} (${ar.accrualBasis})`,
      build() {
        const report = profitReport(store.data, store.stock.cogsByDoc, state.month + '-01', state.month + '-31');
        const rows = [];
        const line = (label, fn) => rows.push([esc(label), ...DIVISION_IDS.map((d) => num(fn(report.divisions[d])))]);
        line(ar.netSales, (f) => f.netSales);
        line(ar.cogs, (f) => f.cogs);
        line(ar.grossProfit, (f) => f.grossProfit);
        line(ar.directExpenses, (f) => f.directExpenses);
        line(ar.contributionMargin, (f) => f.contributionMargin);
        for (const [cat, split] of Object.entries(report.allocatedByCategory)) {
          rows.push([`${esc(ar.sharedExpenses)} — ${esc(cat)}`, ...DIVISION_IDS.map((d) => num(split[d]))]);
        }
        line(ar.netProfit, (f) => f.netProfit);
        return {
          headers: ['', ...DIVISION_IDS.map((d) => divisionName(d))],
          rows,
          csv: rows.map((r) => r.map((c) => String(c).replace(/<[^>]+>/g, ''))),
          note: `${ar.companyNetProfit}: ${money(report.companyNetProfit)} ${ar.egp}${report.hasPolicy ? '' : ' • ' + ar.allocationNotSet}`,
        };
      },
    },
    {
      id: 'audit', title: ar.reportAudit,
      build() {
        const rows = live('auditLog').sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 300);
        return {
          headers: [ar.date, ar.movements, ar.scope, ar.notes],
          rows: rows.map((r) => [esc(dateAr(r.at)), esc(`${r.action} ${r.entity}`),
            esc(r.division ? (r.division === 'shared' ? ar.shared : divisionName(r.division)) : '—'), esc(r.summary || '')]),
          csv: rows.map((r) => [r.at, r.action, r.entity, r.summary || '']),
        };
      },
    },
  ];

  function agingBuild(role) {
    const rows = R.agingReport(store.data, division, role, todayStr());
    return {
      headers: [role === 'customer' ? ar.customer : ar.supplier, ar.balance, ar.notDue, ar.overdue1_30, ar.overdue31_60, ar.overdue61_90, ar.overdue90],
      rows: rows.map((r) => [esc(partyDisplayName(r.party, division)), num(r.balance),
        num(r.buckets.notDue), num(r.buckets.d1_30), num(r.buckets.d31_60), num(r.buckets.d61_90), num(r.buckets.d90plus)]),
      csv: rows.map((r) => [r.party.name, r.balance / 100, r.buckets.notDue / 100, r.buckets.d1_30 / 100, r.buckets.d31_60 / 100, r.buckets.d61_90 / 100, r.buckets.d90plus / 100]),
    };
  }

  const draw = () => {
    root.innerHTML = `
      ${printHeader(store.settings.businessName, store.settings.logo)}
      <div class="toolbar"><h1 style="margin:0">${esc(ar.reports)}</h1><span class="spacer"></span>
        <input type="date" id="r-from" value="${esc(state.from)}" aria-label="${esc(ar.from)}" style="padding:10px;border:1px solid var(--border);border-radius:10px;background:var(--surface)">
        <input type="date" id="r-to" value="${esc(state.to)}" aria-label="${esc(ar.to)}" style="padding:10px;border:1px solid var(--border);border-radius:10px;background:var(--surface)">
        <input type="month" id="r-month" value="${esc(state.month)}" aria-label="${esc(ar.month)}" style="padding:10px;border:1px solid var(--border);border-radius:10px;background:var(--surface)">
      </div>
      ${reportDefs.map((def) => `
        <div class="accordion">
          <button data-acc="${def.id}" aria-expanded="${state.open === def.id}">
            <span>${esc(def.title)}</span><span>${state.open === def.id ? '▲' : '▼'}</span></button>
          ${state.open === def.id ? `<div class="acc-body" id="acc-${def.id}"></div>` : ''}
        </div>`).join('')}`;
    root.querySelector('#r-from').addEventListener('change', (e) => { state.from = e.target.value; draw(); });
    root.querySelector('#r-to').addEventListener('change', (e) => { state.to = e.target.value; draw(); });
    root.querySelector('#r-month').addEventListener('change', (e) => { state.month = e.target.value; draw(); });
    root.querySelectorAll('[data-acc]').forEach((b) => b.addEventListener('click', () => {
      state.open = state.open === b.dataset.acc ? null : b.dataset.acc;
      draw();
    }));
    if (state.open) {
      const def = reportDefs.find((d) => d.id === state.open);
      const host = root.querySelector(`#acc-${def.id}`);
      const built = def.build();
      host.innerHTML = `
        ${built.note ? `<p><b>${esc(built.note)}</b></p>` : ''}
        ${table(built.headers, built.rows)}
        <div class="toolbar no-print" style="margin-top:12px">
          <button class="btn secondary" id="csv">${esc(ar.exportCsv)}</button>
          <button class="btn secondary" id="print">${esc(ar.print)}</button>
        </div>`;
      host.querySelector('#csv').addEventListener('click', () => {
        downloadCsv(`${def.id}-${state.from}-${state.to}.csv`, [built.headers, ...built.csv]);
      });
      host.querySelector('#print').addEventListener('click', () => window.print());
    }
  };
  draw();
}
export { can };
