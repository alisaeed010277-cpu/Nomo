// App shell and boot sequence. M1 runs fully offline on this device.

import { DB_NAME, DEMO_DB_NAME, SCHEMA_VERSION, SYNCED_STORES, createDbAccess, currentVersion, openDatabase } from './db.js';
import { createAppStore } from './store.js';
import { startLocalSession, getSession } from './auth/session.js';
import { can, visibleDivisions } from './auth/permissions.js';
import { createRouter, navigate, parseRoute, routeFor } from './router.js';
import { setDigitStyle, digits, today, date } from './ui/format.js';
import { el, clear, button, iconButton } from './ui/components.js';
import { openSheet, closeTopSheet, closeSheetSilently, sheetDepth, confirmSheet } from './ui/sheet.js';
import { toast, showBanner, hideBanner } from './ui/toast.js';
import { openBackupDatabase, saveSnapshot, latestUsableSnapshot, shouldRunAutoBackup, requestPersistentStorage, storageStatus, buildBackupFile, downloadText, backupFileName } from './backup.js';
import { localStatus, createStatusStore } from './sync/status.js';
import { searchAll } from './domain/search.js';
import { generateDemoData } from './demo.js';
import { launcherTiles } from './ui/views/launcher.js';
import { t } from './i18n/ar.js';

const MODE_KEY = 'pt-mode';
const THEME_KEY = 'pt-theme';

const state = {
  mode: 'real',
  store: null,
  session: null,
  statusStore: createStatusStore(),
  settings: null,
  router: null,
};

function currentMode() {
  const stored = localStorage.getItem(MODE_KEY);
  return stored === 'demo' ? 'demo' : 'real';
}

function dbNameFor(mode) {
  return mode === 'demo' ? DEMO_DB_NAME : DB_NAME;
}

async function snapshotBeforeUpgrade(factory, name, version, backupDatabase) {
  const raw = await openDatabase({ factory, name, version });
  const access = createDbAccess(raw);
  const data = {};
  for (const storeName of SYNCED_STORES) {
    try {
      data[storeName] = await access.getAll(storeName);
    } catch {
      data[storeName] = [];
    }
  }
  access.close();
  const hasData = Object.values(data).some((rows) => rows.length > 0);
  if (!hasData) return null;
  return saveSnapshot(backupDatabase, { kind: 'pre-migration', data, schemaVersion: version, note: `v${version} -> v${SCHEMA_VERSION}` });
}

export async function boot() {
  if (typeof window !== 'undefined') window.__nomoBooted = true;
  state.mode = currentMode();
  const factory = globalThis.indexedDB;
  const dbName = dbNameFor(state.mode);
  const backupDatabase = await openBackupDatabase(factory).catch(() => null);

  const existingVersion = await currentVersion({ factory, name: dbName });
  if (existingVersion && existingVersion < SCHEMA_VERSION && backupDatabase) {
    try {
      await snapshotBeforeUpgrade(factory, dbName, existingVersion, backupDatabase);
    } catch (error) {
      console.error('pre-migration snapshot failed', error);
    }
  }

  const rawDb = await openDatabase({ factory, name: dbName });
  const db = createDbAccess(rawDb);
  const deviceId = await (async () => {
    const row = await db.get('meta', 'deviceId');
    if (row && row.value) return row.value;
    const next = `device-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    await db.put('meta', { key: 'deviceId', value: next });
    return next;
  })();

  state.session = startLocalSession();
  const store = createAppStore({ db, deviceId, userId: state.session.userId });
  state.store = store;
  await store.ensureMeta();

  state.settings = await store.settings();
  applySettings(state.settings);
  if (localStorage.getItem('pt-nav-collapsed') === '1') document.body.classList.add('nav-collapsed');

  await recoverIfEmpty(db, store, backupDatabase);

  buildShell();
  state.router = createRouter({
    container: document.getElementById('view'),
    baseContext: {
      store,
      session: state.session,
      settings: state.settings,
      mode: state.mode,
      app: {
        reloadSettings: reloadSettings,
        setDivision: (division) => navigate(division, 'dashboard'),
        openSearch: openGlobalSearch,
        requestPersistenceOnce,
      },
    },
    onRouteChange: (route) => {
      document.body.dataset.division = route.division;
      highlightNav(route);
    },
  });
  await state.router.start();
  registerServiceWorker();
  await afterBootTasks(db, store, backupDatabase);
  return state;
}

function applySettings(settings) {
  setDigitStyle(settings.private.digits);
  const theme = localStorage.getItem(THEME_KEY) || settings.private.theme || 'auto';
  document.documentElement.dataset.theme = theme === 'auto' ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : theme;
  document.documentElement.dataset.themeChoice = theme;
  if (state.mode === 'demo') document.documentElement.dataset.demo = 'true';
}

export async function reloadSettings() {
  state.settings = await state.store.settings();
  applySettings(state.settings);
  return state.settings;
}

/** Silent recovery only when the main database is completely empty. */
async function recoverIfEmpty(db, store, backupDatabase) {
  if (!(await store.isEmpty())) return;
  const pending = await db.count('outbox');
  if (pending > 0) return;
  if (!backupDatabase) return;
  const snapshot = await latestUsableSnapshot(backupDatabase).catch(() => null);
  if (!snapshot || !snapshot.data) return;
  const { importBackup } = await import('./backup.js');
  try {
    const result = await importBackup({
      dbAccess: db,
      store,
      backupDatabase: null,
      parsed: { format: 'pt-app-backup', formatVersion: 1, schemaVersion: snapshot.schemaVersion, data: snapshot.data, checksum: null },
      userId: state.session.userId,
      deviceId: store.deviceId,
    });
    if (result.ok) toast(t('backup.recoveredSilently'));
  } catch (error) {
    console.error('silent recovery failed', error);
  }
}

async function afterBootTasks(db, store, backupDatabase) {
  if (state.mode === 'demo') {
    showBanner('demo', t('demo.banner'), { tone: 'info', actionLabel: t('demo.exit'), onAction: exitDemoMode });
  }
  const settings = state.settings;
  const policies = await store.list('allocationPolicies');
  const configured = policies.some((policy) => policy.method && policy.method !== 'none');
  state.allocationUnconfigured = !configured;
  // the launcher never carries the allocation warning, whatever the allocation
  // state is: the brief allows only the demo banner and the sync pill there.
  // highlightNav keeps this true on every later navigation.
  if (!configured && parseRoute(location.hash).division !== 'launcher') {
    showBanner('allocation', t('allocation.notConfiguredBanner'), {
      tone: 'warning',
      actionLabel: t('allocation.configure'),
      onAction: () => navigate('consolidated', 'expenses'),
    });
  }
  const pending = await store.pendingChangeCount();
  state.statusStore.set(localStatus(pending));
  const lastBackupAt = await store.getMeta('lastBackupAt', null);
  if (state.mode === 'real' && backupDatabase && shouldRunAutoBackup(lastBackupAt, today())) {
    await attemptAutoBackup(store, backupDatabase);
  }
  setTimeout(() => {
    store.refreshDerivedStores().catch((error) => console.error('derived rebuild failed', error));
  }, 400);
}

export async function attemptAutoBackup(store, backupDatabase) {
  try {
    const data = {};
    for (const storeName of SYNCED_STORES) data[storeName] = await store.db.getAll(storeName);
    const file = buildBackupFile({ data, createdAt: new Date().toISOString(), schemaVersion: SCHEMA_VERSION });
    const hasData = Object.values(file.counts).some((value) => value > 0);
    if (!hasData) return;
    await saveSnapshot(backupDatabase, { kind: 'daily', data, note: 'auto daily' });
    await store.setMeta('lastBackupAt', new Date().toISOString());
    const filename = backupFileName(today(), 'auto');
    try {
      downloadText(filename, JSON.stringify(file));
      toast(t('backup.autoSaved', { file: filename }), { tone: 'success' });
    } catch {
      showBanner('backup-blocked', t('backup.blockedBanner', { file: filename }), {
        tone: 'warning',
        actionLabel: t('backup.openCentre'),
        onAction: () => navigate('consolidated', 'backup'),
        dismissible: true,
      });
    }
  } catch (error) {
    console.error('auto backup failed', error);
  }
}

let persistenceRequested = false;
export async function requestPersistenceOnce() {
  if (persistenceRequested) return;
  persistenceRequested = true;
  const status = await storageStatus();
  if (!status.supported || status.persisted) return;
  const granted = await requestPersistentStorage();
  if (!granted) return;
  toast(t('settings.storageProtected'), { tone: 'success' });
}

function buildShell() {
  const root = document.getElementById('app');
  clear(root);
  const header = el('header', { class: 'app-header', id: 'app-header' });
  const banners = el('div', { id: 'banners', class: 'banners' });
  const view = el('main', { id: 'view', class: 'view', tabindex: '-1' });
  const nav = buildNavigation();

  root.appendChild(header);
  root.appendChild(banners);
  root.appendChild(nav);
  root.appendChild(view);
  renderHeader(parseRoute(location.hash));
  state.statusStore.subscribe(updateStatusPill);
  updateStatusPill(state.statusStore.get());
}

/** Launcher header: brand, sync pill and the settings gear. Division header:
 *  back to the launcher, then the division's own icon and name. */
function renderHeader(route) {
  const header = document.getElementById('app-header');
  if (!header) return;
  clear(header);
  const isLauncher = route.division === 'launcher';
  header.className = `app-header${isLauncher ? ' app-header--launcher' : ''}`;
  const pill = el('span', { class: 'status-pill', id: 'status-pill' }, isLauncher ? t('launcher.syncLocal') : t('status.local'));
  if (isLauncher) pill.dataset.launcher = '1';
  const actions = el('div', { class: 'app-header__actions' });
  if (isLauncher) {
    // the hero on the launcher IS the brand: the top bar keeps only the gear and the pill
    actions.appendChild(pill);
    actions.appendChild(iconButton(t('launcher.settingsHint'), '⚙', () => openSettingsSheet(), 'launcher-gear'));
    header.appendChild(actions);
    return;
  }
  // inside a programme: back to the launcher (only when there is a launcher to go back to)
  if (launcherTiles().length > 1) {
    header.appendChild(iconButton(t('nav.back'), '→', () => navigate('launcher', 'home'), 'back-button'));
  }
  const divisionId = route.division;
  header.appendChild(el('div', { class: 'app-brand' },
    el('span', { class: `app-brand__mark app-brand__mark--${divisionId}`, 'aria-hidden': 'true' },
      el('img', { class: 'app-brand__icon', src: `./assets/tiles/${divisionId}.webp`, alt: '' })),
    el('div', { class: 'app-brand__text' },
      el('strong', { class: 'app-brand__name' }, t(`divisions.${divisionId}`)),
      el('span', { class: 'app-brand__sub' }, t('app.name')))));
  actions.appendChild(iconButton(t('common.search'), '⌕', () => openGlobalSearch()));
  actions.appendChild(iconButton(t('nav.collapse'), '☰', () => toggleNav(), 'nav-toggle'));
  actions.appendChild(pill);
  header.appendChild(actions);
}

/** The launcher gear: settings, backup centre and (later) users. */
function openSettingsSheet() {
  const content = el('div', { class: 'list' });
  const options = [
    { view: 'settings', label: t('nav.settings'), permission: 'manageSettings' },
    { view: 'backup', label: t('nav.backup'), permission: 'exportData' },
    { view: 'users', label: t('nav.users'), permission: 'manageUsers' },
  ];
  for (const option of options) {
    if (!can(option.permission)) continue;
    content.appendChild(el('button', {
      type: 'button',
      class: 'list-row',
      onClick: () => {
        // closeTopSheet() pops the sheet's history entry asynchronously, and that
        // back navigation would land after the new route and re-render the
        // launcher under it. Replace the sheet's entry with the route instead.
        const target = routeFor('consolidated', option.view);
        closeSheetSilently();
        history.replaceState(null, '', target);
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      },
    }, el('span', { class: 'list-row__main' }, el('span', { class: 'list-row__title' }, option.label))));
  }
  openSheet({ title: t('launcher.settings'), content });
}

function navItems() {
  const route = parseRoute(location.hash);
  const division = route.division === 'consolidated' ? 'consolidated' : route.division;
  const items = [
    { view: 'home', label: t('nav.home'), glyph: '⌂', launcher: true },
    { view: 'dashboard', label: t('nav.dashboard'), glyph: '▦', divisions: true },
    { view: 'sales', label: t('nav.sales'), glyph: '↗', permission: 'createSales' },
    { view: 'purchases', label: t('nav.purchases'), glyph: '↘', permission: 'createPurchases' },
    { view: 'customers', label: t('nav.customers'), glyph: '☺', permission: 'manageParties' },
    { view: 'suppliers', label: t('nav.suppliers'), glyph: '⚑', permission: 'manageParties' },
    { view: 'items', label: t('nav.items'), glyph: '▤', permission: 'manageItems' },
    { view: 'payments', label: t('nav.payments'), glyph: '⇄', permission: 'collect' },
    { view: 'accounts', label: t('nav.accounts'), glyph: '▣', permission: 'viewTreasury', global: true },
    { view: 'expenses', label: t('nav.expenses'), glyph: '◈', permission: 'directExpenses' },
    { view: 'reports', label: t('nav.reports'), glyph: '⌸', permission: 'viewReports' },
    { view: 'backup', label: t('nav.backup'), glyph: '⤓', global: true },
    { view: 'settings', label: t('nav.settings'), glyph: '⚙', global: true },
  ];
  return items.filter((item) => {
    if (item.launcher) return true;
    if (item.global) return can(item.permission);
    if (division === 'consolidated') return item.view === 'dashboard' ? can('viewConsolidated') : true;
    return can(item.permission, division);
  });
}

function buildNavigation() {
  const nav = el('nav', { class: 'app-nav', id: 'app-nav', 'aria-label': t('nav.main') });
  const list = navItems();
  const route = parseRoute(location.hash);
  const isPhone = window.innerWidth < 640;
  if (isPhone) {
    // phone: four destinations with the add button in the middle of the bar.
    // The button lives inside the bar, never floating over the list, so no figure
    // can ever sit behind it.
    const slots = ['dashboard', 'sales', 'purchases'];
    const shown = list.filter((item) => slots.includes(item.view));
    const moreItems = list.filter((item) => !slots.includes(item.view));
    nav.appendChild(navButton(shown.find((item) => item.view === 'dashboard') || list[0], route));
    if (shown.some((item) => item.view === 'sales')) nav.appendChild(navButton(shown.find((item) => item.view === 'sales'), route));
    nav.appendChild(el('button', {
      type: 'button',
      class: 'app-nav__item app-nav__fab',
      'aria-label': t('documents.newInvoice'),
      onClick: () => openQuickAdd(),
    }, el('span', { class: 'app-nav__fab-glyph', 'aria-hidden': 'true' }, '+'), el('span', { class: 'app-nav__label' }, t('common.add'))));
    if (shown.some((item) => item.view === 'purchases')) nav.appendChild(navButton(shown.find((item) => item.view === 'purchases'), route));
    nav.appendChild(el('button', {
      type: 'button',
      class: 'app-nav__item app-nav__item--more',
      onClick: () => openMoreMenu(moreItems),
    }, el('span', { class: 'app-nav__glyph', 'aria-hidden': 'true' }, '⋯'), el('span', { class: 'app-nav__label' }, t('nav.more'))));
    return nav;
  }
  // tablet rail and desktop sidebar: every section the user may open, no «المزيد»
  for (const item of list) nav.appendChild(navButton(item, route));
  return nav;
}

function navButton(item, route) {
  const active = item.launcher ? route.division === 'launcher' : route.view === item.view;
  return el('button', {
    type: 'button',
    class: `app-nav__item${active ? ' app-nav__item--active' : ''}`,
    'aria-current': active ? 'page' : null,
    dataset: { view: item.view },
    onClick: () => (item.launcher ? navigate('launcher', 'home') : navigate(route.division, item.view)),
  }, el('span', { class: 'app-nav__glyph', 'aria-hidden': 'true' }, item.glyph), el('span', { class: 'app-nav__label' }, item.label));
}

function openMoreMenu(items) {
  const route = parseRoute(location.hash);
  const content = el('div', { class: 'list' });
  for (const item of items) {
    content.appendChild(el('button', {
      type: 'button',
      class: 'list-row',
      onClick: () => {
        closeTopSheet();
        navigate(route.division, item.view);
      },
    }, el('span', { class: 'list-row__glyph' }, item.glyph), el('span', { class: 'list-row__main' }, el('span', { class: 'list-row__title' }, item.label))));
  }
  content.appendChild(el('button', {
    type: 'button',
    class: 'list-row',
    onClick: () => {
      closeTopSheet();
      navigate(route.division, 'backup');
    },
  }, el('span', { class: 'list-row__glyph' }, '⤓'), el('span', { class: 'list-row__main' }, el('span', { class: 'list-row__title' }, t('nav.backup')))));
  openSheet({ title: t('nav.more'), content });
}
function highlightNav(route) {
  const nav = document.getElementById('app-nav');
  if (nav) {
    const replacement = buildNavigation();
    nav.replaceWith(replacement);
  }
  renderHeader(route);
  document.body.classList.toggle('is-launcher', route.division === 'launcher');
  // the launcher carries the demo banner and the sync pill, never the allocation warning
  if (state.allocationUnconfigured) {
    if (route.division === 'launcher') hideBanner('allocation');
    else {
      showBanner('allocation', t('allocation.notConfiguredBanner'), {
        tone: 'warning',
        actionLabel: t('allocation.configure'),
        onAction: () => navigate('consolidated', 'expenses'),
      });
    }
  }
}

function toggleNav() {
  const collapsed = document.body.classList.toggle('nav-collapsed');
  localStorage.setItem('pt-nav-collapsed', collapsed ? '1' : '0');
}

let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => highlightNav(parseRoute(location.hash)), 150);
});

function updateStatusPill(status) {
  const pill = document.getElementById('status-pill');
  if (!pill) return;
  // the launcher's pill reads «محلي» in every mode until M2: the demo banner
  // directly under it already says the data is demo data
  const label = pill.dataset.launcher === '1' ? t('launcher.syncLocal') : t('demo.badge');
  if (state.mode === 'demo') {
    pill.textContent = label;
    pill.dataset.state = 'local';
    pill.onclick = () => openSheet({
      title: t('demo.title'),
      content: el('p', {}, t('demo.explain')),
    });
    return;
  }
  pill.textContent = status.pendingChanges ? t('status.pending', { count: digits(status.pendingChanges) }) : t(`status.${status.state}`);
  pill.dataset.state = status.state;
  pill.onclick = () => openSheet({
    title: t('status.title'),
    content: el('div', { class: 'stack' },
      el('p', {}, t('status.localOnlyHint')),
      el('p', { class: 'muted' }, t('status.pendingCount', { count: digits(status.pendingChanges) }))),
  });
}

function openQuickAdd() {
  const route = parseRoute(location.hash);
  const division = route.division === 'consolidated' ? (visibleDivisions()[0] || 'chicks') : route.division;
  const content = el('div', { class: 'list' });
  const options = [
    { view: 'sales', label: t('documents.newSale'), permission: 'createSales' },
    { view: 'purchases', label: t('documents.newPurchase'), permission: 'createPurchases' },
    { view: 'returns', label: t('documents.newReturn'), permission: 'createReturns' },
    { view: 'customers', label: t('parties.newCustomer'), permission: 'manageParties' },
    { view: 'suppliers', label: t('parties.newSupplier'), permission: 'manageParties' },
    { view: 'items', label: t('items.new'), permission: 'manageItems' },
    { view: 'payments', label: t('payments.new'), permission: 'collect' },
    { view: 'expenses', label: t('expenses.new'), permission: 'directExpenses' },
  ];
  for (const option of options) {
    if (!can(option.permission, division)) continue;
    content.appendChild(el('button', {
      type: 'button',
      class: 'list-row',
      onClick: () => {
        closeTopSheet();
        navigate(division, option.view, 'new');
      },
    }, el('span', { class: 'list-row__main' }, el('span', { class: 'list-row__title' }, option.label))));
  }
  openSheet({ title: t('common.add'), content });
}

export async function openGlobalSearch() {
  const store = state.store;
  const resultsNode = el('div', { class: 'list' });
  const dataset = await store.loadDataset();
  const search = el('input', { class: 'input input--search', type: 'search', placeholder: t('common.search'), autocomplete: 'off' });
  const render = (text) => {
    clear(resultsNode);
    if (!text.trim()) {
      resultsNode.appendChild(el('p', { class: 'muted' }, t('search.hint')));
      return;
    }
    const route = parseRoute(location.hash);
    const allowed = route.division === 'consolidated' ? null : [route.division];
    const results = searchAll(text, dataset, { allowedDivisions: allowed });
    if (!results.length) {
      resultsNode.appendChild(el('p', { class: 'muted' }, t('common.noResults')));
      return;
    }
    for (const result of results) {
      const divisionLabel = route.division === 'consolidated' ? ` (${t(`divisions.${result.division}`)})` : '';
      const title = result.kind === 'party' ? `${result.title}${divisionLabel}` : result.title;
      resultsNode.appendChild(el('button', {
        type: 'button',
        class: 'list-row',
        onClick: () => {
          closeTopSheet();
          const view = result.kind === 'party'
            ? (result.subtitle === 'supplier' ? 'parties' : 'parties')
            : result.kind === 'item' ? 'item' : 'documents';
          navigate(result.division, view, result.id);
        },
      }, el('span', { class: 'list-row__main' },
        el('span', { class: 'list-row__title' }, title),
        el('span', { class: 'list-row__subtitle' }, t(`search.kind.${result.kind}`)))));
    }
  };
  search.addEventListener('input', () => render(search.value));
  render('');
  openSheet({ title: t('common.search'), content: el('div', { class: 'stack' }, search, resultsNode), size: 'full' });
  setTimeout(() => search.focus(), 60);
}

export async function exitDemoMode() {
  localStorage.setItem(MODE_KEY, 'real');
  location.reload();
}

export async function enterDemoMode(store, backupDatabase) {
  localStorage.setItem(MODE_KEY, 'demo');
  const demoDb = await openDatabase({ name: DEMO_DB_NAME });
  const access = createDbAccess(demoDb);
  const demoStore = createAppStore({ db: access, deviceId: 'demo-device', userId: 'demo-owner' });
  await demoStore.ensureMeta();
  if (await demoStore.isEmpty()) await generateDemoData(demoStore);
  location.reload();
}

export function getAppState() {
  return state;
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol === 'file:') return;
  navigator.serviceWorker.register('./sw.js').then((registration) => {
    const notify = (worker) => {
      if (!worker) return;
      showBanner('update', t('sw.newVersion'), {
        tone: 'info',
        actionLabel: t('sw.reload'),
        onAction: () => {
          // reload only once the new worker actually controls the page: reloading
          // immediately races the activation and lands back on the old cache, so the
          // app looked unchanged after an update the user had just accepted
          let reloaded = false;
          const reloadOnce = () => {
            if (reloaded) return;
            reloaded = true;
            location.reload();
          };
          navigator.serviceWorker.addEventListener('controllerchange', reloadOnce, { once: true });
          worker.postMessage({ type: 'SKIP_WAITING' });
          setTimeout(reloadOnce, 2500);
        },
        dismissible: true,
      });
    };
    if (registration.waiting) notify(registration.waiting);
    registration.addEventListener('updatefound', () => {
      const worker = registration.installing;
      if (!worker) return;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) notify(worker);
      });
    });
  }).catch((error) => console.error('service worker registration failed', error));
}

document.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    openGlobalSearch();
  }
  if (event.key === 'Escape' && sheetDepth() > 0) {
    event.preventDefault();
    closeTopSheet();
  }
  if (event.key.toLowerCase() === 'n' && !event.ctrlKey && !event.metaKey && !/input|textarea|select/i.test(document.activeElement.tagName) && sheetDepth() === 0) {
    const route = parseRoute(location.hash);
    if (can('createSales', route.division === 'consolidated' ? visibleDivisions()[0] : route.division)) {
      event.preventDefault();
      openQuickAdd();
    }
  }
});

window.addEventListener('online', () => state.statusStore.set({ state: 'local' }));
window.addEventListener('offline', () => state.statusStore.set({ state: 'local' }));

document.addEventListener('pt:saved', () => {
  requestPersistenceOnce();
  state.store.pendingChangeCount().then((count) => state.statusStore.set(localStatus(count)));
});

if (typeof window !== 'undefined') {
  window.addEventListener('DOMContentLoaded', () => {
    boot().catch((error) => {
      console.error(error);
      const view = document.getElementById('view');
      if (view) {
        clear(view);
        view.appendChild(el('div', { class: 'empty-state' },
          el('p', { class: 'empty-state__title' }, t('errors.bootFailed')),
          el('p', { class: 'empty-state__hint' }, String(error && error.message ? error.message : error))));
      }
    });
  });
}
