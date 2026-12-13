// Sync status: the header pill states and the detail sheet.
// MILESTONE 2 drives these states from the engine. In M1 the app reports itself as local.

export const SYNC_STATES = ['local', 'synced', 'syncing', 'pending', 'offline', 'error', 'locked'];

export const SYNC_STATE_LABELS = {
  local: 'status.local',
  synced: 'status.synced',
  syncing: 'status.syncing',
  pending: 'status.pending',
  offline: 'status.offline',
  error: 'status.error',
  locked: 'status.locked',
};

export function localStatus(pendingChanges) {
  return {
    state: pendingChanges > 0 ? 'pending' : 'local',
    pendingChanges: pendingChanges || 0,
    lastSyncAt: null,
    message: null,
  };
}

export function createStatusStore() {
  let status = localStatus(0);
  const listeners = new Set();
  return {
    get: () => status,
    set(next) {
      status = { ...status, ...next };
      for (const listener of listeners) listener(status);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
