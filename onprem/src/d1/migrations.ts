// 上游 apps/worker/migrations/*.sql 的本機套用流程。
//
// 紀錄表與 `wrangler d1 migrations apply` 相同（d1_migrations），因此從 Cloudflare D1
// 匯出的資料庫可以直接接續套用後面的 migration。
// 每個 migration 與它的紀錄在同一個交易內；失敗時整個 rollback，資料庫維持在
// 上一個成功版本，啟動流程中止。
import type Database from "better-sqlite3";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

type SqliteDatabase = Database.Database;

export class MigrationError extends Error {
  constructor(
    readonly migration: string,
    cause: unknown,
  ) {
    super(
      `Migration ${migration} failed and was rolled back: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      { cause },
    );
    this.name = "MigrationError";
  }
}

export function listMigrationFiles(directory: string) {
  if (!existsSync(directory))
    throw new Error(`Migrations directory not found: ${directory}`);
  return readdirSync(directory)
    .filter((name) => name.endsWith(".sql"))
    .sort();
}

export function ensureMigrationsTable(db: SqliteDatabase) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS d1_migrations(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE,
      applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
    );`,
  );
}

export function appliedMigrations(db: SqliteDatabase): string[] {
  ensureMigrationsTable(db);
  return (
    db.prepare("SELECT name FROM d1_migrations ORDER BY id").all() as {
      name: string;
    }[]
  ).map((row) => row.name);
}

export function pendingMigrations(db: SqliteDatabase, directory: string) {
  const applied = new Set(appliedMigrations(db));
  return listMigrationFiles(directory).filter((name) => !applied.has(name));
}

function hasUserTables(db: SqliteDatabase) {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'd1_migrations'",
    )
    .get() as { count: number };
  return row.count > 0;
}

export type MigrationResult = {
  applied: string[];
  backupFile?: string;
};

export function applyMigrations(
  db: SqliteDatabase,
  directory: string,
  options: {
    /** 有既有資料且有待套用 migration 時，先在這裡留一份一致的快照。 */
    backupDirectory?: string;
    log?: (message: string) => void;
  } = {},
): MigrationResult {
  const pending = pendingMigrations(db, directory);
  if (pending.length === 0) return { applied: [] };

  let backupFile: string | undefined;
  if (options.backupDirectory && hasUserTables(db)) {
    mkdirSync(options.backupDirectory, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    backupFile = path.join(
      options.backupDirectory,
      `pre-migration-${stamp}.sqlite`,
    );
    db.prepare("VACUUM INTO ?").run(backupFile);
    options.log?.(`pre-migration snapshot written to ${backupFile}`);
  }

  const record = db.prepare("INSERT INTO d1_migrations (name) VALUES (?)");
  const applied: string[] = [];
  for (const name of pending) {
    const sql = readFileSync(path.join(directory, name), "utf8");
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(sql);
      record.run(name);
      db.exec("COMMIT");
    } catch (error) {
      if (db.inTransaction) db.exec("ROLLBACK");
      throw new MigrationError(name, error);
    }
    applied.push(name);
    options.log?.(`applied migration ${name}`);
  }
  return { applied, backupFile };
}
