// Starts the real backend (backend/dev-server.mjs → backend/worker.js + backend/schema.sql
// on node:sqlite) on a free port for the tests. One server per test file; every test in
// the file talks to it over real HTTP with real fetch, exactly as the app does.

import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..', '..');

export const TEST_SETUP_KEY = 'test-setup-key-1234567890';
export const TEST_TOKEN_SECRET = 'test-token-secret-1234567890';
export const TEST_ORIGIN = 'https://alisaeed010277-cpu.github.io';

export async function startDevServer(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nomo-dev-'));
  const dbPath = join(dir, 'nomo.sqlite');
  const args = [
    join(ROOT, 'backend', 'dev-server.mjs'),
    '--port', '0',
    '--db', dbPath,
    '--iterations', String(options.iterations || 10000),
    '--setup-key', options.setupKey || TEST_SETUP_KEY,
    '--token-secret', options.tokenSecret || TEST_TOKEN_SECRET,
    '--origin', options.origin || TEST_ORIGIN,
    '--no-static',
    '--quiet',
  ];
  if (options.schemaPath) args.push('--schema', String(options.schemaPath));
  const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const base = await new Promise((resolveBase, reject) => {
    const timer = setTimeout(() => reject(new Error(`dev-server did not start in time.\n${stdout}\n${stderr}`)), 20000);
    const check = setInterval(() => {
      const match = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (!match) return;
      clearInterval(check);
      clearTimeout(timer);
      resolveBase(`http://127.0.0.1:${match[1]}`);
    }, 50);
    child.on('exit', (code) => {
      clearInterval(check);
      clearTimeout(timer);
      reject(new Error(`dev-server exited with ${code}.\n${stdout}\n${stderr}`));
    });
  });
  return {
    base,
    dbPath,
    setupKey: options.setupKey || TEST_SETUP_KEY,
    tokenSecret: options.tokenSecret || TEST_TOKEN_SECRET,
    origin: options.origin || TEST_ORIGIN,
    output: () => ({ stdout, stderr }),
    async stop() {
      await new Promise((resolveStop) => {
        child.once('exit', () => resolveStop());
        child.kill('SIGTERM');
        setTimeout(() => { child.kill('SIGKILL'); resolveStop(); }, 3000);
      });
    },
  };
}

/** One HTTP call, returning {status, body, headers} without throwing on 4xx/5xx. */
export async function call(base, path, { method = 'GET', body, token, origin } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  if (origin) headers.origin = origin;
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed, headers: response.headers };
}
