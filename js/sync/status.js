// Sync status: the pill states and the detail sheet.
//
// The engine drives these states; main.js renders the pill and opens the sheet.
// local      no server linked: the app is fully local (M1 behaviour)
// synced     everything is on the server
// syncing    a push/pull is running now
// pending    N changes are waiting in the outbox
// rejected   N changes were refused by the server and need the member's eye
// offline    the device has no connection
// locked     the token expired or the device was revoked: sign in to sync again
// error      the last attempt failed (the reason is shown in the sheet)
// protocol   the server needs a newer app version: sync paused, local work continues

import { t } from '../i18n/ar.js';

export const SYNC_STATES = ['local', 'synced', 'syncing', 'pending', 'rejected', 'offline', 'error', 'locked', 'protocol'];

export const SYNC_STATE_LABELS = {
  local: 'status.local',
  synced: 'status.synced',
  syncing: 'status.syncing',
  pending: 'status.pending',
  rejected: 'status.rejected',
  offline: 'status.offline',
  error: 'status.error',
  locked: 'status.locked',
  protocol: 'status.protocol',
};

/**
 * The toast a pull outcome may honestly show. A pull that reached the end of
 * the server log but left a conversion-locked change unapplied is NOT a
 * success («تم سحب البيانات» would lie while the rejected row stands), and
 * neither is a pull that stopped before the end. Callers (retry / ignore /
 * dismiss-all / full re-pull) must branch on this instead of toasting
 * success unconditionally. `outcome` is the object pullAll / fullRepull /
 * initialPull return, or syncNow's `pulled`.
 */
export function pullOutcomeToast(outcome) {
  // No outcome means no pull ran (no engine, nothing discarded): claiming
  // «تم سحب البيانات» then would be a false success.
  if (!outcome) {
    return { key: 'conflicts.errorHint', tone: 'warning', blockedSeq: null };
  }
  if (outcome.blockedSeq !== null && outcome.blockedSeq !== undefined) {
    const reason = outcome.blockedReason
      || (Array.isArray(outcome.blocked) && outcome.blocked[0] && outcome.blocked[0].reason)
      || 'conversion-locked-pull';
    return { key: `conflicts.reasons.${reason}`, tone: 'warning', blockedSeq: outcome.blockedSeq };
  }
  // A discarded record the complete scan proved absent from the server was
  // re-flagged `not-on-server`, and a discard whose verification scan did
  // not complete is still unproven: neither may toast success.
  if (outcome && ((outcome.divergedCount || 0) > 0 || (outcome.unverifiedDiscardCount || 0) > 0)) {
    return { key: 'conflicts.errorHint', tone: 'warning', blockedSeq: null };
  }
  if (outcome && outcome.complete === false) {
    return { key: 'conflicts.errorHint', tone: 'warning', blockedSeq: null };
  }
  return { key: 'sync.pullDone', tone: 'success', blockedSeq: null };
}

export function localStatus(pendingChanges) {
  return {
    state: pendingChanges > 0 ? 'pending' : 'local',
    linked: false,
    pendingChanges: pendingChanges || 0,
    rejectedChanges: 0,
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

/**
 * The Arabic words for a rejected row's reason. A party-division refusal
 * shows the prohibition itself — including rows an older server rejected
 * as the generic `immutable-field:division` — never a raw field note.
 */
export function rejectedReasonText(row) {
  const reason = String((row && row.reason) || '');
  if (row && row.store === 'parties' && reason === 'immutable-field:division') {
    return t('conflicts.reasons.party-division-has-movements');
  }
  const key = `conflicts.reasons.${reason.split(':')[0]}`;
  const text = t(key);
  return text === key ? reason : text;
}
