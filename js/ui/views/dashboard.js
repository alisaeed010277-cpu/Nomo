import { store, todayStr } from '../../store.js';
import { ar } from '../../i18n/ar.js';
import { esc, money, qty, dateAr, periodRange, previousRange, deltaHtml } from '../format.js';
import { emptyState, periodBar, bindPeriodBar, divisionName, allocationBannerHtml, partyDisplayName } from '../components.js';
import { groupedBars, trendLine, donut } from '../charts.js';
import { can } from '../../auth/permissions.js';
import { profitReport, divisionFigures } from '../../domain/profit.js';
import { partyBalance, accountBalances, agingBuckets } from '../../domain/ledger.js';
import { nearExpiry, itemsWithoutCost, expensesByCategory } from '../../domain/reports.js';
import { DIVISION_IDS, DIVISION_CONFIG } from '../../config/divisions.js';
import { openDocumentSheet } from './documents.js';
import { openPaymentSheet } from './payments.js';

const live = (s) => store.live(s);
const kpi = (label, value, extra = '') =>
  `<div class="card kpi"><div class="label">${esc(label)}</div><div class="value num">${money(value)}</div>${extra}</div>`;

function alertsHtml(division) {
  const today = todayStr();
  const items = [];
  for (const item of live('items')) {
    if (division !== 'all' && item.division !== division) continue;
    if (!item.active || !item.tracksStock) continue;
    const st = store.stock.items.get(item.id) || { qty3: 0 };
    if (item.minStock && st.qty3 <= item.minStock) items.push(`⚠️ ${esc(ar.lowStock)}: ${esc(item.name)} (${qty(st.qty3)})`);
    if (st.qty3 < 0) items.push(`⚠️ ${esc(ar.negativeStockWarning)}: ${esc(item.name)} (${qty(st.qty3)})`);
  }
  if (division === 'all' || division === 'meds') {
    for (const r of nearExpiry(store.data, store.stock, today, 90)) {
      items.push(`💊 ${esc(ar.nearExpiry)}: ${esc(r.item.name)} — ${esc(dateAr(r.expiry))} (${r.daysLeft} ${esc(ar.days)})`);
    }
  }
  const noCost = itemsWithoutCost(store.data, store.stock, division);
  if (noCost.length) items.push(`🏷️ ${esc(ar.itemsWithoutCost)}: ${noCost.map((i) => esc(i.name)).join('، ')}`);
  if (!items.length) return '';
  return `<div class="card" style="margin-bottom:16px"><h3>${esc(ar.alerts)}</h3>
    ${items.slice(0, 12).map((i) => `<div>${i}</div>`).join('')}</div>`;
}

function duesHtml(division) {
  const today = todayStr();
  const rows = [];
  for (const p of live('parties')) {
    if (!p.isSupplier) continue;
    if (division !== 'all' && p.division !== division) continue;
    const aging = agingBuckets(p.id, 'supplier', store.data, today);
    const overdue = aging.total - aging.notDue;
    if (aging.total > 0) rows.push({ p, total: aging.total, overdue });
  }
  rows.sort((a, b) => b.overdue - a.overdue || b.total - a.total);
  if (!rows.length) return '';
  return `<div class="card" style="margin-bottom:16px"><h3>${esc(ar.supplierDuesSoon)}</h3>
    ${rows.slice(0, 8).map(({ p, total, overdue }) => `
      <div style="display:flex;gap:8px;align-items:center;padding:5px 0">
        <a href="#/${p.division}/party/${p.id}/supplier" style="flex:1">${esc(partyDisplayName(p, division))}</a>
        ${overdue > 0 ? `<span class="chip bad">${esc(ar.overdue)} <span class="num">${money(overdue)}</span></span>` : ''}
        <b class="num">${money(total)}</b></div>`).join('')}</div>`;
}

export function renderDashboard(root, division) {
  const state = { period: 'month', customFrom: '', customTo: '' };
  const draw = () => {
    const { from, to } = periodRange(state.period, state.customFrom, state.customTo);
    const prev = previousRange(from, to);
    const report = profitReport(store.data, store.stock.cogsByDoc, from, to);
    const prevReport = profitReport(store.data, store.stock.cogsByDoc, prev.from, prev.to);
    const balances = accountBalances(store.data);
    const treasury = [...balances.values()].reduce((a, b) => a + b, 0);
    let receivables = 0, payables = 0;
    for (const p of live('parties')) {
      if (division !== 'all' && p.division !== division) continue;
      if (p.isCustomer) receivables += Math.max(0, partyBalance(p.id, 'customer', store.data));
      if (p.isSupplier) payables += Math.max(0, partyBalance(p.id, 'supplier', store.data));
    }
    const banner = !report.hasPolicy ? allocationBannerHtml() : '';

    if (division === 'all') {
      const totalSales = DIVISION_IDS.reduce((a, d) => a + report.divisions[d].netSales, 0);
      const prevSales = DIVISION_IDS.reduce((a, d) => a + prevReport.divisions[d].netSales, 0);
      const totalGross = DIVISION_IDS.reduce((a, d) => a + report.divisions[d].grossProfit, 0);
      const totalPurchases = DIVISION_IDS.reduce((a, d) => a + report.divisions[d].purchases, 0);
      const stockValue = live('items').reduce((a, i) => a + ((store.stock.items.get(i.id) || {}).value || 0), 0);
      // 12-month trend of company net profit
      const trend = [];
      const now = new Date();
      for (let i = 11; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        const r = profitReport(store.data, store.stock.cogsByDoc, month + '-01', month + '-31');
        trend.push({ label: month.slice(5) + '/' + month.slice(2, 4), value: r.companyNetProfit });
      }
      const sharedByCat = expensesByCategory(store.data, from, to).filter((r) => r.scope === 'shared');
      const topDebtors = live('parties').filter((p) => p.isCustomer)
        .map((p) => ({ p, bal: partyBalance(p.id, 'customer', store.data) }))
        .filter((x) => x.bal > 0).sort((a, b) => b.bal - a.bal).slice(0, 5);
      root.innerHTML = `
        ${banner}
        <div class="grid cards" style="margin-bottom:16px">
          ${DIVISION_IDS.map((d) => {
            const f = report.divisions[d];
            return `<a class="card division-card" data-division="${d}" href="#/${d}/home" style="--accent:${DIVISION_CONFIG[d].colour}">
              <div>${DIVISION_CONFIG[d].icon} <b>${esc(divisionName(d))}</b></div>
              <div class="big num">${money(report.hasPolicy ? f.netProfit : f.contributionMargin)}</div>
              <div class="muted small">${esc(report.hasPolicy ? ar.netProfit : ar.contributionMargin)} • ${esc(ar.netSales)} <span class="num">${money(f.netSales)}</span></div>
            </a>`;
          }).join('')}
        </div>
        ${periodBar(state.period)}
        <div class="grid kpis" style="margin-bottom:16px">
          ${kpi(ar.netSales, totalSales, deltaHtml(totalSales, prevSales))}
          ${kpi(ar.purchasesTotal, totalPurchases)}
          ${kpi(ar.grossProfit, totalGross)}
          ${kpi(ar.sharedExpenses, report.sharedTotal)}
          ${kpi(ar.companyNetProfit, report.companyNetProfit, deltaHtml(report.companyNetProfit, prevReport.companyNetProfit))}
          ${kpi(ar.treasuryTotal, treasury)}
          ${kpi(ar.receivables, receivables)}
          ${kpi(ar.payables, payables)}
          ${kpi(ar.stockValue, stockValue)}
        </div>
        <div class="grid cards">
          <div class="card"><h3>${esc(ar.netSales)} / ${esc(ar.grossProfit)}</h3>
            ${groupedBars(DIVISION_IDS.map((d) => ({ label: divisionName(d) })), [
              { name: ar.netSales, colour: '#2563eb', values: DIVISION_IDS.map((d) => report.divisions[d].netSales) },
              { name: ar.grossProfit, colour: '#1d9e6c', values: DIVISION_IDS.map((d) => report.divisions[d].grossProfit) },
            ])}</div>
          <div class="card"><h3>${esc(ar.companyNetProfit)} — 12 ${esc(ar.month)}</h3>${trendLine(trend)}</div>
          ${sharedByCat.length ? `<div class="card"><h3>${esc(ar.sharedExpenses)}</h3>
            ${donut(sharedByCat.map((r) => ({ label: r.category, value: r.total })))}</div>` : ''}
          ${topDebtors.length ? `<div class="card"><h3>${esc(ar.topCustomers)}</h3>
            ${topDebtors.map(({ p, bal }) => `<div style="display:flex;padding:5px 0">
              <a href="#/${p.division}/party/${p.id}/customer" style="flex:1">${esc(partyDisplayName(p, 'all'))}</a>
              <b class="num">${money(bal)}</b></div>`).join('')}</div>` : ''}
        </div>
        <div style="margin-top:16px">${duesHtml('all')}${alertsHtml('all')}</div>`;
    } else {
      const f = report.divisions[division];
      const pf = prevReport.divisions[division];
      const stockValue = live('items').filter((i) => i.division === division)
        .reduce((a, i) => a + ((store.stock.items.get(i.id) || {}).value || 0), 0);
      root.innerHTML = `
        ${banner}
        <div class="toolbar"><h1 style="margin:0">${DIVISION_CONFIG[division].icon} ${esc(divisionName(division))}</h1>
          <span class="spacer"></span>
          <button class="btn" id="qa-sale">${esc(ar.newSale)}</button>
          <button class="btn secondary" id="qa-purchase">${esc(ar.newPurchase)}</button>
          <button class="btn secondary" id="qa-collect">${esc(ar.collect)}</button>
          <button class="btn secondary" id="qa-pay">${esc(ar.pay)}</button></div>
        ${periodBar(state.period)}
        <div class="grid kpis" style="margin-bottom:16px">
          ${kpi(report.hasPolicy ? ar.netProfit : ar.contributionMargin,
            report.hasPolicy ? f.netProfit : f.contributionMargin,
            deltaHtml(f.contributionMargin, pf.contributionMargin))}
          ${kpi(ar.netSales, f.netSales, deltaHtml(f.netSales, pf.netSales))}
          ${kpi(ar.grossProfit, f.grossProfit)}
          ${kpi(ar.directExpenses, f.directExpenses)}
          ${report.hasPolicy ? kpi(ar.allocatedShared, f.allocatedShared) : ''}
          ${kpi(ar.receivables, receivables)}
          ${kpi(ar.payables, payables)}
          ${kpi(ar.stockValue, stockValue)}
          ${kpi(ar.treasuryTotal, treasury)}
        </div>
        ${report.hasPolicy ? `<p class="muted">${esc(ar.contributionMargin)} (${esc(ar.beforeShared)}): <b class="num">${money(f.contributionMargin)}</b></p>` : ''}
        ${duesHtml(division)}
        ${alertsHtml(division)}`;
      root.querySelector('#qa-sale').addEventListener('click', () => openDocumentSheet(division, 'sale', null, draw));
      root.querySelector('#qa-purchase').addEventListener('click', () => openDocumentSheet(division, 'purchase', null, draw));
      root.querySelector('#qa-collect').addEventListener('click', () => openPaymentSheet(division, 'customer', null, draw));
      root.querySelector('#qa-pay').addEventListener('click', () => openPaymentSheet(division, 'supplier', null, draw));
    }
    bindPeriodBar(root, state, draw);
  };
  draw();
}
export { divisionFigures };
