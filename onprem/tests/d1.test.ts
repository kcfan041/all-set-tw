import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalD1Database, openSqliteDatabase } from "../src/d1/database";
import {
  appliedMigrations,
  applyMigrations,
  listMigrationFiles,
  MigrationError,
  pendingMigrations,
} from "../src/d1/migrations";
import { MIGRATIONS_DIRECTORY, temporaryDirectory } from "./helpers/runtime";

describe("D1 相容層", () => {
  let sqlite: ReturnType<typeof openSqliteDatabase>;
  let db: D1Database;

  beforeEach(() => {
    sqlite = openSqliteDatabase(":memory:");
    sqlite.exec(
      `CREATE TABLE parent (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL UNIQUE);
       CREATE TABLE child (id INTEGER PRIMARY KEY AUTOINCREMENT, parent_id TEXT NOT NULL REFERENCES parent (id), amount REAL, flag INTEGER);`,
    );
    db = new LocalD1Database(sqlite).asBinding();
  });
  afterEach(() => sqlite.close());

  it("run／all／first／raw 的結果格式與 D1 相同", async () => {
    const inserted = await db
      .prepare("INSERT INTO parent (id, name) VALUES (?, ?)")
      .bind("p1", "first")
      .run();
    expect(inserted.success).toBe(true);
    expect(inserted.meta.changes).toBe(1);
    expect(inserted.results).toEqual([]);

    await db
      .prepare("INSERT INTO parent (id, name) VALUES (?, ?)")
      .bind("p2", "second")
      .run();
    const all = await db
      .prepare("SELECT id, name FROM parent ORDER BY id")
      .all();
    expect(all.results).toEqual([
      { id: "p1", name: "first" },
      { id: "p2", name: "second" },
    ]);
    expect(all.meta.changes).toBe(0);

    expect(
      await db
        .prepare("SELECT name FROM parent WHERE id = ?")
        .bind("p2")
        .first(),
    ).toEqual({ name: "second" });
    expect(
      await db
        .prepare("SELECT name FROM parent WHERE id = ?")
        .bind("p2")
        .first("name"),
    ).toBe("second");
    expect(
      await db
        .prepare("SELECT name FROM parent WHERE id = ?")
        .bind("nope")
        .first(),
    ).toBeNull();
    await expect(
      db.prepare("SELECT name FROM parent").first("missing"),
    ).rejects.toThrow(/D1_COLUMN_NOTFOUND/);

    expect(
      await db.prepare("SELECT id, name FROM parent ORDER BY id").raw(),
    ).toEqual([
      ["p1", "first"],
      ["p2", "second"],
    ]);
    expect(
      await db
        .prepare("SELECT id, name FROM parent ORDER BY id LIMIT 1")
        .raw({ columnNames: true }),
    ).toEqual([
      ["id", "name"],
      ["p1", "first"],
    ]);
  });

  it("RETURNING 同時回傳資料列與 changes／last_row_id", async () => {
    await db.prepare("INSERT INTO parent (id, name) VALUES ('p1', 'a')").run();
    const result = await db
      .prepare(
        "INSERT INTO child (parent_id, amount) VALUES (?, ?) RETURNING id, amount",
      )
      .bind("p1", 12.5)
      .all<{ id: number; amount: number }>();
    expect(result.results).toEqual([{ id: 1, amount: 12.5 }]);
    expect(result.meta.changes).toBe(1);
    expect(result.meta.last_row_id).toBe(1);

    const updated = await db
      .prepare("UPDATE child SET amount = 1 WHERE parent_id = ?")
      .bind("nobody")
      .run();
    expect(updated.meta.changes).toBe(0);
  });

  it("?NNN 參數可重複引用同一個綁定值", async () => {
    const row = await db
      .prepare("SELECT ?1 AS a, ?2 AS b, ?1 AS again")
      .bind("x", "y")
      .first();
    expect(row).toEqual({ a: "x", b: "y", again: "x" });
  });

  it("綁定值的型別規則：boolean 轉 0/1，undefined 與物件拒絕", async () => {
    await db.prepare("INSERT INTO parent (id, name) VALUES ('p1', 'a')").run();
    await db
      .prepare("INSERT INTO child (parent_id, flag) VALUES (?, ?)")
      .bind("p1", true)
      .run();
    expect(await db.prepare("SELECT flag FROM child").first("flag")).toBe(1);
    expect(() => db.prepare("SELECT ?").bind(undefined)).toThrow(
      /D1_TYPE_ERROR/,
    );
    expect(() => db.prepare("SELECT ?").bind({ nested: true })).toThrow(
      /D1_TYPE_ERROR/,
    );
    expect(await db.prepare("SELECT ? AS v").bind(null).first("v")).toBeNull();
  });

  it("batch 是單一交易：任何一句失敗就全部 rollback", async () => {
    await expect(
      db.batch([
        db.prepare("INSERT INTO parent (id, name) VALUES ('p1', 'a')"),
        db.prepare("INSERT INTO parent (id, name) VALUES ('p2', 'a')"), // UNIQUE 衝突
      ]),
    ).rejects.toThrow(/D1_ERROR: UNIQUE constraint failed.*SQLITE_CONSTRAINT/);
    expect(
      await db.prepare("SELECT COUNT(*) AS c FROM parent").first("c"),
    ).toBe(0);

    const results = await db.batch([
      db.prepare("INSERT INTO parent (id, name) VALUES (?, ?)").bind("p1", "a"),
      db.prepare("INSERT INTO parent (id, name) VALUES (?, ?)").bind("p2", "b"),
      db.prepare("SELECT COUNT(*) AS c FROM parent"),
    ]);
    expect(results.map((result) => result.meta.changes)).toEqual([1, 1, 0]);
    expect(results[2]!.results).toEqual([{ c: 2 }]);
    expect(await db.batch([])).toEqual([]);
  });

  it("外鍵永遠啟用", async () => {
    await expect(
      db.prepare("INSERT INTO child (parent_id) VALUES ('missing')").run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/);
  });

  it("withSession 與 exec 可用，資料與主連線一致", async () => {
    await db.exec(
      "INSERT INTO parent (id, name) VALUES ('p1', 'a'); INSERT INTO parent (id, name) VALUES ('p2', 'b');",
    );
    const session = db.withSession("first-primary");
    expect(
      await session.prepare("SELECT COUNT(*) AS c FROM parent").first("c"),
    ).toBe(2);
    expect((await db.dump()).byteLength).toBeGreaterThan(0);
  });
});

describe("migration 流程", () => {
  let temporary: ReturnType<typeof temporaryDirectory>;
  beforeEach(() => {
    temporary = temporaryDirectory();
  });
  afterEach(() => temporary.remove());

  it("全新資料庫可套用上游全部 migration，重複執行不會再套用", () => {
    const sqlite = openSqliteDatabase(
      path.join(temporary.directory, "app.sqlite"),
    );
    try {
      const files = listMigrationFiles(MIGRATIONS_DIRECTORY);
      const first = applyMigrations(sqlite, MIGRATIONS_DIRECTORY);
      expect(first.applied).toEqual(files);
      expect(first.backupFile).toBeUndefined(); // 空資料庫不需要快照
      expect(appliedMigrations(sqlite)).toEqual(files);
      expect(applyMigrations(sqlite, MIGRATIONS_DIRECTORY).applied).toEqual([]);
      expect(sqlite.pragma("foreign_key_check")).toEqual([]);
      expect(sqlite.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(
        sqlite
          .prepare(
            "SELECT name FROM sqlite_master WHERE name = 'connector_settings'",
          )
          .get(),
      ).toBeTruthy();
    } finally {
      sqlite.close();
    }
  });

  it("migration 失敗時整個 rollback，並保留事前快照", () => {
    const migrations = path.join(temporary.directory, "migrations");
    mkdirSync(migrations);
    writeFileSync(
      path.join(migrations, "0001_ok.sql"),
      "CREATE TABLE a (id INTEGER PRIMARY KEY); INSERT INTO a VALUES (1);",
    );
    const sqlite = openSqliteDatabase(
      path.join(temporary.directory, "app.sqlite"),
    );
    try {
      applyMigrations(sqlite, migrations);
      writeFileSync(
        path.join(migrations, "0002_broken.sql"),
        "CREATE TABLE b (id INTEGER PRIMARY KEY); INSERT INTO a VALUES (2); INSERT INTO missing_table VALUES (1);",
      );
      const backups = path.join(temporary.directory, "backups");
      expect(() =>
        applyMigrations(sqlite, migrations, { backupDirectory: backups }),
      ).toThrow(MigrationError);
      // 失敗的 migration 沒有留下任何變更。
      expect(sqlite.prepare("SELECT COUNT(*) AS c FROM a").get()).toEqual({
        c: 1,
      });
      expect(
        sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'b'").get(),
      ).toBeUndefined();
      expect(pendingMigrations(sqlite, migrations)).toEqual([
        "0002_broken.sql",
      ]);
      expect(
        readdirSync(backups).some((name) => name.startsWith("pre-migration-")),
      ).toBe(true);
    } finally {
      sqlite.close();
    }
  });

  it("資料在關閉並重新開啟後仍然存在", async () => {
    const file = path.join(temporary.directory, "app.sqlite");
    const first = openSqliteDatabase(file);
    applyMigrations(first, MIGRATIONS_DIRECTORY);
    await new LocalD1Database(first)
      .asBinding()
      .prepare(
        "INSERT INTO connector_settings (id, connector_id, encrypted_config, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .bind("s1", "esun", "{}", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z")
      .run();
    first.close();

    const second = openSqliteDatabase(file);
    try {
      expect(
        second.prepare("SELECT connector_id FROM connector_settings").all(),
      ).toEqual([{ connector_id: "esun" }]);
      expect(applyMigrations(second, MIGRATIONS_DIRECTORY).applied).toEqual([]);
    } finally {
      second.close();
    }
  });
});
