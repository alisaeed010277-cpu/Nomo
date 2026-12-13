// Sync outbox: reads and drains the local change queue.
// Rows are already written by store.js inside the same IndexedDB transaction as every
// business write, so no change can be lost. Sending them is MILESTONE 2.

export const OUTBOX_STORE = 'outbox';

export class OutboxNotAvailableError extends Error {
  constructor(what) {
    super(`${what} is delivered in milestone 2`);
    this.name = 'OutboxNotAvailableError';
  }
}

/** Local count of changes waiting to be pushed (available in M1 for the status pill). */
export async function pendingCount(db) {
  return db.count(OUTBOX_STORE);
}

export async function listPending() {
  throw new OutboxNotAvailableError('outbox listing');
}

export async function markSent() {
  throw new OutboxNotAvailableError('outbox flush');
}

export async function markRejected() {
  throw new OutboxNotAvailableError('rejected changes list');
}
