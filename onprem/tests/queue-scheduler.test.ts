import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openSqliteDatabase } from "../src/d1/database";
import { initializePlatformDatabase } from "../src/platform/platform-db";
import { LocalScheduler, nextAlignedTick } from "../src/platform/scheduler";
import { SqliteQueue } from "../src/queue/sqlite-queue";
import { temporaryDirectory } from "./helpers/runtime";

type Body = { n: number };

function waitFor(condition: () => boolean, timeoutMs = 5_000) {
  return new Promise<void>((resolve, reject) => {
    const startedAt = Date.now();
    const check = () => {
      if (condition()) return resolve();
      if (Date.now() - startedAt > timeoutMs)
        return reject(new Error("Timed out waiting for condition."));
      setTimeout(check, 10);
    };
    check();
  });
}

describe("持久化 Queue", () => {
  let temporary: ReturnType<typeof temporaryDirectory>;
  let file: string;
  let db: ReturnType<typeof openSqliteDatabase>;

  const open = () => {
    const database = openSqliteDatabase(file);
    initializePlatformDatabase(database);
    return database;
  };

  beforeEach(() => {
    temporary = temporaryDirectory();
    file = path.join(temporary.directory, "platform.sqlite");
    db = open();
  });
  afterEach(() => {
    if (db.open) db.close();
    temporary.remove();
  });

  it("依序一次處理一則訊息，正常結束即 ack", async () => {
    const queue = new SqliteQueue<Body>(db, "q", { idlePollMs: 20 });
    const seen: number[] = [];
    let concurrent = 0;
    let maxConcurrent = 0;
    for (const n of [1, 2, 3]) await queue.send({ n });
    queue.start(async (batch) => {
      expect(batch.messages).toHaveLength(1);
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise((resolve) => setTimeout(resolve, 15));
      seen.push(batch.messages[0]!.body.n);
      concurrent -= 1;
    });
    await waitFor(() => seen.length === 3);
    await queue.stop();
    expect(seen).toEqual([1, 2, 3]);
    expect(maxConcurrent).toBe(1);
    expect(queue.stats().pending).toBe(0);
  });

  it("資料庫錯誤不會讓迴圈結束；持續失敗時健康狀態轉為異常，恢復後繼續處理", async () => {
    const events: string[] = [];
    const queue = new SqliteQueue<Body>(db, "q", {
      idlePollMs: 10,
      errorBackoffMs: 1,
      log: (event) => events.push(String(event.event)),
    });
    const seen: number[] = [];
    queue.start(async (batch) => {
      seen.push(batch.messages[0]!.body.n);
    });
    expect(queue.consumerHealth().ok).toBe(true);

    // 模擬資料庫暫時無法使用（磁碟滿、檔案被鎖住…）：每一次查詢都失敗。
    const prepare = db.prepare.bind(db);
    let broken = true;
    db.prepare = ((sql: string) => {
      if (broken) throw new Error("SQLITE_FULL: database or disk is full");
      return prepare(sql);
    }) as typeof db.prepare;
    try {
      await waitFor(() => !queue.consumerHealth().ok, 5_000);
      expect(queue.consumerHealth()).toEqual({
        ok: false,
        reason: "repeated database errors",
      });
      expect(events).toContain("queue_loop_failed");
      expect(events).not.toContain("queue_loop_crashed");

      broken = false;
      await queue.send({ n: 7 });
      await waitFor(() => seen.length === 1, 5_000);
      expect(seen).toEqual([7]);
      await waitFor(() => queue.consumerHealth().ok, 5_000);
    } finally {
      db.prepare = prepare;
      await queue.stop(1_000);
    }
  });

  it("delaySeconds 之前不投遞", async () => {
    let now = 1_000_000;
    const queue = new SqliteQueue<Body>(db, "q", {
      idlePollMs: 10,
      now: () => now,
    });
    const seen: number[] = [];
    await queue.send({ n: 1 }, { delaySeconds: 60 });
    queue.start(async (batch) => {
      seen.push(batch.messages[0]!.body.n);
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(seen).toEqual([]);
    now += 61_000;
    await waitFor(() => seen.length === 1);
    await queue.stop();
  });

  it("retry() 依指定延遲重送並累計 attempts；handler 明確 ack 後不再重送", async () => {
    let now = 1_000_000;
    const queue = new SqliteQueue<Body>(db, "q", {
      idlePollMs: 10,
      now: () => now,
    });
    const attempts: number[] = [];
    await queue.send({ n: 1 });
    queue.start(async (batch) => {
      const message = batch.messages[0]!;
      attempts.push(message.attempts);
      if (message.attempts < 3) message.retry({ delaySeconds: 30 });
      else message.ack();
    });
    await waitFor(() => attempts.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(attempts).toEqual([1]); // 延遲期間不重送
    now += 31_000;
    await waitFor(() => attempts.length === 2);
    now += 31_000;
    await waitFor(() => attempts.length === 3);
    await waitFor(() => queue.stats().pending === 0);
    await queue.stop();
    expect(attempts).toEqual([1, 2, 3]);
  });

  it("handler 丟出例外時重試，超過上限進 dead letter 而不是無限重送", async () => {
    const queue = new SqliteQueue<Body>(db, "q", {
      idlePollMs: 10,
      maxRetries: 2,
      retryDelaySeconds: () => 0,
    });
    let calls = 0;
    await queue.send({ n: 1 });
    queue.start(async () => {
      calls += 1;
      throw new Error("boom");
    });
    await waitFor(() => queue.stats().deadLetters === 1);
    await queue.stop();
    expect(calls).toBe(3); // 第一次 + 2 次重試
    expect(queue.stats().pending).toBe(0);
    expect(
      db.prepare("SELECT attempts, last_error FROM queue_dead_letters").get(),
    ).toEqual({
      attempts: 3,
      last_error: "boom",
    });
  });

  it("程序在處理途中被終止：訊息不遺失，重啟後重新投遞", async () => {
    const first = new SqliteQueue<Body>(db, "q", { idlePollMs: 10 });
    await first.send({ n: 7 });
    let started = false;
    first.start(
      () =>
        new Promise<void>(() => {
          started = true; // 永遠不結束，模擬處理到一半
        }),
    );
    await waitFor(() => started);
    expect(first.stats().leased).toBe(1);
    // 模擬 kill -9：不呼叫 stop()，直接關閉資料庫連線。
    db.close();

    db = open();
    const second = new SqliteQueue<Body>(db, "q", { idlePollMs: 10 });
    expect(second.stats().pending).toBe(1);
    const redelivered: { n: number; attempts: number }[] = [];
    second.start(async (batch) => {
      const message = batch.messages[0]!;
      redelivered.push({ n: message.body.n, attempts: message.attempts });
    });
    await waitFor(() => redelivered.length === 1);
    await second.stop();
    expect(redelivered).toEqual([{ n: 7, attempts: 2 }]);
    expect(second.stats().pending).toBe(0);
  });

  it("stop() 在寬限期後釋放處理中的訊息，供下次啟動重送", async () => {
    const queue = new SqliteQueue<Body>(db, "q", { idlePollMs: 10 });
    await queue.send({ n: 1 });
    let started = false;
    queue.start(
      () =>
        new Promise<void>(() => {
          started = true;
        }),
    );
    await waitFor(() => started);
    await queue.stop(30);
    const stats = queue.stats();
    expect(stats.pending).toBe(1);
    expect(stats.leased).toBe(0);
  });

  it("sendBatch 以單一交易寫入", async () => {
    const queue = new SqliteQueue<Body>(db, "q");
    await queue.sendBatch([
      { body: { n: 1 } },
      { body: { n: 2 }, delaySeconds: 5 },
    ]);
    expect(queue.stats().pending).toBe(2);
  });
});

describe("本機排程器", () => {
  let temporary: ReturnType<typeof temporaryDirectory>;
  let db: ReturnType<typeof openSqliteDatabase>;

  beforeEach(() => {
    temporary = temporaryDirectory();
    db = openSqliteDatabase(path.join(temporary.directory, "platform.sqlite"));
    initializePlatformDatabase(db);
  });
  afterEach(() => {
    db.close();
    temporary.remove();
  });

  it("tick 對齊牆上時鐘", () => {
    const base = Date.UTC(2026, 0, 1, 3, 4, 30);
    expect(new Date(nextAlignedTick(base, 10)).toISOString()).toBe(
      "2026-01-01T03:10:00.000Z",
    );
    expect(
      new Date(
        nextAlignedTick(Date.UTC(2026, 0, 1, 3, 10, 0), 10),
      ).toISOString(),
    ).toBe("2026-01-01T03:20:00.000Z");
  });

  it("記錄每次執行結果，失敗不影響下一次", async () => {
    const scheduler = new LocalScheduler(db);
    let calls = 0;
    const task = {
      name: "sync",
      intervalMinutes: 10,
      run: async () => {
        calls += 1;
        if (calls === 1) throw new Error("first tick failed");
      },
    };
    await scheduler.fire(task, 1);
    await scheduler.fire(task, 2);
    await scheduler.stop();
    expect(
      db
        .prepare(
          "SELECT scheduled_at, status, error FROM scheduler_runs ORDER BY id",
        )
        .all(),
    ).toEqual([
      { scheduled_at: 1, status: "failed", error: "first tick failed" },
      { scheduled_at: 2, status: "completed", error: null },
    ]);
  });

  it("上一輪尚未結束時不重疊執行", async () => {
    const scheduler = new LocalScheduler(db);
    let release: () => void = () => {};
    let calls = 0;
    const task = {
      name: "sync",
      intervalMinutes: 10,
      run: () =>
        new Promise<void>((resolve) => {
          calls += 1;
          release = resolve;
        }),
    };
    const first = scheduler.fire(task, 1);
    await scheduler.fire(task, 2);
    release();
    await first;
    await scheduler.stop();
    expect(calls).toBe(1);
    expect(
      db
        .prepare("SELECT status FROM scheduler_runs ORDER BY id")
        .all()
        .map((row) => (row as { status: string }).status),
    ).toEqual(["completed", "skipped_overlap"]);
  });

  it("重啟時把上次中斷的執行標示為 interrupted", () => {
    db.prepare(
      "INSERT INTO scheduler_runs (task, scheduled_at, started_at, status) VALUES ('sync', 1, 1, 'running')",
    ).run();
    new LocalScheduler(db).markInterruptedRuns();
    expect(db.prepare("SELECT status FROM scheduler_runs").get()).toEqual({
      status: "interrupted",
    });
  });
});
