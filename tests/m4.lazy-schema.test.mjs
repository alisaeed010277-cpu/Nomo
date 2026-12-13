// M4: the Worker must create the tables it needs by itself. This test starts the real
// Worker on a database created from the M2 schema only (no audit table, no index), then
// drives the users endpoints and shows the table appear and the writes succeed.
//
// Why this matters: the deploy token has no D1 permission, so a design that needs
// `wrangler d1 execute` (or pasting SQL into the D1 console) would not deploy at all.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startDevServer, call, TEST_SETUP_KEY } from './fixtures/dev-server.mjs';

const ROOT = resolve(import.meta.dirname, '..');
let server;
let m2SchemaPath;

before(async () => {
  const full = readFileSync(join(ROOT, 'backend', 'schema.sql'), 'utf8');
  // the M2 schema: everything before the M4 audit table
  const cut = full.indexOf('-- Who changed what');
  assert.ok(cut > 0, 'schema.sql still has the M4 audit section to cut');
  const dir = mkdtempSync(join(tmpdir(), 'nomo-m2-schema-'));
  m2SchemaPath = join(dir, 'schema-m2.sql');
  writeFileSync(m2SchemaPath, full.slice(0, cut), 'utf8');
  server = await startDevServer({ schemaPath: m2SchemaPath });
});

after(async () => {
  if (server) await server.stop();
});

test('a database on the M2 schema has no audit table', () => {
  const db = new DatabaseSync(server.dbPath);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name);
  db.close();
  assert.ok(tables.includes('users'), 'the M2 tables are there');
  assert.ok(!tables.includes('audit'), 'and the M4 audit table is not');
});

test('the Worker creates the audit table on first use and the write succeeds', async () => {
  const setup = await call(server.base, '/setup', {
    method: 'POST',
    body: { setupKey: TEST_SETUP_KEY, username: 'ali', pin: '123456', displayName: 'علي سعيد', deviceId: 'device-a', deviceLabel: 'موبايل' },
  });
  assert.equal(setup.status, 200);
  const token = setup.body.token;

  const created = await call(server.base, '/admin/users', {
    method: 'POST', token, body: { username: 'mona', displayName: 'منى', pin: '135790' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));

  const db = new DatabaseSync(server.dbPath);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name);
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((row) => row.name);
  const rows = db.prepare('SELECT * FROM audit').all();
  db.close();
  assert.ok(tables.includes('audit'), 'the Worker created the audit table');
  assert.ok(indexes.includes('audit_workspace_created'), 'and its index');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'user.create');
  assert.equal(rows[0].actor_name, 'علي سعيد', 'the audit row names the person');
});

test('a second write reuses the created table and adds its own row', async () => {
  const login = await call(server.base, '/auth/login', {
    method: 'POST', body: { username: 'ali', pin: '123456', deviceId: 'device-a', deviceLabel: 'موبايل' },
  });
  const token = login.body.token;
  const list = await call(server.base, '/admin/users', { token });
  const mona = list.body.users.find((user) => user.username === 'mona');
  const reset = await call(server.base, `/admin/users/${mona.id}`, {
    method: 'PATCH', token, body: { pin: '246802' },
  });
  assert.equal(reset.status, 200);
  const db = new DatabaseSync(server.dbPath);
  const rows = db.prepare('SELECT action FROM audit ORDER BY created_at ASC').all();
  db.close();
  assert.deepEqual(rows.map((row) => row.action), ['user.create', 'user.reset-pin']);
});
