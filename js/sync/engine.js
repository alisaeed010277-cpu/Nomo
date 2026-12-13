// Sync engine: push debounce, pull cadence, conflict resolution, wipe protection.
// MILESTONE 2 fills this in. M1 exports the interface only.

export class SyncEngineNotAvailableError extends Error {
  constructor(what) {
    super(`${what} is delivered in milestone 2`);
    this.name = 'SyncEngineNotAvailableError';
  }
}

export const SYNC_TIMINGS = {
  pushDebounceMs: 3000,
  pullIntervalMs: 120000,
  pullLimit: 500,
  pushBatchLimit: 200,
  requestTimeoutMs: 4000,
};

export function createSyncEngine() {
  throw new SyncEngineNotAvailableError('sync engine');
}

export async function syncNow() {
  throw new SyncEngineNotAvailableError('manual sync');
}

export async function initialPull() {
  throw new SyncEngineNotAvailableError('initial pull');
}

export function guardAgainstEmptyPush() {
  // M1 has no server, so there is nothing to protect yet. M2 implements:
  // if meta.hasSyncedBefore and the local source stores are empty, re-pull instead of pushing.
  return { safe: true, reason: 'milestone-1-local-only' };
}
