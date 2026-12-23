// 3.3.21: first-device linking on iOS Safari died with «تعذّر الوصول للخادم»
// although the health check passed. Two facts pinned here:
//  1. A trailing slash in the server address is normalized away before any
//     request is built, so it can never produce a //setup URL.
//  2. The setup flow must not trigger a backup download before the setup
//     request: iOS Safari opens the file preview over the app and the fetch
//     that follows fails as a network error. The internal snapshot remains.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateBase, normalizeBase, setApiBase, apiBase } from '../js/config/backend.js';
import { SyncHttpError } from '../js/sync/api.js';

test('server address trailing slash is normalized before saving', () => {
  const valid = validateBase('https://nomo-sync.example.workers.dev/');
  assert.equal(valid.ok, true);
  assert.equal(valid.value, 'https://nomo-sync.example.workers.dev');
  assert.equal(normalizeBase('https://nomo-sync.example.workers.dev///'), 'https://nomo-sync.example.workers.dev');
  setApiBase('https://nomo-sync.example.workers.dev/');
  assert.equal(apiBase(), 'https://nomo-sync.example.workers.dev');
  assert.equal(`${apiBase()}/setup`, 'https://nomo-sync.example.workers.dev/setup');
});

test('only a failed fetch reads as network; server refusals keep their code', () => {
  assert.equal(new SyncHttpError(0, 'network').isNetwork, true);
  assert.equal(new SyncHttpError(0, 'timeout').isNetwork, true);
  assert.equal(new SyncHttpError(403, 'bad-setup-key').isNetwork, false);
  assert.equal(new SyncHttpError(404, 'not-found').isNetwork, false);
  assert.equal(new SyncHttpError(400, 'invalid-username').isNetwork, false);
});

test('setup flow takes the internal snapshot but downloads nothing before setup', () => {
  const source = readFileSync(new URL('../js/ui/views/login.js', import.meta.url), 'utf8');
  const start = source.indexOf('export function openSetupFlow');
  const end = source.indexOf('function storeNameOf', start);
  const flow = source.slice(start, end);
  assert.ok(flow.includes('snapshotBeforeSetup'), 'internal snapshot stays');
  assert.ok(!flow.includes('exportBackupNow'), 'no automatic download inside the setup flow');
  assert.ok(flow.indexOf('snapshotBeforeSetup') < flow.indexOf('api.setup'), 'snapshot still precedes setup');
});
