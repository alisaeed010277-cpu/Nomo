// Sync status: the pill states and the detail sheet.
//
// The engine drives these states; main.js renders the pill and opens the sheet.
// local      no server linked: the app is fully local (M1 behaviour)
// synced     everything is on the server
// syncing    a push/pull is running now
// pending    N changes are waiting in the outbox
// offline    the device has no connection
// locked     the token expired or the device was revoked: sign in to sync again
// error      the last attempt failed (the reason is shown in the sheet)
// protocol   the server needs a newer app version: sync paused, local work continues

export const SYNC_STATES = ['local', 'synced', 'syncing', 'pending', 'offline', 'error', 'locked', 'protocol'];

export const SYNC_STATE_LABELS = {
  local: 'status.local',
  synced: 'status.synced',
  syncing: 'status.syncing',
  pending: 'status.pending',
  offline: 'status.offline',
  error: 'status.error',
  locked: 'status.locked',
  protocol: 'status.protocol',
};

export function localStatus(pendingChanges) {
  return {
    state: pendingChanges > 0 ? 'pending' : 'local',
    linked: false,
    pendingChanges: pendingChanges || 0,
    lastSyncAt: null,
    message: null,
    blocked: null,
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
