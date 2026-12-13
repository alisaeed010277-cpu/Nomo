// Sync client: HTTP layer towards the Cloudflare Worker.
// Delivered in MILESTONE 2. The exported names are the interface the sync engine uses,
// so nothing outside this folder changes when it is filled in.

import { apiBase } from '../config/backend.js';

export const ENDPOINTS = {
  health: '/health',
  setup: '/setup',
  login: '/auth/login',
  me: '/me',
  pull: '/sync/pull',
  push: '/sync/push',
};

export class SyncNotAvailableError extends Error {
  constructor(what) {
    super(`${what} is delivered in milestone 2`);
    this.name = 'SyncNotAvailableError';
    this.code = 'sync.milestone2';
  }
}

export function configuredBase() {
  return apiBase();
}

export async function health() {
  throw new SyncNotAvailableError('GET /health');
}

export async function login() {
  throw new SyncNotAvailableError('POST /auth/login');
}

export async function me() {
  throw new SyncNotAvailableError('GET /me');
}

export async function pull() {
  throw new SyncNotAvailableError('POST /sync/pull');
}

export async function push() {
  throw new SyncNotAvailableError('POST /sync/push');
}
