// Backend API base URL. Milestone 2 fills this in; in M1 the app never calls it.
// Set to the deployed Worker origin plus path, e.g. 'https://pt-api.example.workers.dev'.
// Leave empty to keep the app fully local.
export const API_BASE = '';

export function apiBase() {
  return String(API_BASE || '').replace(/\/+$/, '');
}

export function isBackendConfigured() {
  return apiBase().length > 0;
}
