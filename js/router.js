// Hash router. The selected division is part of the route: #/chicks/sales

import { DIVISION_IDS } from './config/divisions.js';
import { can } from './auth/permissions.js';
import { el, clear, skeletonList, emptyState } from './ui/components.js';
import { hasDirtySheet, closeAllSheets } from './ui/sheet.js';
import { toast } from './ui/toast.js';
import { t } from './i18n/ar.js';

import * as dashboardView from './ui/views/dashboard.js';
import * as partiesView from './ui/views/parties.js';
import * as itemsView from './ui/views/items.js';
import * as documentsView from './ui/views/documents.js';
import * as paymentsView from './ui/views/payments.js';
import * as accountsView from './ui/views/accounts.js';
import * as expensesView from './ui/views/expenses.js';
import * as reportsView from './ui/views/reports.js';
import * as settingsView from './ui/views/settings.js';
import * as backupView from './ui/views/backup-view.js';
import * as usersView from './ui/views/users.js';
import * as conflictsView from './ui/views/conflicts.js';
import * as integrityView from './ui/views/integrity.js';
import * as launcherView from './ui/views/launcher.js';
import * as syncView from './ui/views/sync.js';
import * as devicesView from './ui/views/devices.js';
import * as chequesView from './ui/views/cheques.js';

export const VALID_DIVISIONS = ['consolidated', ...DIVISION_IDS];

// Screens a linked non-owner member may not open even by typing the hash
// directly: hiding the menu entry is not a guard. Settings edits the owner's
// public/private rows; backup exports and imports the whole book.
// The sync screen itself is NOT in this map: a member whose session died or
// whose device was revoked must reach sign-in, their rejected changes and
// the revoked-device exits — gating it left them at a dead «no access»
// screen. Owner-only actions inside it (devices, server export, pairing)
// are gated in the view, and the server enforces them regardless.
export const ROUTE_PERMISSIONS = {
  settings: 'manageSettings',
  backup: 'exportData',
  users: 'manageUsers',
  devices: 'manageUsers',
  integrity: 'manageSettings',
};

const ROUTES = {
  home: (ctx) => launcherView.render(ctx),
  dashboard: (ctx) => dashboardView.render(ctx),
  sales: (ctx) => documentsView.renderList(ctx, { types: ['sale'], listKey: 'sales' }),
  purchases: (ctx) => documentsView.renderList(ctx, { types: ['purchase'], listKey: 'purchases' }),
  returns: (ctx) => documentsView.renderList(ctx, { types: ['saleReturn', 'purchaseReturn'], listKey: 'returns' }),
  compensations: (ctx) => documentsView.renderList(ctx, { types: ['compensation', 'purchaseCredit'], listKey: 'compensations' }),
  documents: (ctx) => documentsView.renderDetail(ctx),
  customers: (ctx) => partiesView.renderList(ctx, { role: 'customer' }),
  suppliers: (ctx) => partiesView.renderList(ctx, { role: 'supplier' }),
  parties: (ctx) => partiesView.renderDetail(ctx),
  items: (ctx) => itemsView.renderList(ctx),
  item: (ctx) => itemsView.renderDetail(ctx),
  payments: (ctx) => paymentsView.render(ctx),
  accounts: (ctx) => accountsView.render(ctx),
  cheques: (ctx) => chequesView.render(ctx),
  expenses: (ctx) => expensesView.render(ctx),
  reports: (ctx) => reportsView.render(ctx),
  settings: (ctx) => settingsView.render(ctx),
  backup: (ctx) => backupView.render(ctx),
  users: (ctx) => usersView.render(ctx),
  conflicts: (ctx) => conflictsView.render(ctx),
  integrity: (ctx) => integrityView.render(ctx),
  sync: (ctx) => syncView.render(ctx),
  devices: (ctx) => devicesView.render(ctx),
};

export function parseRoute(hash) {
  const clean = String(hash || '').replace(/^#\/?/, '');
  const parts = clean.split('/').filter(Boolean);
  // an empty hash is the launcher
  if (parts.length === 0) return { division: 'launcher', view: 'home', id: null, hash: '#/' };
  let division = parts[0];
  let view = parts[1] || 'dashboard';
  let id = parts[2] || null;
  if (division === 'launcher') return { division: 'launcher', view: 'home', id: null, hash: '#/' };
  if (!VALID_DIVISIONS.includes(division)) {
    if (ROUTES[division]) {
      id = view && view !== 'dashboard' ? view : null;
      view = division;
    }
    division = 'consolidated';
  }
  if (!ROUTES[view]) view = 'dashboard';
  return { division, view, id, hash: `#/${division}/${view}${id ? `/${id}` : ''}` };
}

export function routeFor(division, view, id) {
  if (division === 'launcher') return '#/';
  return `#/${division}/${view}${id ? `/${id}` : ''}`;
}

export function navigate(division, view, id) {
  const next = routeFor(division, view, id);
  if (location.hash === next) {
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    return;
  }
  location.hash = next;
}

export function createRouter({ container, baseContext, onRouteChange }) {
  let token = 0;
  let lastHash = location.hash;

  async function renderRoute() {
    const route = parseRoute(location.hash);
    const current = ++token;
    // A sheet belongs to the screen it was opened on. When the route really changes,
    // close it — unless it holds unsaved work, in which case the route change is held
    // back and the user is told why, so a draft is never lost silently.
    if (location.hash !== lastHash) {
      if (hasDirtySheet()) {
        // One rule: a clean sheet closes and the route proceeds; a dirty one keeps its
        // draft and the navigation is refused, so the screen and the sheet never disagree.
        const previous = lastHash;
        history.replaceState(null, '', previous || '#/');
        toast(t('common.unsavedBlock'), { tone: 'warning' });
        return;
      }
      closeAllSheets();
      lastHash = location.hash;
    }
    if (onRouteChange) onRouteChange(route);
    clear(container);
    container.appendChild(skeletonList(3));
    const allowedDivision = route.division === 'launcher'
      ? true
      : route.division === 'consolidated'
        ? can('viewConsolidated')
        : can('view', route.division);
    const routePermission = ROUTE_PERMISSIONS[route.view];
    if (!allowedDivision || (routePermission && !can(routePermission))) {
      clear(container);
      container.appendChild(emptyState({
        title: t('errors.noAccessTitle'),
        hint: t('errors.noAccessHint'),
        actionLabel: t('nav.home'),
        onAction: () => navigate('launcher', 'home'),
      }));
      return;
    }
    const renderer = ROUTES[route.view];
    // Each render draws into its own stage. A view that finishes after a newer
    // route has started therefore drops its whole stage instead of appending a
    // second screen under the new one (the launcher + settings stacking bug).
    const stage = el('div', { class: 'view-stage' });
    const ctx = {
      ...baseContext,
      route,
      container: stage,
      navigate: (view, id) => navigate(route.division, view, id),
      rerender: () => renderRoute(),
      isStale: () => current !== token,
    };
    try {
      clear(container);
      container.appendChild(stage);
      await renderer(ctx);
      if (current !== token) stage.remove();
    } catch (error) {
      if (current !== token) {
        stage.remove();
        return;
      }
      clear(container);
      container.appendChild(emptyState({
        title: t('errors.viewFailed'),
        hint: t('errors.viewFailedHint'),
        actionLabel: t('nav.home'),
        onAction: () => navigate('launcher', 'home'),
      }));
      console.error(error);
    }
  }

  return {
    start() {
      // a fresh open with no hash lands on the launcher, and keeps a hash so that
      // Back from a division returns here instead of leaving the app
      if (!location.hash) location.replace('#/');
      window.addEventListener('hashchange', renderRoute);
      return renderRoute();
    },
    refresh: renderRoute,
  };
}
