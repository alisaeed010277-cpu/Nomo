// Clock offset against the server.
//
// Every server response carries serverTime (and a Date header). The newest one
// gives the offset between this device's clock and the server's, and every
// record stamped after that uses the corrected time, so a phone whose clock
// is hours off still wins or loses conflicts in the order things actually
// happened. Token expiry is judged by the same corrected clock: a phone set
// a day ahead must not see a fresh 24h token as already expired. The offset
// is persisted in meta (CLOCK_OFFSET_META_KEY) by the session/renewal writes
// and restored on load, so an offline reload keeps the correction.

export const CLOCK_OFFSET_META_KEY = 'clockOffsetMs';

let offsetMs = 0;

export function setServerTime(value) {
  const parsed = typeof value === 'number' ? value : Date.parse(value || '');
  if (!Number.isFinite(parsed)) return offsetMs;
  offsetMs = parsed - Date.now();
  return offsetMs;
}

/** Restores a persisted offset (meta) after a reload, before any response. */
export function restoreClockOffset(value) {
  const parsed = Number(value);
  if (Number.isFinite(parsed)) offsetMs = parsed;
  return offsetMs;
}

export function clockOffsetMs() {
  return offsetMs;
}

export function resetClock() {
  offsetMs = 0;
}

/** Server-corrected epoch milliseconds — the clock token expiry answers to. */
export function serverNow() {
  return Date.now() + offsetMs;
}

/** The timestamp to write into a record: local time corrected by the server offset. */
export function syncedNow() {
  return new Date(serverNow()).toISOString();
}
