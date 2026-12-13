// Login screen (username + PIN).
// MILESTONE 2 fills this in: backend login, device registration, the initial pull and
// the local quick-unlock PIN. M1 runs as the local owner on this device, so this module
// only declares its interface.

import { el } from '../components.js';

export const MILESTONE = 2;

export class LoginNotAvailableError extends Error {
  constructor(what) {
    super(`${what} is delivered in milestone 2`);
    this.name = 'LoginNotAvailableError';
  }
}

/** True when the app must show the login screen. Always false in M1. */
export function needsLogin() {
  return false;
}

/** Renders the login screen into a container. M2. */
export function renderLogin() {
  throw new LoginNotAvailableError('login screen');
}

/** Submits username + PIN. M2. */
export async function submitLogin() {
  throw new LoginNotAvailableError('login');
}

/** Local quick-unlock PIN check. M2. */
export async function verifyQuickUnlock() {
  throw new LoginNotAvailableError('quick unlock');
}

export function buildLoginPlaceholder() {
  return el('div', { class: 'stack' });
}
