// 地端平台自己的狀態（Queue、Durable Object 儲存、登入帳號與 token、排程紀錄）。
// 與應用程式資料庫（app.sqlite，等同 D1）分開，讓 app.sqlite 的 schema 與上游完全一致，
// 可以直接與 Cloudflare D1 互相匯入匯出。
import type Database from "better-sqlite3";

type SqliteDatabase = Database.Database;

const PLATFORM_SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS platform_meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS queue_messages (
  id TEXT PRIMARY KEY NOT NULL,
  queue TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  visible_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  leased_until INTEGER,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS queue_messages_visible
  ON queue_messages (queue, visible_at, created_at);

CREATE TABLE IF NOT EXISTS queue_dead_letters (
  id TEXT PRIMARY KEY NOT NULL,
  queue TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  failed_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS durable_object_storage (
  namespace TEXT NOT NULL,
  object TEXT NOT NULL,
  key TEXT NOT NULL,
  value BLOB NOT NULL,
  PRIMARY KEY (namespace, object, key)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS scheduler_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task TEXT NOT NULL,
  scheduled_at INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT NOT NULL,
  error TEXT
);
CREATE INDEX IF NOT EXISTS scheduler_runs_started
  ON scheduler_runs (task, started_at);

CREATE TABLE IF NOT EXISTS auth_users (
  id TEXT PRIMARY KEY NOT NULL,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES auth_users (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS auth_sessions_user ON auth_sessions (user_id);

CREATE TABLE IF NOT EXISTS auth_api_tokens (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES auth_users (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  scopes TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  expires_at INTEGER,
  revoked_at INTEGER
);

CREATE TABLE IF NOT EXISTS auth_login_failures (
  subject TEXT PRIMARY KEY NOT NULL,
  failures INTEGER NOT NULL,
  first_failed_at INTEGER NOT NULL,
  locked_until INTEGER
);
`;

export function initializePlatformDatabase(db: SqliteDatabase) {
  db.exec(SCHEMA);
  db.prepare(
    "INSERT INTO platform_meta (key, value) VALUES ('schema_version', ?) ON CONFLICT (key) DO NOTHING",
  ).run(String(PLATFORM_SCHEMA_VERSION));
}

export function getPlatformMeta(db: SqliteDatabase, key: string) {
  const row = db
    .prepare("SELECT value FROM platform_meta WHERE key = ?")
    .get(key) as { value: string } | undefined;
  return row?.value;
}

export function setPlatformMeta(
  db: SqliteDatabase,
  key: string,
  value: string,
) {
  db.prepare(
    "INSERT INTO platform_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

export function deletePlatformMeta(db: SqliteDatabase, key: string) {
  db.prepare("DELETE FROM platform_meta WHERE key = ?").run(key);
}
