// Permission hooks. M1: single owner, everything allowed.
// Every view calls can(action, division); M3 plugs real per-user flags in here
// and the SERVER becomes the enforcement boundary.
export const DIVISION_FLAGS = [
  'view', 'manageParties', 'manageItems', 'createSales', 'createPurchases',
  'createReturns', 'collect', 'pay', 'directExpenses', 'editPosted',
  'deleteDocs', 'viewCostProfit', 'viewReports',
];
export const GLOBAL_FLAGS = [
  'viewConsolidated', 'viewShared', 'manageShared', 'viewTreasury',
  'transfers', 'manageUsers', 'manageSettings', 'exportData',
];
let currentUser = { id: 'owner', role: 'owner', permissions: null }; // null = all (owner)
export function setCurrentUser(user) { currentUser = user; }
export function getCurrentUser() { return currentUser; }
export function can(action, division) {
  if (!currentUser) return false;
  if (currentUser.role === 'owner' || currentUser.permissions == null) return true;
  const p = currentUser.permissions;
  if (division && p.divisions && p.divisions[division]) return !!p.divisions[division][action];
  if (p.global && action in p.global) return !!p.global[action];
  return false;
}
export function visibleDivisions() {
  return ['chicks', 'feed', 'meds'].filter((d) => can('view', d));
}
