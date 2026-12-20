// Permission hooks.
// M1 ships a single-owner device, so every action is allowed. Milestone 3 replaces the
// body of can() with the current user's permission set and the server enforces the same
// matrix. Views already call can(action, division) everywhere, so nothing is rewritten then.

import { DIVISION_IDS } from '../config/divisions.js';

export const DIVISION_FLAGS = [
  'view',
  'manageParties',
  'manageItems',
  'createSales',
  'createPurchases',
  'createReturns',
  'collect',
  'pay',
  'directExpenses',
  'editPosted',
  'deleteDocs',
  'viewCostProfit',
  'viewReports',
];

export const GLOBAL_FLAGS = [
  'viewConsolidated',
  'viewShared',
  'manageShared',
  'viewTreasury',
  'transfers',
  'manageUsers',
  'manageSettings',
  'exportData',
];

export const ROLES = ['owner', 'manager', 'accountant', 'salesClerk', 'viewer'];

/** Role presets: a role is just a named set of flags over explicit flags. */
export const ROLE_PRESETS = {
  owner: { all: true },
  manager: {
    divisions: DIVISION_FLAGS.slice(),
    global: ['viewConsolidated', 'viewShared', 'manageShared', 'viewTreasury', 'transfers', 'viewReports'],
  },
  accountant: {
    divisions: DIVISION_FLAGS.filter((flag) => flag !== 'deleteDocs'),
    global: ['viewConsolidated', 'viewShared', 'viewTreasury', 'transfers', 'exportData'],
  },
  salesClerk: {
    divisions: ['view', 'createSales', 'createReturns', 'collect'],
    global: [],
  },
  viewer: {
    divisions: ['view', 'viewReports'],
    global: [],
  },
};

/** M1: the only user is the owner. M3 swaps this for the synced permission set. */
const M1_SESSION_PERMISSIONS = { role: 'owner', all: true, divisions: {}, global: {} };

let current = M1_SESSION_PERMISSIONS;

export function setPermissions(next) {
  current = next || M1_SESSION_PERMISSIONS;
}

export function getPermissions() {
  return current;
}

export function can(action, division) {
  if (!current) return false;
  if (current.all) return true;
  if (GLOBAL_FLAGS.includes(action)) return Boolean(current.global && current.global[action]);
  if (!DIVISION_IDS.includes(division)) return false;
  const set = current.divisions && current.divisions[division];
  return Boolean(set && set[action]);
}

export function canAny(action, divisions) {
  return (divisions || DIVISION_IDS).some((division) => can(action, division));
}

export function visibleDivisions() {
  return DIVISION_IDS.filter((division) => can('view', division));
}

export function canSeeCostProfit(division) {
  return can('viewCostProfit', division);
}

export function canSeeShared() {
  return can('viewShared') || can('manageShared');
}

export function canSeeConsolidated() {
  return can('viewConsolidated');
}

/**
 * The real model: every linked user has full working access; only the owner
 * administers users, settings and data export (the server enforces the same).
 * An unlinked device is its owner's, so it keeps full access.
 */
export function permissionsForSession(session) {
  if (!session || !session.workspaceId || !session.role || session.role === 'owner') {
    return M1_SESSION_PERMISSIONS;
  }
  const divisions = {};
  for (const id of DIVISION_IDS) {
    divisions[id] = Object.fromEntries(DIVISION_FLAGS.map((flag) => [flag, true]));
  }
  return {
    role: session.role,
    all: false,
    divisions,
    global: {
      viewConsolidated: true, viewShared: true, manageShared: true,
      viewTreasury: true, transfers: true,
      manageUsers: false, manageSettings: false, exportData: false,
    },
  };
}
