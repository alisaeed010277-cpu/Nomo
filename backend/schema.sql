-- نمو (Nomo) — مخطّط قاعدة D1 للمزامنة.
-- آمن للتشغيل أكثر من مرة: كل جملة تحمل IF NOT EXISTS.
-- الصقه كاملاً في وحدة تحكم D1: Databases → nomo → Console.

CREATE TABLE IF NOT EXISTS workspace (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  username TEXT NOT NULL,
  username_key TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'owner',
  pin_salt TEXT NOT NULL,
  pin_hash TEXT NOT NULL,
  pin_iterations INTEGER NOT NULL,
  permissions TEXT NOT NULL DEFAULT '{}',
  active INTEGER NOT NULL DEFAULT 1,
  session_epoch INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  code TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS devices_code ON devices (workspace_id, code);
CREATE INDEX IF NOT EXISTS devices_user ON devices (workspace_id, user_id);

-- One row per (store, id). seq comes from the single counter row below and is the
-- only cursor the client ever holds. division/type/number are extracted so the
-- database itself refuses a duplicate document number.
CREATE TABLE IF NOT EXISTS records (
  workspace_id TEXT NOT NULL,
  store TEXT NOT NULL,
  id TEXT NOT NULL,
  division TEXT,
  doc_type TEXT,
  doc_number TEXT,
  seq INTEGER NOT NULL,
  rev INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  device_id TEXT,
  body TEXT NOT NULL,
  PRIMARY KEY (workspace_id, store, id)
);

CREATE INDEX IF NOT EXISTS records_seq ON records (workspace_id, seq);

CREATE UNIQUE INDEX IF NOT EXISTS records_document_number
  ON records (workspace_id, division, doc_type, doc_number)
  WHERE doc_type IS NOT NULL AND doc_number IS NOT NULL;

CREATE TABLE IF NOT EXISTS counter (
  id TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);

INSERT OR IGNORE INTO counter (id, value) VALUES ('seq', 0);

CREATE TABLE IF NOT EXISTS conflicts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  store TEXT NOT NULL,
  record_id TEXT NOT NULL,
  winning_body TEXT NOT NULL,
  winning_seq INTEGER,
  winning_device TEXT,
  winning_updated_at TEXT,
  losing_body TEXT NOT NULL,
  losing_device TEXT,
  losing_updated_at TEXT,
  created_at TEXT NOT NULL,
  dismissed_at TEXT
);

CREATE INDEX IF NOT EXISTS conflicts_open ON conflicts (workspace_id, dismissed_at);

CREATE TABLE IF NOT EXISTS push_batches (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  result TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS login_attempts (
  key TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  last_at TEXT NOT NULL
);

-- Who changed what, for the accountability the owner asked for (M4). Append-only.
CREATE TABLE IF NOT EXISTS audit (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS audit_workspace_created ON audit (workspace_id, created_at DESC);
