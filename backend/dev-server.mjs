#!/usr/bin/env node
/* نمو (Nomo) — local dev server for the real backend.
 *
 * Runs backend/worker.js exactly as Cloudflare runs it (same fetch(request, env) entry
 * point), against the real backend/schema.sql, on node:sqlite behind a small
 * D1-compatible adapter (prepare/bind/run/all/first/batch). It also serves the app
 * itself, so a browser can open http://127.0.0.1:8787/ and talk to the same origin.
 *
 *   node backend/dev-server.mjs                       # keeps backend/.dev-data/nomo.sqlite
 *   node backend/dev-server.mjs --reset               # deletes the database first
 *   node backend/dev-server.mjs --port 8788 --iterations 10000
 *
 * Flags: --port, --db <path>, --reset, --iterations <n>, --setup-key, --token-secret,
 *        --origin <comma list>, --quiet, --no-static
 *
 * node:sqlite is available in Node 22.5+ (it prints an ExperimentalWarning; that is the
 * runtime, not this server). If it is missing the server says so and exits 2.
 */

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync, rmSync, mkdirSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';

let DatabaseSync;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch (error) {
  console.error('node:sqlite is not available in this Node build (need Node 22.5 or newer).');
  console.error('Nothing else was attempted: the worker was NOT tested against a substitute engine.');
  process.exit(2);
}

const ROOT = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
function flag(name, fallback) {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = args[index + 1];
  return value && !value.startsWith('--') ? value : true;
}

const PORT = Number(flag('port', 8787));
const DB_PATH = String(flag('db', join(ROOT, 'backend', '.dev-data', 'nomo.sqlite')));
const ITERATIONS = Number(flag('iterations', 100000));
const SETUP_KEY = String(flag('setup-key', 'dev-setup-key-please-change'));
const TOKEN_SECRET = String(flag('token-secret', 'dev-token-secret-please-change'));
const QUIET = Boolean(flag('quiet', false));
const SERVE_STATIC = !flag('no-static', false);
const ORIGIN = String(flag('origin', `http://127.0.0.1:${PORT},http://localhost:${PORT}`));

if (flag('reset', false) === true && existsSync(DB_PATH)) rmSync(DB_PATH);
mkdirSync(join(DB_PATH, '..'), { recursive: true });

/* --------------------------------------------------------- D1 adapter */

class D1Statement {
  constructor(database, sql, params) {
    this.database = database;
    this.sql = sql;
    this.params = params || [];
  }

  bind(...params) {
    return new D1Statement(this.database, this.sql, params.map(normalizeParam));
  }

  statement() {
    return this.database.prepare(this.sql);
  }

  async first() {
    const row = this.statement().get(...this.params);
    return row === undefined ? null : row;
  }

  async all() {
    const rows = this.statement().all(...this.params);
    return { success: true, results: rows, meta: { rows_read: rows.length } };
  }

  async run() {
    const result = this.statement().run(...this.params);
    return { success: true, meta: { changes: result.changes, last_row_id: Number(result.lastInsertRowid || 0) } };
  }

  __syncRun() {
    const result = this.statement().run(...this.params);
    return { success: true, meta: { changes: result.changes, last_row_id: Number(result.lastInsertRowid || 0) } };
  }
}

function normalizeParam(value) {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return value;
}

class D1Database {
  constructor(database) {
    this.database = database;
  }

  prepare(sql) {
    return new D1Statement(this.database, sql, []);
  }

  async exec(sql) {
    this.database.exec(sql);
    return { count: 0, duration: 0 };
  }

  /** D1 runs a batch inside one implicit transaction and returns one result per statement. */
  async batch(statements) {
    const results = [];
    this.database.exec('BEGIN');
    try {
      for (const statement of statements) results.push(statement.__syncRun());
      this.database.exec('COMMIT');
    } catch (error) {
      try {
        this.database.exec('ROLLBACK');
      } catch {
        /* the transaction may already be gone */
      }
      throw error;
    }
    return results;
  }
}

/* ---------------------------------------------------------------- setup */

const sqlite = new DatabaseSync(DB_PATH);
sqlite.exec('PRAGMA journal_mode = WAL;');
// --schema lets a test start the Worker on an older schema on purpose (the M4 lazy-schema
// test needs the M2 schema). Without it the shipped schema.sql is used, as before.
const SCHEMA_PATH = String(flag('schema', join(ROOT, 'backend', 'schema.sql')));
const schema = await readFile(SCHEMA_PATH, 'utf8');
sqlite.exec(schema);

const workerModule = await import(new URL('./worker.js', import.meta.url));
const worker = workerModule.default;
const env = {
  DB: new D1Database(sqlite),
  SETUP_KEY,
  TOKEN_SECRET,
  ALLOWED_ORIGIN: ORIGIN,
  PIN_ITERATIONS: ITERATIONS,
};

/* -------------------------------------------------------- static files */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
};

async function serveStatic(pathname, response) {
  const relative = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
  const target = normalize(join(ROOT, relative));
  if (!target.startsWith(ROOT + sep) && target !== ROOT) {
    response.writeHead(403).end('forbidden');
    return;
  }
  if (relative.startsWith('/backend/') || relative.startsWith('/tests/') || relative.startsWith('/.git')) {
    response.writeHead(404).end('not found');
    return;
  }
  try {
    const info = await stat(target);
    if (info.isDirectory()) {
      response.writeHead(404).end('not found');
      return;
    }
    const body = await readFile(target);
    response.writeHead(200, {
      'content-type': MIME[extname(target).toLowerCase()] || 'application/octet-stream',
      'content-length': body.length,
      'cache-control': 'no-store',
    });
    response.end(body);
  } catch {
    response.writeHead(404).end('not found');
  }
}

/* ------------------------------------------------------------- server */

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${server.address() ? server.address().port : PORT}`);
  const isApi = /^\/(health|setup|auth\/login|me|sync\/(pull|push)|admin\/)/.test(url.pathname);
  if (!isApi && SERVE_STATIC && req.method === 'GET') {
    await serveStatic(url.pathname, res);
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) headers.set(key, value.join(','));
    else if (value !== undefined) headers.set(key, String(value));
  }
  const request = new Request(url.toString(), { method: req.method, headers, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body });
  try {
    const response = await worker.fetch(request, env);
    const text = await response.text();
    const out = {};
    response.headers.forEach((value, key) => {
      out[key] = value;
    });
    res.writeHead(response.status, out);
    res.end(text);
    if (!QUIET) console.log(`${req.method} ${url.pathname} -> ${response.status}`);
  } catch (error) {
    console.error('dev-server worker error', error);
    res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'dev-server-crash', message: String(error && error.message ? error.message : error) }));
  }
});

server.listen(PORT, () => {
  const actual = server.address().port;
  // the resolved port is printed so tests can start the server on port 0
  console.log(`نمو dev server on http://127.0.0.1:${actual}`);
  console.log(`  database: ${DB_PATH}`);
  console.log(`  PIN iterations: ${ITERATIONS}`);
  console.log(`  allowed origins: ${ORIGIN}`);
});
