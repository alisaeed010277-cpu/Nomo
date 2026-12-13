// Clock offset against the server.
//
// Every server response carries serverTime. The newest one gives the offset between
// this device's clock and the server's, and every record stamped after that uses the
// corrected time, so a phone whose clock is hours off still wins or loses conflicts in
// the order things actually happened.

let offsetMs = 0;

export function setServerTime(iso) {
  const parsed = Date.parse(iso || '');
  if (!Number.isFinite(parsed)) return offsetMs;
  offsetMs = parsed - Date.now();
  return offsetMs;
}

export function clockOffsetMs() {
  return offsetMs;
}

export function resetClock() {
  offsetMs = 0;
}

/** The timestamp to write into a record: local time corrected by the server offset. */
export function syncedNow() {
  return new Date(Date.now() + offsetMs).toISOString();
}
