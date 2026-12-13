import { store, todayStr } from './store.js';
import { parseRoute, navigate } from './router.js';
import { ar } from './i18n/ar.js';
import { esc, money, setDigitStyle } from './ui/format.js';
import { divisionName, bindNumericInputs } from './ui/components.js';
import { toast } from './ui/toast.js';
import { openSheet } from './ui/sheet.js';
import { can, visibleDivisions } from './auth/permissions.js';
import { DIVISION_IDS, DIVISION_CONFIG } from './config/divisions.js';
import { matchesQuery } from './domain/search.js';
import { partyBalance } from './domain/ledger.js';
import { renderDashboard } from './ui/views/dashboard.js';
import { renderParties, renderPartyDetail } from './ui/views/parties.js';
import { renderItems, renderItemDetail } from './ui/views/items.js';
import { renderDocuments, renderDocumentDetail, openDocumentSheet } from './ui/views/documents.js';
import { openPaymentSheet } from './ui/views/payments.js';
import { renderAccounts } from './ui/views/accounts.js';
import { renderExpenses, openExpenseSheet } from './ui/views/expenses.js';
import { renderReports } from './ui/views/reports.js';
import { renderSettings, applyTheme } from './ui/views/settings.js';
import { renderBackup } from './ui/views/backup-view.js';
import { renderLock } from './ui/views/login.js';
import { saveSnapshot } from './db.js';
import { exportBackup, seedDemoData } from './backup.js';

const app = document.getElementById('app');

function navItems(division) {
  if (division === 'all') {
    return [
      ['home', '🏠', ar.home], ['accounts', '💰', ar.treasury],
      ['expenses', '🧾', ar.expenses], ['reports', '📊', ar.reports],
      ['backup', '💾', ar.backupCentre], ['settings', '⚙️', ar.settings],
    ];
  }
  return [
    ['home', '🏠', ar.home], ['sales', '🛒', ar.sales], ['purchases', '📦', ar.purchases],
    ['customers', '👥', ar.customers], ['suppliers', '🚚', ar.suppliers],
    ['items', '🏷️', ar.items], ['accounts', '💰', ar.treasury],
    ['expenses', '🧾', ar.expenses], ['reports', '📊', ar.reports],
    ['settings', '⚙️', ar.settings],
  ];
}

function shell(division, screen) {
  const items = navItems(division);
  const bizName = (store.settings && store.settings.businessName) || ar.appName;
  const logo = store.settings && store.settings.logo;
  document.documentElement.dataset.division = division === 'all' ? '' : division;
  app.innerHTML = `
    <aside class="sidebar">
      <div class="brand" style="font-weight:800;padding:4px 8px">${esc(bizName)}</div>
      ${items.map(([s, ico, label]) => `<a href="#/${division}/${s}" class="${screen === s ? 'active' : ''}"><span>${ico}</span>${esc(label)}</a>`).join('')}
      <div class="side-title">${esc(ar.searchAll)}</div>
      <button class="btn secondary" id="global-search">🔍 ${esc(ar.search)}</button>
    </aside>
    <div class="main-col">
      <header class="topbar">
        <span class="brand">${logo ? `<img src="${esc(logo)}" alt="">` : '<img src="./icons/icon-192.png" alt="" style="width:28px;height:28px;border-radius:8px;vertical-align:middle">'} ${esc(bizName)}</span>
        <nav class="division-switcher" aria-label="division">
          ${can('viewConsolidated') ? `<button data-div="all" class="${division === 'all' ? 'active' : ''}">${esc(ar.consolidated)}</button>` : ''}
          ${visibleDivisions().map((d) => `<button data-div="${d}" class="${division === d ? 'active' : ''}">${DIVISION_CONFIG[d].icon} ${esc(divisionName(d))}</button>`).join('')}
        </nav>
      </header>
      <main class="content" id="content">
        ${store.demo ? `<div class="banner demo">🧪 ${esc(ar.demoBanner)}
          <a class="btn secondary" href="#/all/settings">${esc(ar.exitDemo)}</a></div>` : ''}
        <div id="view"></div>
      </main>
    </div>
    <nav class="bottom-nav">
      ${(division === 'all'
        ? [['home', '🏠', ar.home], ['accounts', '💰', ar.accounts], ['expenses', '🧾', ar.expenses], ['reports', '📊', ar.reports], ['settings', '⚙️', ar.more]]
        : [['home', '🏠', ar.home], ['sales', '🛒', ar.sales], ['purchases', '📦', ar.purchases], ['customers', '👥', ar.accounts], ['settings', '⚙️', ar.more]]
      ).map(([s, ico, label]) => `<a href="#/${division}/${s}" class="${screen === s ? 'active' : ''}"><span class="ico">${ico}</span>${esc(label)}</a>`).join('')}
    </nav>
    ${division !== 'all' ? `<button class="fab" id="fab" aria-label="${esc(ar.add)}">+</button>` : ''}`;
  app.querySelectorAll('[data-div]').forEach((b) => b.addEventListener('click', () => {
    const target = b.dataset.div;
    const keep = ['home', 'accounts', 'expenses', 'reports', 'settings', 'sales', 'purchases', 'customers', 'suppliers', 'items'];
    navigate(target, target === 'all' && !['home', 'accounts', 'expenses', 'reports', 'settings', 'backup'].includes(screen) ? 'home' : (keep.includes(screen) ? screen : 'home'));
  }));
  const gs = app.querySelector('#global-search');
  if (gs) gs.addEventListener('click', openGlobalSearch);
  const fab = app.querySelector('#fab');
  if (fab) fab.addEventListener('click', () => openQuickActions(division));
  return app.querySelector('#view');
}

function openQuickActions(division) {
  const sheet = openSheet({
    title: ar.add,
    bodyHtml: `<div class="grid" style="gap:10px">
      <button class="btn" data-qa="sale">${esc(ar.newSale)}</button>
      <button class="btn secondary" data-qa="purchase">${esc(ar.newPurchase)}</button>
      <button class="btn secondary" data-qa="collect">${esc(ar.collection)}</button>
      <button class="btn secondary" data-qa="pay">${esc(ar.paymentOut)}</button>
      <button class="btn secondary" data-qa="expense">${esc(ar.expenses)}</button>
    </div>`,
    onMount(s) {
      s.body.querySelectorAll('[data-qa]').forEach((b) => b.addEventListener('click', () => {
        const action = b.dataset.qa;
        s.close();
        setTimeout(() => {
          if (action === 'sale') openDocumentSheet(division, 'sale', null, render);
          else if (action === 'purchase') openDocumentSheet(division, 'purchase', null, render);
          else if (action === 'collect') openPaymentSheet(division, 'customer', null, render);
          else if (action === 'pay') openPaymentSheet(division, 'supplier', null, render);
          else if (action === 'expense') openExpenseSheet(division, null, render);
        }, 60);
      }));
    },
  });
  return sheet;
}

function openGlobalSearch() {
  openSheet({
    title: ar.search,
    bodyHtml: `<div class="field"><input id="gs-q" placeholder="${esc(ar.searchAll)}" autocomplete="off"></div>
      <div id="gs-results"></div>`,
    onMount(s) {
      const input = s.body.querySelector('#gs-q');
      const host = s.body.querySelector('#gs-results');
      const draw = () => {
        const q = input.value;
        if (!q.trim()) { host.innerHTML = ''; return; }
        const parties = store.live('parties')
          .filter((p) => can('view', p.division) && matchesQuery(p.name + ' ' + (p.phone || ''), q))
          .slice(0, 20);
        const items = store.live('items')
          .filter((i) => can('view', i.division) && matchesQuery(i.name, q)).slice(0, 20);
        const docs = store.live('documents')
          .filter((d) => can('view', d.division) && matchesQuery(d.number, q)).slice(0, 20);
        host.innerHTML = `
          ${parties.map((p) => `<a class="list-row" href="#/${p.division}/party/${p.id}/${p.isCustomer ? 'customer' : 'supplier'}">
            <span class="grow"><span class="title">${esc(p.name)} (${esc(divisionName(p.division))})</span></span>
            <span class="num">${money(partyBalance(p.id, p.isCustomer ? 'customer' : 'supplier', store.data))}</span></a>`).join('')}
          ${items.map((i) => `<a class="list-row" href="#/${i.division}/item/${i.id}">
            <span class="grow"><span class="title">${esc(i.name)} (${esc(divisionName(i.division))})</span></span></a>`).join('')}
          ${docs.map((d) => `<a class="list-row" href="#/${d.division}/doc/${d.id}">
            <span class="grow"><span class="title num">${esc(d.number)}</span> <span class="muted">(${esc(divisionName(d.division))})</span></span></a>`).join('')}
          ${!parties.length && !items.length && !docs.length ? `<p class="muted">${esc(ar.emptyHere)}</p>` : ''}`;
        host.querySelectorAll('a').forEach((a) => a.addEventListener('click', () => s.close()));
      };
      input.addEventListener('input', draw);
      input.focus();
    },
  });
}

function render() {
  const { division, screen, id, extra } = parseRoute();
  const view = shell(division, screen);
  try {
    if (screen === 'home') renderDashboard(view, division);
    else if (screen === 'sales') renderDocuments(view, division, 'sales');
    else if (screen === 'purchases') renderDocuments(view, division, 'purchases');
    else if (screen === 'customers') renderParties(view, division, 'customer');
    else if (screen === 'suppliers') renderParties(view, division, 'supplier');
    else if (screen === 'party') renderPartyDetail(view, division, id, extra || 'customer');
    else if (screen === 'items') renderItems(view, division);
    else if (screen === 'item') renderItemDetail(view, division, id);
    else if (screen === 'doc') renderDocumentDetail(view, division, id);
    else if (screen === 'accounts') renderAccounts(view, division);
    else if (screen === 'expenses') renderExpenses(view, division);
    else if (screen === 'reports') renderReports(view, division);
    else if (screen === 'settings') renderSettings(view, division);
    else if (screen === 'backup') renderBackup(view);
    else renderDashboard(view, division);
  } catch (err) {
    console.error(err);
    view.innerHTML = `<div class="banner">⚠️ ${esc(ar.errorGeneric)}</div>`;
  }
  bindNumericInputs(view);
  window.scrollTo(0, 0);
}

async function dailyProtection() {
  if (store.demo) return;
  const today = todayStr();
  const lastSnapDay = store.meta.lastSnapshotDay;
  if (lastSnapDay !== today) {
    await saveSnapshot('daily', store.snapshotPayload()).catch(() => {});
    await store.saveMeta({ lastSnapshotDay: today });
  }
  const lastBackupDay = store.meta.lastBackupAt ? store.meta.lastBackupAt.slice(0, 10) : null;
  const lastAutoAttempt = store.meta.lastAutoBackupDay;
  if (lastBackupDay !== today && lastAutoAttempt !== today && store.live('documents').length > 0) {
    await store.saveMeta({ lastAutoBackupDay: today });
    try {
      await exportBackup(true);
    } catch {
      toast(ar.autoBackupBlocked, { duration: 8000 });
    }
  }
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('./sw.js').then((reg) => {
    reg.addEventListener('updatefound', () => {
      const worker = reg.installing;
      if (!worker) return;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) {
          toast(ar.newVersion, {
            duration: 12000,
            actionLabel: '↻',
            onAction: () => {
              if (reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' });
              location.reload();
            },
          });
        }
      });
    });
  }).catch(() => {});
}

async function boot() {
  applyTheme();
  try { setDigitStyle(localStorage.getItem('pt-digits') || 'western'); } catch { /* ignore */ }
  app.innerHTML = '<div class="content"><div class="skeleton"></div></div>';
  await store.init();
  if (store.demo && store.live('documents').length === 0) await seedDemoData();
  if (store.recovered) toast(ar.recoveredToast);
  const start = () => {
    if (!location.hash) location.hash = '#/all/home';
    render();
    window.addEventListener('hashchange', render);
    document.addEventListener('keydown', (e) => {
      const tag = (e.target.tagName || '').toLowerCase();
      const typing = ['input', 'textarea', 'select'].includes(tag);
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault(); openGlobalSearch();
      } else if (!typing && e.key.toLowerCase() === 'n') {
        const { division } = parseRoute();
        if (division !== 'all') openDocumentSheet(division, 'sale', null, render);
      } else if (e.key === 'Escape') {
        const close = document.querySelector('.sheet [data-close]');
        if (close) close.click();
      }
    });
    dailyProtection().catch(() => {});
    registerServiceWorker();
  };
  if (store.meta.quickUnlock) {
    renderLock(app, store.meta.quickUnlock, start);
  } else {
    start();
  }
}

boot().catch((err) => {
  console.error(err);
  app.innerHTML = `<div class="content"><div class="banner">⚠️ ${esc(ar.errorGeneric)}</div></div>`;
});
