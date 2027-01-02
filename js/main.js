// App shell and boot sequence. M1 runs fully offline on this device.

import { DB_NAME, DEMO_DB_NAME, SCHEMA_VERSION, SYNCED_STORES, createDbAccess, currentVersion, openDatabase } from './db.js';
import { createAppStore, TAB_ID } from './store.js';
import { createSessionRenewal } from './auth/renewal.js';
import { startLocalSession, getSession, loadSession, clearSession, watchSessionChanges, signalSessionChange, isLinked, needsLogin as sessionNeedsLogin } from './auth/session.js';
import { loadApiBase } from './config/backend.js';
import { APP_VERSION } from './config/version.js';
import { createSyncEngine, pullOutcomeToast } from './sync/engine.js';
import { syncedNow } from './sync/clock.js';
import { needsQuickUnlock, openLockScreen, openDeviceLogin, openSetupFlow, showBlockedScreen } from './ui/views/login.js';
import { can, canAny, visibleDivisions, setPermissions, permissionsForSession } from './auth/permissions.js';
import { createRouter, navigate, parseRoute, routeFor } from './router.js';
import { digits, today, date, dateTime } from './ui/format.js';
import { el, clear, button, iconButton } from './ui/components.js';
import { openSheet, closeTopSheet, closeSheetSilently, sheetDepth, confirmSheet, hasDirtySheet } from './ui/sheet.js';
import { toast, showBanner, hideBanner } from './ui/toast.js';
import { openBackupDatabase, saveSnapshot, listSnapshots, latestUsableSnapshot, shouldRunAutoBackup, snapshotDay, requestPersistentStorage, storageStatus, buildBackupFile, downloadText, backupFileName, hasBookData, silentRecoveryDecision } from './backup.js';
import { localStatus, createStatusStore } from './sync/status.js';
import { searchAll } from './domain/search.js';
import { generateDemoData } from './demo.js';
import { launcherTiles } from './ui/views/launcher.js';
import { t } from './i18n/ar.js';

// The module graph loaded, so boot is alive: the boot guard waits for a slow
// boot (big local book, offline phone) instead of reloading under it (3.3.24).
if (typeof window !== 'undefined') window.__nomoBooting = true;

const MODE_KEY = 'pt-mode';
const THEME_KEY = 'pt-theme';

/** The router's shared context; its settings are replaced when a pull carries new ones. */
let routerBaseContext = null;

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

  // The session and the server address are read before the store is created: the store
  // needs the user id and the device code the server assigned for document numbering.
  await loadApiBase(db);
  state.session = await loadSession(db);
  setPermissions(permissionsForSession(state.session));
  const store = createAppStore({
    db,
    deviceId,
    userId: state.session.userId,
    deviceCode: state.session.deviceCode,
    clock: syncedNow,
  });
  state.store = store;
  const linkedBefore = Boolean(state.session.workspaceId);
  const syncedBefore = Boolean(await store.getMeta('hasSyncedBefore', false));
  // A linked device does not create its own default settings before its first pull:
  // the server's settings must land first, or the defaults would look like edits.
  await store.ensureMeta({ deferDefaults: linkedBefore && !syncedBefore });

  state.settings = await store.settings();
  applySettings(state.settings);
  if (localStorage.getItem('pt-nav-collapsed') === '1') document.body.classList.add('nav-collapsed');

  // A linked device's authoritative book comes from the server pull, never
  // from a snapshot: if its first pull failed or is incomplete and an older
  // local snapshot exists, reviving it would queue a wiped/old book into
  // the workspace and merge two books silently. recoverIfEmpty only
  // revives on an unlinked device; on a linked one it reports the block so
  // a visible banner can say what happened and where the snapshot lives.
  const recovery = await recoverIfEmpty(db, store, backupDatabase, { linked: linkedBefore });
  await ensureDemoSeed(db, store);

  buildShell();
  if (recovery === 'blocked-linked') {
    showBanner('recovery-blocked-linked', t('backup.recoveryBlockedLinked'), {
      tone: 'warning',
      actionLabel: t('sync.nav'),
      onAction: () => navigate('consolidated', 'sync'),
      dismissible: true,
    });
  }
  const baseContext = {
      store,
      session: state.session,
      settings: state.settings,
      mode: state.mode,
      app: {
        statusStore: state.statusStore,
        get engine() {
          return state.engine;
        },
        needsLogin: () => Boolean(isLinked() && (sessionNeedsLogin() || state.engine?.state.lastError === 'login-required')),
        syncNow: () => manualSyncNow(),
        fullRepull: () => (state.engine ? state.engine.fullRepull() : Promise.resolve()),
        openLogin: (reason) => openLoginOverlay(reason || 'expired'),
        unlink: async () => {
          if (state.engine) state.engine.stop();
          await clearSession(state.store.db);
          location.reload();
        },
        reloadSettings: reloadSettings,
        setDivision: (division) => navigate(division, 'dashboard'),
        openSearch: openGlobalSearch,
        requestPersistenceOnce,
      },
  };
  // Kept so a settings row pulled from another device can replace the snapshot the open
  // screens were drawn with, instead of leaving them on boot-time values.
  routerBaseContext = baseContext;
  state.router = createRouter({
    container: document.getElementById('view'),
    baseContext,
    onRouteChange: (route) => {
      document.body.dataset.division = route.division;
      highlightNav(route);
    },
  });
  await state.router.start();
  if (typeof window !== 'undefined') { window.__nomoBooted = true; window.__nomoBooting = false; }
  try { window.sessionStorage.removeItem('nomo-boot-retry'); } catch { /* private mode */ }
  registerServiceWorker();
  await afterBootTasks(store);
  // The daily backup downloads a file, and on iPhone Safari a programmatic
  // download opens the file preview over the app and kills the network
  // request that follows it (the 3.3.21 linking failure). So it never runs
  // before the session sync: setupSync hands it the moment that first sync
  // attempt has settled — after unlock, after login, or straight away on a
  // device with no session to sync.
  pendingDailyBackup = () => maybeDailyBackup(store, backupDatabase);
  await setupSync(db, store, runPendingDailyBackup);
  return state;
}

/**
 * Wires the sync engine and decides what this device needs first: unlock, login,
 * the initial pull, or a normal sync. Every screen is a full-screen overlay so no
 * business write can happen behind it.
 */
async function setupSync(db, store, afterSessionSync = async () => {}) {
  const engine = createSyncEngine({
    store,
    db,
    getSession,
    statusStore: state.statusStore,
    mode: state.mode,
    ensureAccess: state.mode === 'real' ? createSessionRenewal(db, () => {
      // Passive renewal repaint: sync, devices and conflicts all read the
      // session, so standing on any of them when the token renews must
      // redraw instead of keeping the stale «انتهت الجلسة» face.
      if (state.router && ['sync', 'devices', 'conflicts'].includes(parseRoute(location.hash).view)
        && !document.querySelector('.sheet, .sync-overlay')) state.router.refresh();
    }) : null,
    pullBeforeFirstPush: true,
    onFirstPull: async () => { await seedWorkspaceDefaults(store); await applyPulledSettings(); state.router.refresh(); },
    onRemoteData: queueRemoteViewRefresh,
    // A dead session is the one thing that must reach the person: the PIN screen is the
    // only way back, so never leave a device sitting on a stopped pill.
    onNeedsLogin: () => openLoginOverlay('expired'),
    onBlocked: (blocked) => {
      if (blocked.kind === 'revoked') signalSessionChange('revoked', getSession()?.deviceId);
      else showBlocked(blocked);
    },
  });
  state.engine = engine;
  const session = getSession();
  if (state.mode === 'demo' || !session || !session.workspaceId) {
    state.statusStore.set(localStatus(await store.pendingChangeCount()));
    // The PIN lock protects this device whether or not it is linked: the local
    // book is exactly the one a stranger holding the laptop would open.
    if (state.mode === 'real' && await needsQuickUnlock(db)) {
      openLockScreen({ db, onUnlock: () => { void afterSessionSync(); } });
    } else {
      await afterSessionSync();
    }
    return;
  }
  watchSessionChanges(async (event) => {
    if (state.engine !== engine) return;
    if (event?.kind === 'unlinked') {
      if ((await loadSession(db)).workspaceId) return;
      engine.stop();
      engine.clearBlocked();
      await engine.publish();
    } else if (event?.kind === 'revoked' && event.deviceId && event.deviceId === getSession()?.deviceId) {
      engine.state.blocked = { kind: 'revoked' };
      engine.state.lastError = 'device-revoked';
      await engine.publish();
    } else return;
    if (parseRoute(location.hash).view === 'sync' && !document.querySelector('.sheet, .sync-overlay')) state.router.refresh();
  });
  engine.state.lastSyncAt = await store.getMeta('lastSyncAt', null);
  engine.start();
  const proceed = () => engine.syncNow({ reason: 'open' });
  if (await needsQuickUnlock(db)) {
    openLockScreen({
      db,
      onUnlock: () => { proceed().then(() => afterSessionSync(), () => afterSessionSync()); },
    });
    return;
  }
  try {
    await proceed();
  } finally {
    // Even a sync that throws has already made its network request; the
    // daily backup is released after it either way, never before it.
    await afterSessionSync();
  }
}

// Pulling already updates IndexedDB. Repaint open business screens too, without
// moving the user away from a sheet, input in progress, or their current filters.
// 'home' included: its overdue badges are business data too, and a pull
// must repaint them like the dashboard's, not leave yesterday's counts.
const liveBusinessViews = new Set(['home', 'dashboard', 'sales', 'purchases', 'returns', 'compensations',
  'documents', 'customers', 'suppliers', 'parties', 'items', 'item', 'payments', 'accounts', 'cheques', 'expenses']);
let pendingRemoteView;
let pendingSettingsRefresh = false;
function queueRemoteViewRefresh(pulled) {
  pendingRemoteView = location.hash;
  if (pulled && pulled.settingsChanged) pendingSettingsRefresh = true;
  requestAnimationFrame(flushRemoteViewRefresh);
}

/** Nothing is repainted over a sheet, a draft, a filter in use, or a hidden tab. */
function quietToRepaint() {
  // hasDirtySheet also covers keyed page drafts (settings cards): a pulled
  // settings row must not redraw the settings page over an unsaved card.
  return !(document.hidden || hasDirtySheet() || document.querySelector('.sheet, .sync-overlay')
    || document.activeElement?.matches('input, select, textarea, [contenteditable]')
    || [...document.querySelectorAll('#view .filters input, #view .filters select')].some((field) => field.value));
}

/**
 * A settings row that arrived from another device (company name, logo, tagline, categories,
 * theme) must reach the open screen: views read settings from the router context, so the
 * context is replaced too. Returns whether anything actually differs from what is on screen.
 */
async function applyPulledSettings() {
  if (!state.store) return false;
  const before = JSON.stringify(state.settings);
  const fresh = await reloadSettings();
  if (routerBaseContext) routerBaseContext.settings = fresh;
  return JSON.stringify(fresh) !== before;
}

async function flushRemoteViewRefresh() {
  if (!state.router) return;
  if (pendingSettingsRefresh && quietToRepaint()) {
    pendingSettingsRefresh = false;
    if (await applyPulledSettings()) {
      const top = window.scrollY;
      pendingRemoteView = null;
      await state.router.refresh();
      if (top) window.scrollTo(0, top);
    }
  }
  if (!pendingRemoteView) return;
  if (pendingRemoteView !== location.hash || !liveBusinessViews.has(parseRoute(location.hash).view)) {
    pendingRemoteView = null;
    return;
  }
  if (!quietToRepaint()) return;
  const hash = pendingRemoteView;
  pendingRemoteView = null;
  const top = window.scrollY;
  await state.router.refresh();
  if (location.hash === hash && top) window.scrollTo(0, top);
}
for (const event of ['focusout', 'input', 'pt:sheet-closed', 'visibilitychange']) {
  document.addEventListener(event, () => { if (pendingRemoteView || pendingSettingsRefresh) requestAnimationFrame(flushRemoteViewRefresh); });
}

let loginOverlay = null;
function openLoginOverlay(reason) {
  if (!state.store || loginOverlay?.root.isConnected) return;
  loginOverlay = openDeviceLogin({
    db: state.store.db,
    store: state.store,
    engine: state.engine,
    reason,
    onDone: () => {
      if (state.engine) state.engine.clearBlocked();
      state.router.refresh();
      const syncing = state.engine ? state.engine.syncNow({ reason: 'login' }) : Promise.resolve();
      // A daily backup held back while this login screen was up runs only
      // once the post-login sync has settled, never before its request.
      Promise.resolve(syncing).then(() => runPendingDailyBackup(), () => runPendingDailyBackup());
    },
    // Cancelling the login (or the wipe decision behind it) ends the wait:
    // no fetch follows, so the held daily backup runs instead of staying
    // pending until the next boot.
    onCancel: () => runPendingDailyBackup(),
  });
}

/**
 * «زامن الآن» by hand — the one way out of a logo block. The engine
 * itself releases a LOGO block on an explicit manual/login sync, and
 * only while online: clearing it here unconditionally released it
 * offline too, so the next automatic sync re-blocked and re-opened
 * the blocked screen over the work. Protocol/revoked/mismatch blocks
 * are not his to wave away with a button and stay exactly as they
 * were. Automatic syncs (open, retry, noteChange) never pass here.
 */
function manualSyncNow() {
  if (!state.engine) return Promise.resolve();
  return state.engine.syncNow({ reason: 'manual' });
}

function showBlocked(blocked) {
  showBlockedScreen({
    kind: blocked.kind,
    details: blocked,
    onSignIn: () => openLoginOverlay('expired'),
    onRestoreSource: () => restoreSourceDevice(),
    // Closing the blocked screen releases the held daily backup; signing in
    // or restoring hands the wait to the login/setup screen instead.
    onClose: () => runPendingDailyBackup(),
  });
}

/**
 * «اعتبر هذا الجهاز هو المصدر» — only the owner, only after a typed confirmation and an
 * automatic snapshot. The device keeps every record, forgets the old workspace cursor,
 * and re-links as a first device, which uploads everything again.
 */
async function restoreSourceDevice() {
  const db = state.store.db;
  const store = state.store;
  try {
    const backupDatabase = await openBackupDatabase(globalThis.indexedDB).catch(() => null);
    if (backupDatabase) {
      const data = await db.readSnapshot(SYNCED_STORES);
      await saveSnapshot(backupDatabase, { kind: 'pre-risk', data, note: 'before re-uploading this device as the source' });
    }
    await db.tx([...SYNCED_STORES, 'recordSync', 'meta'], 'readwrite', async (tx) => {
      await tx.clear('recordSync');
      await tx.put('meta', { key: 'syncCursor', value: 0 });
      await tx.put('meta', { key: 'hasSyncedBefore', value: false });
    });
  } catch (error) {
    console.error('source snapshot failed', error);
  }
  await clearSession(db);
  if (state.engine) state.engine.clearBlocked();
  openSetupFlow({
    db,
    store,
    engine: state.engine,
    session: getSession(),
    onDone: () => {
      state.router.refresh();
    },
    onCancel: () => runPendingDailyBackup(),
  });
}

function applySettings(settings) {
  // One numbering system for the whole app, by the owner's decision (14 Dec):
  // Western digits with Western separators, e.g. 600.00 and 1,234.56.
  const theme = localStorage.getItem(THEME_KEY) || settings.private.theme || 'auto';
  document.documentElement.dataset.theme = theme === 'auto' ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : theme;
  document.documentElement.dataset.themeChoice = theme;
  if (state.mode === 'demo') document.documentElement.dataset.demo = 'true';
}

export async function reloadSettings() {
  state.settings = await state.store.settings();
  applySettings(state.settings);
  // Views read settings from the router context (the launcher's brand,
  // division names and cheque mode): replacing only state.settings left
  // home showing the boot-time snapshot until a full reload.
  if (routerBaseContext) routerBaseContext.settings = state.settings;
  return state.settings;
}

/**
 * Silent recovery only when the main database is completely empty AND the
 * device is unlinked. Returns the decision so boot can surface the linked
 * case instead of silently doing nothing (or worse, reviving).
 */
async function recoverIfEmpty(db, store, backupDatabase, { linked } = {}) {
  // The demo book is a shop window: it must never announce that the owner's data was
  // restored from a snapshot, and it must never import the real book into the demo.
  if (state.mode !== 'real') return 'none';
  const empty = await store.isEmpty();
  const pending = empty ? await db.count('outbox').catch(() => 1) : 0;
  const snapshot = empty && pending === 0 && backupDatabase
    ? await latestUsableSnapshot(backupDatabase).catch(() => null)
    : null;
  const decision = silentRecoveryDecision({
    linked: Boolean(linked), empty, pending, hasSnapshot: Boolean(snapshot && snapshot.data),
  });
  if (decision !== 'recover') return decision;
  const { importBackup, checksumOf } = await import('./backup.js');
  try {
    const result = await importBackup({
      dbAccess: db,
      store,
      backupDatabase: null,
      parsed: { format: 'pt-app-backup', formatVersion: 1, schemaVersion: snapshot.schemaVersion, data: snapshot.data, checksum: checksumOf(snapshot.data) },
      userId: state.session.userId,
      deviceId: store.deviceId,
    });
    if (result.ok) {
      const openingHeld = (result.protectedOpeningBalances || []).length;
      toast(openingHeld
        ? `${t('backup.recoveredSilently')} ${t('backup.openingDuplicateHeld', { count: digits(openingHeld) })}`
        : t('backup.recoveredSilently'),
      openingHeld ? { tone: 'warning', duration: 8000 } : undefined);
    }
    return result.ok ? 'recovered' : 'none';
  } catch (error) {
    console.error('silent recovery failed', error);
    return 'none';
  }
}

const DEMO_SEED_MARK = 'demoSeedVersion';
const DEMO_SEED_VERSION = 1;
const DEMO_STORES = ['parties', 'openingBalances', 'items', 'documents', 'payments', 'accounts',
  'transfers', 'expenses', 'recurringExpenseTemplates', 'allocationPolicies', 'auditLog', 'settings'];

/**
 * Demo mode is what the owner shows the client, so a half-built demo is worse than none.
 * The demo database is wiped and rebuilt in one go, and it is only marked ready once the
 * seeding actually finished. A failure leaves the real mode untouched and says so.
 */
function showDemoSeeding() {
  if (typeof document === 'undefined' || document.querySelector('.demo-seeding')) return null;
  const overlay = el('div', { class: 'demo-seeding', role: 'status', 'aria-live': 'polite' },
    el('div', { class: 'demo-seeding__spinner', 'aria-hidden': 'true' }),
    el('p', { class: 'demo-seeding__text' }, t('demo.seeding')));
  document.body.appendChild(overlay);
  return overlay;
}

async function ensureDemoSeed(db, store) {
  if (state.mode !== 'demo') return true;
  const seeded = Number(await store.getMeta(DEMO_SEED_MARK, 0)) || 0;
  if (seeded >= DEMO_SEED_VERSION && !(await store.isEmpty())) return true;
  // Seeding can take many seconds: say so on screen instead of leaving a
  // blank page that looks hung.
  const seedingOverlay = showDemoSeeding();
  if (typeof window !== 'undefined') window.__nomoSeeding = true;
  try {
    await db.tx(DEMO_STORES.concat(['outbox', 'stockMovements', 'aggregates']).filter((name) => name !== 'settings'), 'readwrite', async (tx) => {
      for (const name of DEMO_STORES) {
        if (name === 'settings') continue;
        await tx.clear(name).catch(() => {});
      }
      await tx.clear('outbox').catch(() => {});
      await tx.clear('stockMovements').catch(() => {});
      await tx.clear('aggregates').catch(() => {});
    }).catch(async () => {
      // a store that does not exist in this schema version is not a reason to stop
      for (const name of DEMO_STORES) {
        if (name === 'settings') continue;
        await db.clear(name).catch(() => {});
      }
    });
    await generateDemoData(store);
    const counts = await store.counts();
    const filled = ['parties', 'items', 'documents', 'payments'].reduce((sum, name) => sum + (counts[name] || 0), 0);
    if (filled < 50) throw new Error(`demo data incomplete: ${JSON.stringify(counts)}`);
    await store.setMeta(DEMO_SEED_MARK, DEMO_SEED_VERSION);
    return true;
  } catch (error) {
    console.error('demo seed failed', error);
    showBanner('demo-seed', t('demo.seedFailed'), { tone: 'error', actionLabel: t('demo.retry'), onAction: () => location.reload() });
    return false;
  } finally {
    if (typeof window !== 'undefined') window.__nomoSeeding = false;
    if (seedingOverlay) seedingOverlay.remove();
  }
}

/**
 * The owner's licence lock. Nothing shows while the licence is active: the banner appears
 * only when the server has switched this workspace to read-only.
 */
function applyLicenseBanner(locked) {
  if (locked) showBanner('license', t('backup.readOnlyBanner'), { tone: 'warning' });
  else hideBanner('license');
}

async function afterBootTasks(store) {
  applyLicenseBanner(await store.licenseLocked());
  document.addEventListener('pt:license', (event) => applyLicenseBanner(Boolean(event.detail && event.detail.locked)));
  if (state.mode === 'demo') {
    showBanner('demo', t('demo.banner'), { tone: 'info', actionLabel: t('demo.exit'), onAction: exitDemoMode });
  }
  // M3: shared expenses are no longer allocated to divisions, so the allocation
  // warning banner is gone from every screen.
  await seedWorkspaceDefaults(store);
  const pending = await store.pendingChangeCount();
  state.statusStore.set(localStatus(pending));
  // No daily backup here: it downloads a file, and no automatic download may
  // precede the session sync's network request on iPhone Safari. Boot arms
  // it as pendingDailyBackup and setupSync releases it after that sync.
  setTimeout(() => {
    store.refreshDerivedStores().catch((error) => console.error('derived rebuild failed', error));
  }, 400);
}

let pendingDailyBackup = null;

/**
 * Releases the armed daily backup once — unless a login/blocked overlay is
 * still up, whose own fetch must not follow a download either. Then it stays
 * pending until that overlay resolves: login completion, cancelling the
 * login/decision/setup, closing the blocked screen, or the next boot. The
 * day is unmarked until it actually runs, so nothing is silently skipped.
 */
async function runPendingDailyBackup() {
  if (!pendingDailyBackup) return;
  if (typeof document !== 'undefined' && document.querySelector('.sync-overlay')) return;
  const run = pendingDailyBackup;
  pendingDailyBackup = null;
  try {
    await run();
  } catch (error) {
    console.error('daily backup failed', error);
  }
}

async function maybeDailyBackup(store, backupDatabase) {
  if (state.mode !== 'real' || !backupDatabase) return;
  // The daily file is a full data export: a member without exportData must
  // not receive it just because the backup screen is hidden from him.
  if (!can('exportData')) return;
  const lastBackupAt = await store.getMeta('lastBackupAt', null);
  if (shouldRunAutoBackup(lastBackupAt, today())) {
    await attemptAutoBackup(store, backupDatabase);
  }
}

export async function attemptAutoBackup(store, backupDatabase) {
  if (!can('exportData')) return;
  try {
    const data = await store.db.readSnapshot(SYNCED_STORES);
    const file = buildBackupFile({ data, createdAt: new Date().toISOString(), schemaVersion: SCHEMA_VERSION });
    // Settings, the audit trail and the two seeded default accounts are not a book: a fresh
    // install holds only those, and they used to count as data and download an empty backup.
    const hasData = hasBookData(file.counts);
    if (!hasData) return;
    // Once per calendar day, in the device's own timezone, checked twice:
    //  - the day key on the device (meta), which an import never touches, so a restore cannot
    //    hand back yesterday's «not backed up yet»;
    //  - the snapshots themselves, which are the record of what actually exists.
    // Both compare LOCAL days. Reading a UTC stamp's first ten characters against a local day
    // key is what made this fire on every open between midnight and 02:00 in Cairo.
    const todayKey = today();
    const lastDay = await store.getMeta('lastBackupDay', null);
    if (lastDay === todayKey) return;
    const existing = await listSnapshots(backupDatabase);
    const already = (existing || []).some((snapshot) => snapshot.kind === 'daily'
      && snapshotDay(snapshot) === todayKey);
    if (already) {
      await store.setMeta('lastBackupAt', new Date().toISOString());
      await store.setMeta('lastBackupDay', todayKey);
      return;
    }
    await saveSnapshot(backupDatabase, { kind: 'daily', data, note: 'auto daily' });
    await store.setMeta('lastBackupAt', new Date().toISOString());
    // written before the download so a blocked download cannot make the app try again on the
    // next open: the day is spent either way, and the banner tells him how to get the file
    await store.setMeta('lastBackupDay', todayKey);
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
  syncChromeMetrics();
  observeChrome();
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
  const current = state.statusStore ? state.statusStore.get() : null;
  const pill = el('span', { class: 'status-pill', id: 'status-pill' },
    state.mode === 'demo' ? t('demo.badge') : pillLabel(current));
  pill.dataset.state = state.mode === 'demo' ? 'local' : (current ? current.state : 'local');
  if (isLauncher) pill.dataset.launcher = '1';
  if (state.statusStore) {
    const status = state.statusStore.get();
    pill.onclick = () => openSyncDetailSheet(status);
  }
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
      el('strong', { class: 'app-brand__name' }, (state.settings && state.settings.private.divisionNames && state.settings.private.divisionNames[divisionId]) || t(`divisions.${divisionId}`)),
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
    { view: 'sync', label: t('sync.nav'), permission: null },
    { view: 'users', label: t('nav.users'), permission: 'manageUsers' },
    { view: 'integrity', label: t('integrity.title'), permission: 'manageSettings' },
  ];
  for (const option of options) {
    if (option.permission && !can(option.permission)) continue;
    content.appendChild(el('button', {
      type: 'button',
      class: 'list-row',
      onClick: () => {
        // the sheet owns a history entry: replace it with the route rather than closing
        // first, or the pop lands after the new route and re-renders the launcher under it
        goFromSheet('consolidated', option.view);
      },
    }, el('span', { class: 'list-row__main' }, el('span', { class: 'list-row__title' }, option.label))));
  }
  // A member with none of these permissions used to get a blank sheet.
  if (!content.childNodes.length) {
    content.appendChild(el('p', { class: 'muted' }, t('errors.noAccessHint')));
  }
  openSheet({ title: t('launcher.settings'), content });
}

function navItems() {
  const route = parseRoute(location.hash);
  const division = route.division;
  // M3 navigation (brief 3.6). The launcher keeps only its own entry.
  if (division === 'launcher') {
    return [{ view: 'home', label: t('nav.home'), glyph: '⌂', launcher: true }];
  }
  if (division === 'consolidated') {
    return [
      { view: 'home', label: t('nav.home'), glyph: '⌂', launcher: true },
      { view: 'dashboard', label: t('nav.dashboard'), glyph: '▦' },
      { view: 'expenses', label: t('nav.sharedExpenses'), glyph: '◈' },
      { view: 'accounts', label: t('nav.treasury'), glyph: '▣' },
      { view: 'cheques', label: t('nav.cheques'), glyph: '⌗' },
      { view: 'reports', label: t('nav.reports'), glyph: '⌸' },
      ...(can('manageSettings') ? [{ view: 'settings', label: t('nav.settings'), glyph: '⚙' }] : []),
    ];
  }
  // inside a division: الرئيسية، مبيعات، مشتريات، التحصيل والسداد، ثم «المزيد»
  return [
    { view: 'home', label: t('nav.home'), glyph: '⌂', launcher: true },
    { view: 'dashboard', label: t('nav.dashboard'), glyph: '▦' },
    { view: 'sales', label: t('nav.sales'), glyph: '↗' },
    { view: 'purchases', label: t('nav.purchases'), glyph: '↘' },
    { view: 'returns', label: t('nav.returns'), glyph: '↩' },
    // Compensations stay hidden until Ali approves the proposed accounting
    // policy (F-09: free goods out charge cost only, -cost, unified across
    // division profit and item/party profitability). Existing records
    // calculate under that proposed policy; only the menu entry is withheld
    // pending اعتماد علي. Returns above stay visible.
    { view: 'payments', label: t('nav.payments'), glyph: '⇄' },
    { view: 'customers', label: t('nav.customers'), glyph: '☺' },
    { view: 'suppliers', label: t('nav.suppliers'), glyph: '⚑' },
    { view: 'items', label: t('nav.items'), glyph: '▤' },
    { view: 'cheques', label: t('nav.cheques'), glyph: '⌗' },
    { view: 'expenses', label: t('nav.expenses'), glyph: '◈' },
    { view: 'reports', label: t('nav.reports'), glyph: '⌸' },
  ];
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
    // Consolidated has no sales/purchases: its bar used to collapse to
    // dashboard + add + more. Balance it with its own daily destinations
    // (F-22); a division keeps dashboard/sales/purchases.
    const slots = route.division === 'consolidated'
      ? ['dashboard', 'accounts', 'reports']
      : ['dashboard', 'sales', 'purchases'];
    const shown = list.filter((item) => slots.includes(item.view));
    const moreItems = list.filter((item) => !slots.includes(item.view));
    nav.appendChild(navButton(shown.find((item) => item.view === 'dashboard') || list[0], route));
    if (shown.some((item) => item.view === slots[1])) nav.appendChild(navButton(shown.find((item) => item.view === slots[1]), route));
    nav.appendChild(el('button', {
      type: 'button',
      class: 'app-nav__item app-nav__fab',
      'aria-label': t('documents.newInvoice'),
      onClick: () => openQuickAdd(),
    }, el('span', { class: 'app-nav__fab-glyph', 'aria-hidden': 'true' }, '+'), el('span', { class: 'app-nav__label' }, t('common.add'))));
    if (shown.some((item) => item.view === slots[2])) nav.appendChild(navButton(shown.find((item) => item.view === slots[2]), route));
    nav.appendChild(el('button', {
      type: 'button',
      class: 'app-nav__item app-nav__item--more',
      onClick: () => openMoreMenu(moreItems),
    }, el('span', { class: 'app-nav__glyph', 'aria-hidden': 'true' }, '⋯'), el('span', { class: 'app-nav__label' }, t('nav.more'))));
    return nav;
  }
  // tablet rail and desktop sidebar: every section the user may open, no «المزيد»
  for (const item of list) nav.appendChild(navButton(item, route));
  // The release number sits at the very bottom of the sidebar so it is known
  // at a glance, without opening settings (owner request).
  nav.appendChild(el('div', { class: 'app-nav__version' },
    t('settings.aboutVersion', { version: digits(APP_VERSION) })));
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

/**
 * Leaving a sheet for a route. A sheet owns a history entry, and closing it with
 * history.back() lands after the new route and cancels it: a real tap on «مصروف جديد»
 * traced back → popstate → #/chicks/expenses/new → popstate → #/chicks/sales in 3 ms, so
 * the menu item looked dead. Replace the sheet's entry with the destination instead, so
 * Back returns to the page he was on rather than to the launcher.
 */
function goFromSheet(division, view, id) {
  const target = routeFor(division, view, id);
  closeSheetSilently();
  history.replaceState(null, '', target);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

function openMoreMenu(items) {
  const route = parseRoute(location.hash);
  const content = el('div', { class: 'list' });
  for (const item of items) {
    content.appendChild(el('button', {
      type: 'button',
      class: 'list-row',
      onClick: () => goFromSheet(item.launcher ? 'launcher' : route.division, item.view),
    }, el('span', { class: 'list-row__glyph' }, item.glyph), el('span', { class: 'list-row__main' }, el('span', { class: 'list-row__title' }, item.label))));
  }
  if (can('exportData')) {
    content.appendChild(el('button', {
      type: 'button',
      class: 'list-row',
      onClick: () => goFromSheet(route.division, 'backup'),
    }, el('span', { class: 'list-row__glyph' }, '⤓'), el('span', { class: 'list-row__main' }, el('span', { class: 'list-row__title' }, t('nav.backup')))));
  }
  // Mobile equivalent of the sidebar footer: the release number at the
  // bottom of the «المزيد» sheet, since the phone bar has no room for it.
  content.appendChild(el('p', { class: 'more-menu__version' },
    t('settings.aboutVersion', { version: digits(APP_VERSION) })));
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
  // the nav is replaced above and the header changes height with the route, so re-measure
  // and re-attach the observer to the nodes that are actually in the page now
  syncChromeMetrics();
  observeChrome();
}

/**
 * Seeds the two default accounts on a fresh workspace, and only after a linked device
 * has finished its first pull, so a device never overwrites the server's accounts.
 */
async function seedWorkspaceDefaults(store) {
  const session = getSession();
  const linked = Boolean(session && session.workspaceId);
  try {
    const result = await store.seedDefaults({ linked });
    if (result.created) state.settings = await store.settings();
  } catch (error) {
    console.error('seeding defaults failed', error);
  }
}

function toggleNav() {
  const collapsed = document.body.classList.toggle('nav-collapsed');
  localStorage.setItem('pt-nav-collapsed', collapsed ? '1' : '0');
}

/**
 * The header is sticky and the nav is fixed, so a tall header on a narrow screen (or after the
 * font settles) hides the top of anything scrolled to. Measure both and hand the heights to
 * CSS, which uses them for html's scroll-padding.
 */
function syncChromeMetrics() {
  const root = document.documentElement;
  const header = document.getElementById('app-header');
  const nav = document.getElementById('app-nav');
  if (header) root.style.setProperty('--app-header-height', `${Math.round(header.getBoundingClientRect().height)}px`);
  if (!nav) return;
  const rect = nav.getBoundingClientRect();
  // A side rail (desktop) spans the viewport height; the bottom bar does not.
  const isRail = rect.height > window.innerHeight * 0.4;
  root.style.setProperty('--app-nav-height', isRail ? '0px' : `${Math.round(rect.height)}px`);
}

// Held at module scope on purpose: an observer nothing references can be collected, and
// then the header's growth on a division route would never reach the CSS variable.
let chromeObserver = null;

function observeChrome() {
  if (!window.ResizeObserver) return;
  if (chromeObserver) chromeObserver.disconnect();
  chromeObserver = new ResizeObserver(() => syncChromeMetrics());
  for (const id of ['app-header', 'app-nav']) {
    const node = document.getElementById(id);
    if (node) chromeObserver.observe(node);
  }
}

let resizeTimer = null;
let lastInnerWidth = typeof window !== 'undefined' ? window.innerWidth : 0;
window.addEventListener('resize', () => {
  // Height-only resizes are the phone keyboard opening/closing: rebuilding
  // the nav then tore the bar down under the user's thumb (F-18). Only a
  // width change can cross the phone/tablet/desktop layout breakpoints.
  if (window.innerWidth === lastInnerWidth) return;
  lastInnerWidth = window.innerWidth;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    highlightNav(parseRoute(location.hash));
    syncChromeMetrics();
  }, 150);
});

function pillLabel(status) {
  if (!status) return t('status.local');
  if (!status.linked) return t('status.local');
  if (status.state === 'rejected' || (status.rejectedChanges > 0 && status.state !== 'locked')) {
    return t('status.rejected', { count: digits(status.rejectedChanges || 0) });
  }
  if (status.pendingChanges && status.state !== 'locked') return t('status.pending', { count: digits(status.pendingChanges) });
  return t(`status.${status.state}`);
}

let authNotice = null;
function updateStatusPill(status) {
  const pill = document.getElementById('status-pill');
  if (!pill) return;
  if (state.mode === 'demo') {
    pill.textContent = t('demo.badge');
    pill.dataset.state = 'local';
    pill.onclick = () => openSheet({
      title: t('demo.title'),
      content: el('p', {}, t('demo.explain')),
    });
    return;
  }
  pill.textContent = pillLabel(status);
  pill.dataset.state = status.state;
  pill.dataset.linked = status.linked ? '1' : '0';
  pill.onclick = () => openSyncDetailSheet(status);
  const stopped = ['login-required', 'device-revoked'].includes(status.message) ? status.message : null;
  if (stopped && authNotice !== stopped) {
    authNotice = stopped;
    if (state.router && parseRoute(location.hash).view === 'sync' && !document.querySelector('.sheet, .sync-overlay')) state.router.refresh();
  } else if (['synced', 'pending'].includes(status.state) && status.lastSyncAt) {
    authNotice = null;
  }
}

/** The pill's detail sheet: last sync, pending count, last error, and the two actions. */
function openSyncDetailSheet(status) {
  const content = el('div', { class: 'stack' });
  content.appendChild(el('p', {}, t('status.title')));
  // The app version, readable by EVERY member from the status pill: the
  // settings page that also shows it is owner-only, so a non-owner member
  // had no way at all to confirm which release their device is running —
  // the confirmation the mixed-fleet publish window depends on.
  content.appendChild(el('p', { class: 'muted' }, t('settings.aboutVersion', { version: digits(APP_VERSION) })));
  if (!status.linked) {
    content.appendChild(el('p', { class: 'muted' }, t('status.localOnlyHint')));
    content.appendChild(el('p', { class: 'muted' }, t('status.pendingCount', { count: digits(status.pendingChanges) })));
    content.appendChild(el('button', {
      type: 'button',
      class: 'button button--primary',
      onClick: () => goFromSheet('consolidated', 'sync'),
    }, t('status.openSync')));
    openSheet({ title: t('status.title'), content });
    return;
  }
  content.appendChild(el('p', { class: 'muted' }, t('status.lastSyncAt', { date: status.lastSyncAt ? dateTime(status.lastSyncAt) : t('sync.never') })));
  content.appendChild(el('p', { class: 'muted' }, t('status.pendingCount', { count: digits(status.pendingChanges) })));
  // Every linked member, owner or not, can see and open their rejected
  // changes from here, and the sync screen is open to them too.
  if (status.rejectedChanges > 0) {
    content.appendChild(el('p', { class: 'inline-error' }, t('status.rejectedCount', { count: digits(status.rejectedChanges) })));
    content.appendChild(button({
      label: t('status.openRejected'),
      tone: 'primary',
      onClick: () => goFromSheet('consolidated', 'conflicts', 'rejected'),
    }));
  }
  if (status.message === 'login-required' || status.message === 'device-revoked') {
    content.appendChild(el('p', {}, t(status.message === 'device-revoked' ? 'sync.reconnectRevoked' : 'sync.reconnectHint')));
    if (status.message === 'login-required') {
      // Straight to the sign-in screen: routing a member through any
      // owner-gated screen first was a dead end.
      content.appendChild(button({
        label: t('sync.login'), tone: 'primary',
        onClick: () => { closeSheetSilently(); openLoginOverlay('expired'); },
      }));
    }
    content.appendChild(button({ label: t('status.openSync'), tone: 'ghost',
      onClick: () => goFromSheet('consolidated', 'sync') }));
    openSheet({ title: t('status.title'), content });
    return;
  }
  if (status.message) {
    // A known error code reads in Arabic, never as a raw code.
    const known = t(`sync.errors.${status.message}`);
    content.appendChild(el('p', { class: 'inline-error' },
      known === `sync.errors.${status.message}`
        ? t('status.lastError', { code: String(status.message) })
        : known));
  }
  const actions = el('div', { class: 'row-actions' });
  actions.appendChild(button({
    label: t('sync.now'),
    tone: 'primary',
    onClick: async () => {
      closeSheetSilently();
      await manualSyncNow();
      state.router.refresh();
    },
  }));
  actions.appendChild(button({
    label: t('sync.fullRepull'),
    tone: 'ghost',
    onClick: () => {
      closeSheetSilently();
      confirmSheet({
        title: t('sync.fullRepull'),
        message: t('sync.fullRepullConfirm'),
        confirmLabel: t('sync.fullRepullGo'),
        onConfirm: async () => {
          try {
            const outcome = state.engine ? await state.engine.fullRepull() : null;
            // Success only for a completed pull (3.3.27).
            const notice = pullOutcomeToast(outcome);
            toast(t(notice.key), { tone: notice.tone });
          } catch (error) {
            const code = error && error.code;
            const known = code ? t(`sync.errors.${code}`) : '';
            toast(known && known !== `sync.errors.${code}` ? known : t('sync.errorUnknown'), { tone: 'error' });
          }
          state.router.refresh();
        },
      });
    },
  }));
  actions.appendChild(button({
    label: t('status.openSync'),
    tone: 'ghost',
    onClick: () => {
      closeSheetSilently();
      history.replaceState(null, '', routeFor('consolidated', 'sync'));
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    },
  }));
  content.appendChild(actions);
  openSheet({ title: t('status.title'), content });
}

function openQuickAdd() {
  const route = parseRoute(location.hash);
  // Standing in «المجمع» there is no division to inherit, so the sheet asks instead of
  // quietly filing the invoice in the first division it can see.
  const inConsolidated = route.division === 'consolidated';
  const division = inConsolidated ? (visibleDivisions()[0] || 'chicks') : route.division;
  const divisions = visibleDivisions();
  const options = [
    { view: 'sales', label: t('documents.newSale'), permission: 'createSales', needsDivision: true },
    { view: 'purchases', label: t('documents.newPurchase'), permission: 'createPurchases', needsDivision: true },
    { view: 'returns', label: t('documents.newReturn'), permission: 'createReturns', needsDivision: true },
    { view: 'customers', label: t('parties.newCustomer'), permission: 'manageParties', needsDivision: true },
    { view: 'suppliers', label: t('parties.newSupplier'), permission: 'manageParties', needsDivision: true },
    { view: 'items', label: t('items.new'), permission: 'manageItems', needsDivision: true },
    { view: 'payments', label: t('nav.payments'), permission: 'collect', needsDivision: true },
    // the expense sheet asks shared-or-division itself, so it needs no step here
    { view: 'expenses', label: t('expenses.new'), permission: 'directExpenses', needsDivision: false },
  ];
  const allowed = options.filter((option) => (inConsolidated
    ? canAny(option.permission, divisions)
    : can(option.permission, division)));
  const content = el('div', { class: 'list' });
  const row = (label, onClick) => el('button', {
    type: 'button',
    class: 'list-row',
    onClick,
  }, el('span', { class: 'list-row__main' }, el('span', { class: 'list-row__title' }, label)));
  const renderMenu = () => {
    clear(content);
    for (const option of allowed) {
      content.appendChild(row(option.label, () => {
        if (inConsolidated && option.needsDivision) renderDivision(option);
        else goFromSheet(inConsolidated ? 'consolidated' : division, option.view, 'new');
      }));
    }
  };
  const renderDivision = (option) => {
    clear(content);
    content.appendChild(el('p', { class: 'muted' }, t('common.pickDivisionHint', { item: option.label })));
    for (const id of divisions) {
      content.appendChild(row(t(`divisions.${id}`), () => goFromSheet(id, option.view, 'new')));
    }
    content.appendChild(row(t('common.backToMenu'), renderMenu));
  };
  renderMenu();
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
          const view = result.kind === 'party'
            ? (result.subtitle === 'supplier' ? 'parties' : 'parties')
            : result.kind === 'item' ? 'item' : 'documents';
          goFromSheet(result.division, view, result.id);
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
  // The banner button reloads the page: never over a dirty draft — an open
  // editor sheet or a keyed page draft (settings cards, typed category).
  // The banner stays, so saving first and tapping again still exits (3.3.28).
  if (hasDirtySheet()) {
    toast(t('common.unsavedBlock'), { tone: 'warning' });
    return false;
  }
  localStorage.setItem(MODE_KEY, 'real');
  location.reload();
  return true;
}

export async function enterDemoMode(store, backupDatabase) {
  // Entering reloads too: same dirty-draft refusal as the exit (3.3.28).
  if (hasDirtySheet()) {
    toast(t('common.unsavedBlock'), { tone: 'warning' });
    return false;
  }
  const previous = localStorage.getItem(MODE_KEY) || 'real';
  localStorage.setItem(MODE_KEY, 'demo');
  try {
    const demoDb = await openDatabase({ name: DEMO_DB_NAME });
    const access = createDbAccess(demoDb);
    const demoStore = createAppStore({ db: access, deviceId: 'demo-device', userId: 'demo-owner' });
    await demoStore.ensureMeta();
    const mode = state.mode;
    state.mode = 'demo';
    const ready = await ensureDemoSeed(access, demoStore);
    state.mode = mode;
    if (!ready) {
      localStorage.setItem(MODE_KEY, previous);
      return false;
    }
  } catch (error) {
    console.error('enter demo failed', error);
    localStorage.setItem(MODE_KEY, previous);
    showBanner('demo-seed', t('demo.seedFailed'), { tone: 'error', actionLabel: t('demo.retry'), onAction: () => location.reload() });
    return false;
  }
  location.reload();
  return true;
}

export function getAppState() {
  return state;
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol === 'file:') return;
  // updateViaCache 'none': the update check itself must never be answered
  // from the HTTP cache, or a fresh release stays invisible behind it.
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then((registration) => {
    let notifiedWorker = null;
    const notify = (worker) => {
      if (!worker || worker === notifiedWorker) return;
      notifiedWorker = worker;
      showBanner('update', t('sw.newVersion'), {
        tone: 'info',
        actionLabel: t('sw.reload'),
        onAction: () => {
          // «تحديث الآن» reloads the page: never over a dirty draft — an
          // open editor sheet or a keyed page draft (settings cards, typed
          // category). The banner stays and the waiting worker is not even
          // activated, so saving first and tapping again still updates
          // (3.3.28).
          if (hasDirtySheet()) {
            toast(t('common.unsavedBlock'), { tone: 'warning' });
            return;
          }
          // reload only once the new worker actually controls the page: reloading
          // immediately races the activation and lands back on the old cache, so the
          // app looked unchanged after an update the user had just accepted
          let reloaded = false;
          const reloadOnce = () => {
            if (reloaded) return;
            // A draft started after the tap is still a draft: the new
            // worker may already control the page, but the reload waits
            // for the next tap on the banner, after saving.
            if (hasDirtySheet()) {
              toast(t('common.unsavedBlock'), { tone: 'warning' });
              return;
            }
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
    // Discover a new release without the close-and-reopen-twice dance
    // (3.3.27): check on open, whenever the app comes back to the front,
    // and every half hour while it stays open. update() only fetches and
    // installs the new worker whole beside the old cache; the banner above
    // still decides when it takes over, and the old cache is deleted only
    // on activation, after the new one is complete (sw.js). Offline, the
    // check simply fails and the next trigger tries again.
    let lastUpdateCheck = 0;
    const checkForUpdate = () => {
      if (document.hidden) return;
      const now = Date.now();
      if (now - lastUpdateCheck < 60 * 1000) return;
      lastUpdateCheck = now;
      if (registration.waiting) notify(registration.waiting);
      registration.update().catch(() => {});
    };
    checkForUpdate();
    window.addEventListener('focus', checkForUpdate);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) checkForUpdate();
    });
    setInterval(checkForUpdate, 30 * 60 * 1000);
  }).catch((error) => console.error('service worker registration failed', error));
}

document.addEventListener('keydown', (event) => {
  // Behind the lock/login overlay the shortcuts must not open search or a
  // new invoice over (or under) the lock screen (F-23).
  const overlayOpen = typeof document !== 'undefined' && document.querySelector('.sync-overlay');
  if (!overlayOpen && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    openGlobalSearch();
  }
  if (event.key === 'Escape' && sheetDepth() > 0) {
    event.preventDefault();
    closeTopSheet();
  }
  if (!overlayOpen && event.key.toLowerCase() === 'n' && !event.ctrlKey && !event.metaKey && !/input|textarea|select/i.test(document.activeElement?.tagName || '') && sheetDepth() === 0) {
    const route = parseRoute(location.hash);
    if (can('createSales', route.division === 'consolidated' ? visibleDivisions()[0] : route.division)) {
      event.preventDefault();
      openQuickAdd();
    }
  }
});

// online/offline are handled by the sync engine, which knows whether a server is linked

// A save in another tab of this same device: drop the cached dataset so
// lists re-read, and warn visibly — an editor open here on the same record
// is stale now, and its save will be refused by the rev check rather than
// overwriting the other tab's edit silently.
if (typeof window !== 'undefined' && typeof window.BroadcastChannel === 'function') {
  try {
    const savedChannel = new window.BroadcastChannel('nomo:record-saved');
    savedChannel.addEventListener('message', (event) => {
      if (!event.data || event.data.kind !== 'saved') return;
      if (event.data.senderId && event.data.senderId === TAB_ID) return; // our own save, not another tab's
      if (state.store) state.store.invalidate();
      if (event.data.store && event.data.id) {
        toast(t('sync.savedInOtherTab'), { tone: 'warning', duration: 6000 });
      }
      if (state.engine) state.engine.publish();
    });
  } catch { /* the rev check still protects the save itself */ }
}

document.addEventListener('pt:saved', () => {
  requestPersistenceOnce();
  if (state.engine) {
    state.engine.publish();
    return;
  }
  state.store.pendingChangeCount().then((count) => state.statusStore.set(localStatus(count)));
});

if (typeof window !== 'undefined') {
  window.addEventListener('DOMContentLoaded', () => {
    boot().catch((error) => {
      console.error(error);
      // Boot failed for real: let the guard offer its retry/refresh box.
      window.__nomoBooting = false;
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
