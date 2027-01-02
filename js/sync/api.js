// Sync client: the HTTP layer towards the Cloudflare Worker.
// Every call is one fetch with a sync-sized timeout (never the 4 second navigation
// timeout) and returns the parsed body. Failures throw SyncHttpError, which carries the
// HTTP status and the server's error code so the engine can tell "offline" from
// "revoked" from "wrong workspace".

import { apiBase, PROTOCOL_VERSION } from '../config/backend.js';
import { setServerTime } from './clock.js';

export const ENDPOINTS = {
  health: '/health',
  setup: '/setup',
  login: '/auth/login',
  me: '/me',
  changePin: '/auth/change-pin',
  pairIssue: '/auth/pair/issue',
  pairRedeem: '/auth/pair/redeem',
  renewEnroll: '/auth/renew/enroll',
  signOutAll: '/admin/sign-out-all',
  renew: '/auth/renew',
  pull: '/sync/pull',
  push: '/sync/push',
  devices: '/admin/devices',
  users: '/admin/users',
  conflicts: '/admin/conflicts',
  export: '/admin/export',
};

export const SYNC_TIMEOUT_MS = 20000;
export const PING_TIMEOUT_MS = 8000;

export class SyncHttpError extends Error {
  constructor(status, code, payload) {
    super(code || `http-${status}`);
    this.name = 'SyncHttpError';
    this.status = status;
    this.code = code || `http-${status}`;
    this.payload = payload || null;
  }

  get retryAfterMs() {
    const seconds = this.payload && this.payload.retryAfterSeconds;
    return Number.isFinite(seconds) ? seconds * 1000 : 0;
  }

  get isNetwork() {
    return this.status === 0;
  }
}

// How many requests this app has made since it started, and to which endpoint. The sync
// sheet shows it so the owner can see what four devices cost him against Cloudflare's limit.
const requestStats = { count: 0, byPath: Object.create(null), lastAt: null };

export function requestStatsSnapshot() {
  return { count: requestStats.count, byPath: { ...requestStats.byPath }, lastAt: requestStats.lastAt };
}

export function resetRequestStats() {
  requestStats.count = 0;
  requestStats.byPath = Object.create(null);
  requestStats.lastAt = null;
}

export function configuredBase() {
  return apiBase();
}

async function request(path, { method = 'GET', body, token, timeoutMs = SYNC_TIMEOUT_MS, base = apiBase(), redirect = 'follow' } = {}) {
  if (!base) throw new SyncHttpError(0, 'no-server');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    const response = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
      mode: 'cors',
      cache: 'no-store',
      credentials: 'omit',
      redirect,
    });
    requestStats.count += 1;
    requestStats.byPath[path] = (requestStats.byPath[path] || 0) + 1;
    requestStats.lastAt = new Date().toISOString();
    const text = await response.text();
    let payload = null;
    let parsed = false;
    if (text) {
      try {
        payload = JSON.parse(text);
        parsed = Boolean(payload) && typeof payload === 'object' && !Array.isArray(payload);
      } catch {
        payload = null;
      }
    }
    const header = (name) => {
      try {
        return response.headers && typeof response.headers.get === 'function'
          ? response.headers.get(name) : null;
      } catch { return null; }
    };
    if (!response.ok) {
      // A JSON error body still carries the server's clock; an HTML error
      // page from a portal/proxy does not get to move it.
      if (parsed) setServerTime(payload.serverTime || header('date'));
      throw new SyncHttpError(response.status, (parsed && payload.error) || `http-${response.status}`, parsed ? payload : null);
    }
    // A 200 that is not a JSON object is a captive portal / proxy page, not
    // an empty success: treating it as {} once marked a fresh device synced,
    // seeded duplicate treasuries and re-flagged records not-on-server. It
    // is a network-class failure (status 0), so callers retry, never settle.
    const contentType = header('content-type');
    if (!parsed || (contentType && !/application\/json/i.test(contentType))) {
      throw new SyncHttpError(0, 'invalid-response');
    }
    // The server's own stamp when it rides along, else the Date header —
    // login/renew must correct the clock before token expiry is judged.
    setServerTime(payload.serverTime || header('date'));
    return payload;
  } catch (error) {
    if (error instanceof SyncHttpError) throw error;
    if (error && error.name === 'AbortError') throw new SyncHttpError(0, 'timeout');
    throw new SyncHttpError(0, 'network');
  } finally {
    clearTimeout(timer);
  }
}

export async function health() {
  return request(ENDPOINTS.health, { timeoutMs: PING_TIMEOUT_MS });
}

export async function setup(payload) {
  return request(ENDPOINTS.setup, { method: 'POST', body: payload });
}

export async function login(payload) {
  return request(ENDPOINTS.login, { method: 'POST', body: payload });
}

export async function me(token) {
  return request(ENDPOINTS.me, { token, timeoutMs: PING_TIMEOUT_MS });
}

export async function issuePair(token, base) {
  return request(ENDPOINTS.pairIssue, { method: 'POST', token, base, redirect: 'error' });
}

export async function redeemPair(code, base) {
  return request(ENDPOINTS.pairRedeem, { method: 'POST', body: { code }, base, redirect: 'error' });
}

export async function enrollRenewal(secret, token, base) {
  return request(ENDPOINTS.renewEnroll, { method: 'POST', body: { secret }, token, base, redirect: 'error' });
}

export async function renewSession(deviceId, secret, base) {
  return request(ENDPOINTS.renew, { method: 'POST', body: { deviceId, secret }, base, redirect: 'error' });
}

export async function signOutAll(token) {
  return request(ENDPOINTS.signOutAll, { method: 'POST', token });
}

export async function changePin(payload, token) {
  return request(ENDPOINTS.changePin, { method: 'POST', body: payload, token });
}

export async function pull(payload, token) {
  const response = await request(ENDPOINTS.pull, { method: 'POST', body: { protocolVersion: PROTOCOL_VERSION, ...payload }, token });
  // Shape-check the page before the engine touches the cursor: a JSON body
  // without a changes array / numeric cursor is not a pull result, whatever
  // answered it.
  if (!Array.isArray(response.changes)
    || typeof response.nextSeq !== 'number' || !Number.isFinite(response.nextSeq)
    || response.nextSeq < 0) {
    throw new SyncHttpError(0, 'invalid-response');
  }
  return response;
}

export async function push(payload, token) {
  return request(ENDPOINTS.push, { method: 'POST', body: { protocolVersion: PROTOCOL_VERSION, ...payload }, token });
}

export async function listDevices(token) {
  return request(ENDPOINTS.devices, { token });
}

export async function revokeDevice(deviceId, token) {
  return request(`${ENDPOINTS.devices}/${encodeURIComponent(deviceId)}/revoke`, { method: 'POST', token });
}

export async function unrevokeDevice(deviceId, token) {
  return request(`${ENDPOINTS.devices}/${encodeURIComponent(deviceId)}/unrevoke`, { method: 'POST', token });
}

export async function renameDevice(deviceId, label, token) {
  return request(`${ENDPOINTS.devices}/${encodeURIComponent(deviceId)}`, { method: 'PATCH', body: { label }, token });
}

export async function listUsers(token) {
  return request(ENDPOINTS.users, { token });
}

export async function createUser(payload, token) {
  return request(ENDPOINTS.users, { method: 'POST', body: payload, token });
}

export async function updateUser(userId, payload, token) {
  return request(`${ENDPOINTS.users}/${encodeURIComponent(userId)}`, { method: 'PATCH', body: payload, token });
}

export async function listConflicts(token) {
  return request(ENDPOINTS.conflicts, { token });
}

export async function dismissConflict(conflictId, token) {
  return request(`${ENDPOINTS.conflicts}/${encodeURIComponent(conflictId)}/dismiss`, { method: 'POST', token });
}

/** «إغلاق الكل»: dismisses exactly the conflicts the caller names, in one request. */
export async function dismissConflicts(conflictIds, token) {
  return request(`${ENDPOINTS.conflicts}/dismiss`, { method: 'POST', body: { ids: conflictIds }, token });
}

/**
 * The server export, assembled page by page: one bounded request per page
 * keeps every request inside the Worker's free-tier CPU budget however big
 * the book grows, and the assembled payload is the same
 * nomo-server-export shape the backup importer already accepts. An older
 * Worker that ignores the paging parameters answers with the whole export
 * at once — that shape is returned as-is.
 */
export async function exportAll(token) {
  const records = [];
  const counts = {};
  let cursor = '';
  let workspaceId = null;
  for (let page = 0; page < 1000; page += 1) {
    const query = `?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const payload = await request(`${ENDPOINTS.export}${query}`, { token });
    if (payload.format === 'nomo-server-export') return payload;
    workspaceId = payload.workspaceId || workspaceId;
    for (const record of payload.records || []) {
      records.push(record);
      counts[record.store] = (counts[record.store] || 0) + 1;
    }
    if (!payload.hasMore) break;
    if (!payload.nextCursor || payload.nextCursor === cursor) {
      throw new SyncHttpError(0, 'invalid-response');
    }
    cursor = payload.nextCursor;
  }
  return {
    format: 'nomo-server-export',
    formatVersion: 1,
    workspaceId,
    createdAt: new Date().toISOString(),
    records,
    counts,
    serverTime: new Date().toISOString(),
  };
}
