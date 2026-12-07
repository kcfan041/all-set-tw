// 取代上游 apps/worker/tests/helpers/d1.ts（Miniflare 的 D1），讓上游全部的
// 資料庫測試改在地端的 SQLite D1 相容層上執行。介面與上游 helper 相同。
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { LocalD1Database, openSqliteDatabase } from "../../src/d1/database";

const migrationsDirectory = fileURLToPath(
  new URL("../../../apps/worker/migrations/", import.meta.url),
);

export function readMigrations() {
  return readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => readFileSync(`${migrationsDirectory}/${name}`, "utf8"));
}

export async function createTestD1(
  _script?: string,
  migrations = readMigrations(),
) {
  const sqlite = openSqliteDatabase(":memory:");
  for (const migration of migrations) {
    if (migration.trim().length === 0) continue;
    // 與正式的 migration 流程相同：每個檔案一個交易。
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      sqlite.exec(migration);
      sqlite.exec("COMMIT");
    } catch (error) {
      if (sqlite.inTransaction) sqlite.exec("ROLLBACK");
      throw error;
    }
  }
  const binding = new LocalD1Database(sqlite).asBinding();
  return {
    binding,
    mf: {
      async dispose() {
        if (sqlite.open) sqlite.close();
      },
    },
  };
}
